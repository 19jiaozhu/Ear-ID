/*
 * Ear-ID v3.0 DOM/WebAudio stub end-to-end tests.
 * Loads the real index.html script stack (dsp, report-io, apo, app) in a Node VM
 * with a Fake DOM + Fake WebAudio context. LOGIC test only, not a real-browser or
 * human listening test. Covers: threshold -> conservative compensation -> three
 * strengths; flat path; history JSON import; combined export with imported existing
 * APO preset (clean / unsupported gate); preference feature removal; legacy v3
 * storage migration that drops old preference results.
 */
'use strict';
process.on('unhandledRejection', (e) => console.error('UNHANDLED REJECTION:', e && e.stack || e));
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const fastSetTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(Number(ms) || 0, 1), ...args);
const tick = () => new Promise((r) => realSetTimeout(r, 0));
const plain = (x) => JSON.parse(JSON.stringify(x));
const waitFor = async (pred, label, timeoutMs = 90000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (pred()) return; await tick(); }
  throw new Error('waitFor timeout: ' + label);
};

const V2_FIXTURE = {
  schema: 'earid.report/2.0', app: 'Ear-ID', version: '1.2.0', generatedAt: '2026-01-02T03:04:05.000Z',
  thresholdResult: {
    createdAt: '2026-01-02T02:55:00.000Z', refPeakDb: -12, include16k: true, replayLimit: 1, floorDb: -60, maxBoostDb: 6,
    ears: {
      L: { reliability: 'good', reasons: [], replays: 4, catches: 7, falseAlarms: 0, falseAlarmRate: 0, retestDiffDb: 0,
        points: [
          { freq: 100, relativeDb: 22 }, { freq: 200, relativeDb: 11.5 }, { freq: 400, relativeDb: 7 }, { freq: 800, relativeDb: 3 },
          { freq: 1000, relativeDb: 0 }, { freq: 1600, relativeDb: 3.5 }, { freq: 3200, relativeDb: -6 }, { freq: 6400, relativeDb: -4 },
          { freq: 12800, relativeDb: 13 }, { freq: 16000, relativeDb: 17 },
        ] },
      R: { reliability: 'good', reasons: [], replays: 3, catches: 7, falseAlarms: 0, falseAlarmRate: 0, retestDiffDb: 0,
        points: [
          { freq: 100, relativeDb: 18.5 }, { freq: 200, relativeDb: 10.5 }, { freq: 400, relativeDb: 6.5 }, { freq: 800, relativeDb: 2 },
          { freq: 1000, relativeDb: 0 }, { freq: 1600, relativeDb: 2 }, { freq: 3200, relativeDb: -7 }, { freq: 6400, relativeDb: -2.5 },
          { freq: 12800, relativeDb: 13.5 }, { freq: 16000, relativeDb: 18.5 },
        ] },
    },
  },
};
const EXISTING_CLEAN = `# generic existing preset
Preamp: -6 dB

Filter 1: ON PK Fc 80 Hz Gain 2.5 dB Q 1.1
Filter 2: ON PK Fc 4000 Hz Gain -1.5 dB Q 2
Channel: L
Filter 3: ON PK Fc 3000 Hz Gain 1 dB Q 1.4
Channel: R
Filter 4: ON HSC Fc 11000 Hz Gain 3.25 dB Q 0.7
Filter 5: OFF PK Fc 1000 Hz Gain 12 dB Q 1.4
`;
const EXISTING_UNSUPPORTED = `Preamp: -5 dB
Channel: L
Filter 1: ON PK Fc 200 Hz Gain 2 dB Q 1.4
GraphicEQ: 20 -3; 100 3
Include: another-preset.txt
VST: SomePlugin
Filter 2: ON LPQ Fc 500 Hz Q 1.2
Filter 3: ON PK Fc 3000 Hz Gain 1 dB Q 0.8
`;

function makeEnv(initialStorage) {
  const registry = new Map();
  const subElements = new Map();
  const classElements = new Map();
  let staticScreens = [];

  class FakeElement {
    constructor(tag, id, classes, attrs) {
      this.tagName = (tag || 'DIV').toUpperCase();
      this.id = id || '';
      this._classes = new Set(classes || []);
      this._listeners = Object.create(null);
      this.dataset = {}; this.style = {};
      this._attrs = Object.assign({}, attrs || {});
      this._innerHTML = ''; this._textContent = ''; this._ownedIds = []; this._owner = null;
      this.checked = Object.prototype.hasOwnProperty.call(this._attrs, 'checked');
      this.disabled = Object.prototype.hasOwnProperty.call(this._attrs, 'disabled');
      this.value = this._attrs.value != null ? this._attrs.value : '';
      this.type = this._attrs.type || '';
      this.files = null; this.parentNode = null;
      const self = this;
      this.classList = {
        add(...c) { c.forEach((x) => self._classes.add(x)); },
        remove(...c) { c.forEach((x) => self._classes.delete(x)); },
        toggle(c, force) {
          if (force === undefined) { if (self._classes.has(c)) self._classes.delete(c); else self._classes.add(c); }
          else if (force) self._classes.add(c); else self._classes.delete(c);
          return self._classes.has(c);
        },
        contains(c) { return self._classes.has(c); },
        toString() { return Array.from(self._classes).join(' '); },
      };
    }
    addEventListener(type, fn) { (this._listeners[type] || (this._listeners[type] = [])).push(fn); }
    removeEventListener(type, fn) { const l = this._listeners[type]; if (l) this._listeners[type] = l.filter((x) => x !== fn); }
    dispatch(type, ev) {
      ev = ev || {};
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      ev.currentTarget = this;
      for (const fn of (this._listeners[type] || []).slice()) fn.call(this, ev);
      return ev;
    }
    click() { if (this.disabled) return; this.dispatch('click', { target: this }); }
    focus() {} blur() {} select() {} remove() { if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this); }
    appendChild(ch) { ch.parentNode = this; return ch; }
    removeChild(ch) { return ch; }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; }
    setAttribute(name, val) { this._attrs[name] = String(val); }
    closest() { if (!this._closestParent) this._closestParent = new FakeElement('DIV'); return this._closestParent; }
    querySelector(sel) { return query(sel, this); }
    querySelectorAll(sel) { return queryAll(sel, this); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      for (const id of this._ownedIds) { const old = registry.get(id); if (old && old._owner === this) registry.delete(id); }
      this._ownedIds = [];
      this._innerHTML = String(html);
      registerFromHtml(this._innerHTML, this);
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v); }
  }
  function registerFromHtml(html, owner) {
    const re = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
    let m;
    while ((m = re.exec(html))) {
      const tag = m[1], attrsStr = m[2];
      const idm = /\bid=["']([^"']+)["']/.exec(attrsStr);
      if (!idm) continue;
      const id = idm[1];
      if (registry.has(id)) continue;
      const rest = attrsStr.replace(/\bid\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/, '');
      const attrs = {};
      const are = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = are.exec(rest))) {
        const name = am[1].toLowerCase();
        attrs[name] = am[2] != null ? am[2] : (am[3] != null ? am[3] : (am[4] != null ? am[4] : ''));
      }
      const el = new FakeElement(tag, id, (attrs.class || '').split(/\s+/).filter(Boolean), attrs);
      el._owner = owner || null;
      if (owner) owner._ownedIds.push(id);
      registry.set(id, el);
    }
  }
  function query(sel, root) {
    sel = String(sel).trim();
    if (sel.startsWith('#')) {
      const m = /^#([\w-]+)(.*)$/.exec(sel);
      const id = m[1]; const rest = m[2].trim();
      let el = registry.get(id);
      if (!el) { el = new FakeElement('DIV', id); el._owner = root || null; registry.set(id, el); }
      if (rest) {
        const key = id + ' ' + rest;
        if (!subElements.has(key)) subElements.set(key, new FakeElement('SPAN'));
        return subElements.get(key);
      }
      return el;
    }
    if (sel.startsWith('.')) {
      const key = ((root && root.id) || 'doc') + '|' + sel;
      if (!classElements.has(key)) classElements.set(key, new FakeElement('DIV'));
      return classElements.get(key);
    }
    const key = 'sel|' + sel;
    if (!classElements.has(key)) classElements.set(key, new FakeElement('DIV'));
    return classElements.get(key);
  }
  function queryAll(sel) {
    sel = String(sel).trim();
    if (sel === '.screen') return staticScreens;
    if (sel === '#stepper .step') return stepEls;
    return [];
  }

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  registerFromHtml(html);
  const screenIds = ['screen-setup', 'screen-threshold', 'screen-threshold-report', 'screen-report'];
  staticScreens = screenIds.map((id) => {
    if (!registry.has(id)) registry.set(id, new FakeElement('SECTION', id, ['screen']));
    const el = registry.get(id); el._classes.add('screen'); return el;
  });
  const stepEls = [1, 2, 3].map((n) => { const el = new FakeElement('DIV', '', ['step']); el.dataset.step = String(n); return el; });
  registry.get('th-run')._classes.add('hidden');
  registry.get('th-interlude')._classes.add('hidden');

  const store = new Map(Object.entries(initialStorage || {}));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear(),
  };
  const document = {
    readyState: 'complete', querySelector: (sel) => query(sel, null), querySelectorAll: (sel) => queryAll(sel),
    getElementById: (id) => query('#' + id, null), createElement: (tag) => new FakeElement(tag),
    addEventListener: () => {}, removeEventListener: () => {}, body: new FakeElement('BODY'), execCommand: () => true,
  };
  class FakeAudioBuffer {
    constructor(channels, length, sampleRate) {
      this.numberOfChannels = channels; this.length = length; this.sampleRate = sampleRate; this.duration = length / sampleRate;
      this._ch = []; for (let c = 0; c < channels; c++) this._ch.push(new Float32Array(length));
    }
    getChannelData(c) { return this._ch[c]; }
    copyToChannel(src, c) { this._ch[c].set(src); }
  }
  let fakeSources = 0;
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = {}; }
    async resume() { this.state = 'running'; }
    async setSinkId() {}
    createBuffer(ch, len, sr) { return new FakeAudioBuffer(ch, len, sr); }
    createBufferSource() {
      fakeSources++;
      const node = {
        buffer: null, onended: null, _timer: null, connect() {}, disconnect() {},
        start() { this._timer = fastSetTimeout(() => { if (this.onended) this.onended(); }, 4); },
        stop() { if (this._timer) realClearTimeout(this._timer); },
      };
      return node;
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  }
  const scrollCalls = [];
  const sandbox = {
    console: { log: (...a) => console.log('[page]', ...a), error: (...a) => console.error('[page-error]', ...a), warn: (...a) => console.warn('[page-warn]', ...a) },
    setTimeout: fastSetTimeout, clearTimeout: realClearTimeout, setInterval, clearInterval,
    document, localStorage, AudioContext: FakeAudioContext,
    navigator: { mediaDevices: null, clipboard: undefined }, confirm: () => true,
    scrollTo: (opts) => { scrollCalls.push(opts); }, history: { scrollRestoration: 'auto' },
    addEventListener: () => {}, removeEventListener: () => {},
    Blob, URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} }, atob: global.atob, btoa: global.btoa,
    location: { href: 'file:///Ear-ID/index.html' }, performance: { now: () => Date.now() }, requestAnimationFrame: (fn) => fastSetTimeout(fn, 1),
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('globalThis.window = globalThis;', ctx);
  for (const f of ['assets/dsp.js', 'assets/report-io.js', 'assets/apo.js', 'assets/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, sandbox, registry, store, getFakeSources: () => fakeSources, doc: document, scrollCalls };
}

async function setupReady(env) {
  const { sandbox, doc } = env;
  const app = sandbox.EarIDApp, state = app.getState(), el = (id) => doc.querySelector('#' + id);
  assert.ok(app, 'EarIDApp exposed');
  assert.equal(app.version, '3.0.0');
  assert.equal(state.setup.refPeakDb, -12);
  assert.equal(el('refPeakOut').textContent, '−12 dBFS');
  assert.equal(el('startThresholdBtn').disabled, true);
  assert.equal(state.preferenceResult, undefined, 'no preference state exists');
  el('ackCheck').checked = true; el('ackCheck').dispatch('change', { target: el('ackCheck') });
  el('hearLeft').checked = true; el('hearLeft').dispatch('change', { target: el('hearLeft') });
  el('hearRight').checked = true; el('hearRight').dispatch('change', { target: el('hearRight') });
  assert.equal(el('startThresholdBtn').disabled, false);
  el('refPeakRange').value = '-7'; el('refPeakRange').dispatch('input', { target: el('refPeakRange') });
  assert.equal(state.setup.refPeakDb, -7);
  el('refPeakRange').value = '-12'; el('refPeakRange').dispatch('input', { target: el('refPeakRange') });
  return { app, state, el };
}

async function runThreshold(env, simThreshold) {
  const { app, state, el } = await setupReady(env);
  el('playLeftBtn').click(); el('playRightBtn').click(); el('playRefBtn').click();
  await tick();
  el('startThresholdBtn').click();
  await waitFor(() => state.screen === 'threshold', 'threshold intro');
  el('th-start-btn').click();
  await waitFor(() => !!app.getRuntime().runSession, 'threshold session started');
  let tone = 0, catchN = 0, replayReal = false, replayCatch = false;
  for (let guard = 0; guard < 20000; guard++) {
    if (state.screen === 'thresholdReport') break;
    const s = app.getRuntime().runSession;
    if (s && s.pending) {
      const p = s.pending;
      if (!replayReal && !p.isCatch) {
        replayReal = true;
        const p0 = p, before = env.getFakeSources(), ear = p.ear;
        assert.equal(el('th-replay-btn').disabled, false);
        el('th-replay-btn').click();
        assert.equal(s.pending, p0); assert.equal(p0.replaysUsed, 1); assert.equal(s.replays[ear], 1);
        assert.equal(el('th-replay-btn').disabled, true);
        el('th-replay-btn').click(); assert.equal(p0.replaysUsed, 1);
        await tick(); assert.ok(env.getFakeSources() > before, 'real replay emitted a tone');
      } else if (!replayCatch && p.isCatch) {
        replayCatch = true;
        const p0 = p, before = env.getFakeSources();
        el('th-replay-btn').click();
        assert.equal(s.pending, p0); assert.equal(p0.replaysUsed, 1);
        assert.equal(env.getFakeSources(), before, 'silent catch replay emits no sound');
      }
      const heard = p.isCatch ? false : (p.offsetDb >= simThreshold[p.ear][p.freq]);
      if (p.isCatch) catchN++; else tone++;
      const btn = heard ? el('th-heard-btn') : el('th-notheard-btn');
      if (!btn.disabled) btn.click();
    } else if (state.screen === 'threshold' && !el('th-interlude').classList.contains('hidden')) {
      el('th-continue-btn').click();
    }
    await tick();
    if (guard % 200 === 0) await new Promise((r) => realSetTimeout(r, 1));
  }
  assert.equal(state.screen, 'thresholdReport', 'threshold report reached');
  assert.ok(tone > 80); assert.ok(catchN > 4); assert.ok(replayReal && replayCatch);
  const tr = state.thresholdResult;
  assert.equal(tr.replayLimit, 1);
  assert.equal(tr.ears.L.replays + tr.ears.R.replays, 2);
  return { app, state, el, tr, tone, catchN };
}

async function importJsonFile(env, obj) {
  const el = env.doc.querySelector('#importFileInput');
  el.files = [{ name: 'history.json', text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) }];
  el.dispatch('change', { target: el });
}
async function importExistingPreset(env, text) {
  const el = env.doc.querySelector('#existingPresetFile');
  assert.ok(el, 'existingPresetFile rendered');
  el.files = [{ name: 'preset.txt', text: async () => text }];
  el.dispatch('change', { target: el });
}

// ---------------------------------------------------------------------------
// A. Threshold -> compensation -> strength switching (v3, 3 steps)
// ---------------------------------------------------------------------------
async function thresholdAndStrengthPath() {
  console.log('=== E2E v3.0: threshold -> per-ear compensation -> strength switch ===');
  const env = makeEnv(); await tick();
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(!/screen-preference|pref-|music-data\.js|tuner\.js|盲听偏好调校/.test(indexHtml), 'preference UI/scripts removed from index.html');
  assert.ok(!fs.existsSync(path.join(ROOT, 'assets', 'music-data.js')), 'music data removed');
  assert.ok(!fs.existsSync(path.join(ROOT, 'assets', 'tuner.js')), 'preference controller removed');
  assert.ok(!fs.existsSync(path.join(ROOT, 'assets', 'music')), 'music attribution folder removed');
  assert.ok(!fs.existsSync(path.join(ROOT, 'tests', 'test-preference.cjs')), 'preference test removed');
  const stepCount = (indexHtml.match(/class="step" data-step/g) || []).length;
  assert.equal(stepCount, 3, '3-step flow');
  assert.ok(!indexHtml.includes('暂停退出'), 'no misleading pause wording');
  assert.ok(indexHtml.includes('可随时退出（未完成不保存进度）'));
  assert.ok(indexHtml.includes('右侧卡片中的「参考音音量校准」') && !indexHtml.includes('下一步的「参考音音量校准」'));
  assert.ok(indexHtml.includes('个人听感与调音实验工具') && !indexHtml.includes('个人听感偏好'));
  const simThreshold = {
    L: { 100: -25, 200: -31, 400: -36, 800: -40, 1000: -40, 1600: -39, 3200: -37, 6400: -33, 12800: -26, 16000: -22 },
    R: { 100: -27, 200: -33, 400: -37, 800: -41, 1000: -42, 1600: -40, 3200: -38, 6400: -34, 12800: -28, 16000: -23 },
  };
  const { app, state, el, tr, tone, catchN } = await runThreshold(env, simThreshold);
  for (const ear of ['L', 'R']) {
    for (const p of tr.ears[ear].points) {
      if (p.freq === 1000 || p.freq === 16000) continue;
      const expect = simThreshold[ear][p.freq] - simThreshold[ear][1000];
      assert.ok(p.relativeDb != null && Math.abs(p.relativeDb - expect) <= 6, `${ear} ${p.freq}: ${p.relativeDb} vs ~${expect}`);
    }
    assert.equal(tr.ears[ear].reliability, 'good'); assert.equal(tr.ears[ear].falseAlarms, 0);
  }
  const thHtml = el('th-report-content').innerHTML;
  assert.ok(thHtml.includes('<svg') && thHtml.includes('双耳相对听阈明细'));
  assert.ok(thHtml.includes('在下一步补偿报告里可切换轻 / 标准 / 强档重算'));
  assert.ok(thHtml.includes('轻 / 标准档降权 ×0.5，强档权重 ×1 仅提示、不降权'));
  assert.ok(!/偏好|盲听/.test(thHtml), 'threshold report no longer mentions preference');
  assert.ok(!/\bundefined\b|\bNaN\b/.test(thHtml));
  el('thr-continue-btn').click();
  await waitFor(() => state.screen === 'report', 'compensation report screen');
  const scroll = env.scrollCalls[env.scrollCalls.length - 1];
  assert.equal(scroll && scroll.top, 0); assert.equal(scroll && scroll.behavior, 'instant');
  let report = app.getReport();
  assert.ok(report && report.app === 'Ear-ID' && report.version === '3.0.0');
  assert.equal(report.compensation.strengthKey, 'standard');
  assert.equal(report.compensation.maxBoostDb, 8); assert.equal(report.compensation.maxCutDb, 8);
  assert.equal(report.compensation.L.filterCount, 9); assert.equal(report.compensation.R.filterCount, 9);
  assert.ok(report.compensation.L.filters.every(f => f.channel === 'L' && f.type === 'PK'));
  assert.ok(report.compensation.R.filters.every(f => f.channel === 'R' && f.type === 'PK'));
  assert.ok(report.compensation.preampDb < 0);
  assert.ok(app._debug.DSP.maxGainDb(report.compensation.filters, 48000).maxGainDb + report.compensation.preampDb <= -0.5);
  const text = report.preset.text;
  assert.equal((text.match(/^Preamp: -?\d+ dB$/gm) || []).length, 1);
  assert.equal((text.match(/^Channel: L$/gm) || []).length, 1);
  assert.equal((text.match(/^Channel: R$/gm) || []).length, 1);
  assert.ok(text.includes('Strength: 标准 · 默认 (60% of measured deviation)'));
  let html = el('report-content').innerHTML;
  assert.ok(html.includes('你的个人听感档案'));
  assert.ok(html.includes('补偿强度档位'));
  assert.ok(html.includes('id="eq-export-card"') && html.includes('id="downloadApoBtn"') && html.includes('id="downloadJsonBtn"'));
  assert.ok(html.includes('id="combined-export-card"'));
  assert.ok(html.includes('听阈补偿 + 已有 APO 预设（第二来源）'));
  assert.ok(html.includes('尚未导入已有 APO 预设作为第二来源'));
  assert.ok(!/pref-|盲听偏好调校|偏好融合|偏好增量/.test(html), 'report has no preference remnants');
  assert.ok(html.includes('确认导入后 Preamp 与 Channel: L/R 滤波器均被识别；不要额外再叠加增益'));
  assert.ok(!html.includes('确认总增益与 Preamp 一致，保存并开启'));
  assert.ok(!/\bundefined\b|\bNaN\b/.test(html));
  let json = app._debug.buildReportJson(report);
  assert.equal(json.schema, 'earid.report/3.0'); assert.equal(json.version, '3.0.0');
  assert.equal(json.compensation.strength.key, 'standard');
  assert.equal(json.finalEq, undefined);
  assert.equal(JSON.stringify(json).includes('preference'), false, 'threshold JSON has no preference fields');
  // Strength switching.
  el('compStrengthSelect').value = 'gentle'; el('compStrengthSelect').dispatch('change', { target: el('compStrengthSelect') });
  report = app.getReport();
  assert.equal(state.compStrength, 'gentle'); assert.equal(report.compensation.maxBoostDb, 6);
  assert.ok(el('toast').textContent.includes('已有预设的合并结果同步更新'));
  assert.equal(report.compensation.L.targets.find(t => t.freq === 100).targetDb, 4);
  assert.ok(report.preset.text.includes('Strength: 轻 · 保守 (50% of measured deviation)'));
  el('compStrengthSelect').value = 'strong'; el('compStrengthSelect').dispatch('change', { target: el('compStrengthSelect') });
  report = app.getReport();
  assert.equal(state.compStrength, 'strong'); assert.equal(report.compensation.maxBoostDb, 12);
  assert.equal(report.compensation.L.targets.find(t => t.freq === 100).targetDb, 12);
  assert.equal(report.compensation.R.targets.find(t => t.freq === 12800).targetDb, 12);
  assert.ok(!/\bundefined\b|\bNaN\b/.test(el('report-content').innerHTML));
  el('downloadApoBtn').click(); el('downloadJsonBtn').click(); el('copyApoBtn').click(); await tick();
  const saved = JSON.parse(env.store.get('earid_state_v4'));
  assert.equal(saved.v, 4); assert.equal(saved.compStrength, 'strong');
  assert.ok(saved.thresholdResult && saved.thresholdResult.ears.L && saved.thresholdResult.ears.R);
  assert.equal('preferenceResult' in saved, false); assert.equal('preferenceSource' in saved, false);
  assert.equal(env.store.has('earid_state_v3'), false);
  console.log(`  threshold complete: ${tone} tone trials, ${catchN} catches, 2 replayed; standard/gentle/strong OK; no preference fields.`);
}

// ---------------------------------------------------------------------------
// B. Flat thresholds -> JSON only
// ---------------------------------------------------------------------------
async function flatPath() {
  console.log('=== E2E v3.0: flat thresholds -> JSON only ===');
  const env = makeEnv();
  const { app, state, el } = await runThreshold(env, {
    L: { 100: -34, 200: -34, 400: -34, 800: -34, 1000: -34, 1600: -34, 3200: -34, 6400: -34, 12800: -34, 16000: -34 },
    R: { 100: -34, 200: -34, 400: -34, 800: -34, 1000: -34, 1600: -34, 3200: -34, 6400: -34, 12800: -34, 16000: -34 },
  });
  const tr = state.thresholdResult;
  for (const ear of ['L', 'R']) for (const p of tr.ears[ear].points) if (p.freq !== 1000) assert.ok(Math.abs(p.relativeDb) <= 0.01);
  el('thr-continue-btn').click();
  await waitFor(() => state.screen === 'report', 'flat report');
  const report = app.getReport();
  assert.equal(report.compensation.status, 'flat'); assert.equal(report.filters.length, 0); assert.equal(report.preset.preampDb, 0);
  const html = el('report-content').innerHTML;
  assert.ok(html.includes('id="flat-export-card"') && !html.includes('id="downloadApoBtn"') && html.includes('id="downloadJsonBtn"'));
  assert.ok(!/\bundefined\b|\bNaN\b/.test(html));
  const json = app._debug.buildReportJson(report);
  assert.equal(json.schema, 'earid.report/3.0'); assert.equal(json.compensation.status, 'flat');
  el('downloadJsonBtn').click(); await tick();
  console.log('  flat path complete: zero filters, no APO download offered, JSON report rendered.');
}

// ---------------------------------------------------------------------------
// C. Import history JSON + combined export with existing APO preset
// ---------------------------------------------------------------------------
async function importAndMergePath() {
  console.log('=== E2E v3.0: import history JSON -> strength switch -> existing APO combined export ===');
  const env = makeEnv(); await tick();
  const app = env.sandbox.EarIDApp, state = app.getState(), el = (id) => env.doc.querySelector('#' + id);
  await importJsonFile(env, V2_FIXTURE);
  await waitFor(() => state.screen === 'thresholdReport' && state.thresholdResult, 'import threshold -> threshold report');
  assert.equal(state.thresholdSource.kind, 'imported'); assert.equal(state.thresholdSource.schema, 'earid.report/2.0');
  assert.ok(el('th-report-content').innerHTML.includes('导入的历史 JSON'));
  el('thr-continue-btn').click();
  await waitFor(() => state.screen === 'report', 'report after import');
  let report = app.getReport();
  assert.equal(report.compensation.strengthKey, 'standard');
  assert.equal(report.compensation.L.targets.find(t => t.freq === 100).targetDb, 6);
  assert.equal(report.compensation.L.targets.find(t => t.freq === 12800).targetDb, 5);
  assert.equal(report.compensation.L.targets.find(t => t.freq === 3200).targetDb, -3.6);
  const stdImportedHtml = el('report-content').innerHTML;
  assert.ok(stdImportedHtml.includes('导入的历史 JSON'));
  assert.ok(stdImportedHtml.includes('极端·降权 ×0.5</span>') && !stdImportedHtml.includes('极端·仅提示</span>'), 'standard extreme markers show down-weighting');
  assert.ok(!stdImportedHtml.includes('极端点（仅提示复测'));
  assert.ok(stdImportedHtml.includes('极端点（已降权 ×0.5，建议复测）'));
  el('compStrengthSelect').value = 'strong'; el('compStrengthSelect').dispatch('change', { target: el('compStrengthSelect') });
  report = app.getReport();
  assert.equal(report.compensation.L.targets.find(t => t.freq === 100).targetDb, 12);
  const strongHtml = el('report-content').innerHTML;
  assert.ok(strongHtml.includes('极端·仅提示</span>') && strongHtml.includes('极端点（仅提示复测，不降权）'), 'strong extreme markers say hint only');
  assert.ok(!strongHtml.includes('极端·降权 ×0.5</span>') && !strongHtml.includes('极端点（已降权') && !strongHtml.includes('降权 ×1'), 'strong does not claim down-weighting');
  assert.ok(strongHtml.includes('强档的「极端·仅提示」只提示复测、不改变权重'));
  const strong100 = report.compensation.L.filters.find(f => f.fc === 100);
  assert.ok(strong100 && strong100.gain > 8, 'strong L100 gain ' + (strong100 && strong100.gain));
  el('compStrengthSelect').value = 'standard'; el('compStrengthSelect').dispatch('change', { target: el('compStrengthSelect') });
  report = app.getReport();
  let cm = app._debug.buildCombinedModel(report);
  assert.equal(cm.ok, false); assert.match(cm.error, /尚未导入已有 APO 预设/);
  // Import clean existing preset through the real file input listener.
  await importExistingPreset(env, EXISTING_CLEAN);
  await waitFor(() => state.existingPreset && state.existingPreset.parsed.ok, 'existing preset imported');
  await sleepTick();
  report = app.getReport();
  cm = app._debug.buildCombinedModel(report);
  assert.equal(cm.ok, true, cm.error || '');
  assert.equal(cm.kind, 'existing'); assert.equal(cm.status, 'ok');
  assert.equal(cm.presetFilterCount, 4); assert.equal(cm.disabledCount, 1);
  const thrCount = report.compensation.filters.length;
  assert.equal(cm.existingFilterCount, 6, '2 universal + L1 + R1 duplicated per ear as applicable');
  assert.equal(cm.filters.length, thrCount + 6);
  assert.equal(cm.oldPreampDb, -6);
  const exEntries = cm.filters.filter(f => f.source === 'existing');
  assert.equal(exEntries.length, 6);
  assert.ok(exEntries.some(f => f.type === 'PK' && f.fc === 80 && f.gain === 2.5 && f.q === 1.1 && f.channel === 'L'));
  assert.ok(exEntries.some(f => f.type === 'HSC' && f.fc === 11000 && f.gain === 3.25 && f.q === 0.7 && f.channel === 'R'));
  assert.equal(exEntries.some(f => f.fc === 3000 && f.channel === 'R'), false);
  assert.equal(exEntries.some(f => f.fc === 11000 && f.channel === 'L'), false);
  for (const fc of [80, 4000]) assert.deepEqual(plain(exEntries.filter(f => f.fc === fc).map(f => f.channel).sort()), ['L', 'R']);
  // Response L = threshold L + applicable existing filters (not summed gains).
  const freqs = [80, 100, 3000, 3200, 11000, 16000];
  const respL = app._debug.APO.earResponseDb(cExFilters(cm), 'L', 48000, freqs);
  const expectChain = cm.chains.L.filters;
  const expected = app._debug.DSP.chainResponseDb(expectChain, 48000, freqs);
  for (let i = 0; i < freqs.length; i++) assert.ok(Math.abs(respL[i] - expected[i]) < 1e-6, `response at ${freqs[i]}`);
  assert.equal(cm.preampDb, app._debug.DSP.computePreampDb(cm.filters, 48000));
  assert.ok(cm.maxGainDb + cm.preampDb <= -0.5);
  const exText = cm.preset.text;
  assert.equal((exText.match(/^Preamp: /gm) || []).length, 1);
  assert.ok(exText.includes('Imported Preamp: -6 dB (recorded but NOT added)'));
  assert.equal((exText.match(/^# Combined export/gm) || []).length, 1, 'no duplicate combined-export comment');
  assert.ok(exText.includes('Threshold compensation strength: 标准 · 默认 (60% of measured deviation).'));
  assert.ok(exText.includes('Gain 2.5 dB Q 1.1') && exText.includes('Gain 3.25 dB Q 0.7'));
  assert.equal((exText.match(/^Channel: L$/gm) || []).length, 1);
  assert.equal((exText.match(/^Channel: R$/gm) || []).length, 1);
  const jsonEx = app._debug.combinedJson(report, cm);
  assert.equal(jsonEx.schema, 'earid.combined/1.0'); assert.equal(jsonEx.secondSource.type, 'existing');
  assert.equal(jsonEx.secondSource.summary.oldPreampIgnored, true);
  assert.equal(jsonEx.final.preampDb, cm.preampDb);
  assert.equal(jsonEx.version, '3.0.0');
  assert.equal('preferenceResult' in jsonEx, false);
  let html = el('report-content').innerHTML;
  assert.ok(html.includes('已解析：</strong>4 个支持的 ON 滤波器'));
  assert.ok(html.includes('id="downloadCombinedApoBtn"') && html.includes('id="downloadCombinedJsonBtn"'));
  assert.ok(html.includes('第二来源贡献：已有 APO 预设'));
  assert.ok(html.includes('最终完整链（总 / L / R）') && !html.includes('最终完整链（总 / L / R / 双耳共用）'));
  assert.ok(html.includes('已有预设支持的 ON 滤波器') && html.includes('最终链中的已有预设条目'));
  assert.ok(html.includes('已解析的已有预设滤波器原样保留'));
  assert.ok(!/偏好|盲听/.test(html), 'combined UI has no preference wording');
  assert.ok(!/\bundefined\b|\bNaN\b/.test(html));
  const drivePath = /(^|["'\s(])[A-Za-z]:[\\/]/;
  assert.ok(!drivePath.test(JSON.stringify(jsonEx)) && !drivePath.test(exText), 'no absolute drive paths leaked');
  el('downloadCombinedApoBtn').click(); el('downloadCombinedJsonBtn').click(); el('copyCombinedApoBtn').click(); await tick();
  // Universal-only existing preset plus flat threshold -> single universal chain.
  const flatEnv = makeEnv(); await tick();
  const fapp = flatEnv.sandbox.EarIDApp, fstate = fapp.getState(), fel = (id) => flatEnv.doc.querySelector('#' + id);
  const flatTr = JSON.parse(JSON.stringify(V2_FIXTURE.thresholdResult));
  for (const ear of ['L', 'R']) for (const p of flatTr.ears[ear].points) p.relativeDb = 0;
  await importJsonFile(flatEnv, JSON.stringify({ schema: 'earid.report/2.0', version: '1.2.0', thresholdResult: flatTr }));
  await waitFor(() => fstate.screen === 'thresholdReport', 'flat import');
  fel('thr-continue-btn').click(); await waitFor(() => fstate.screen === 'report', 'flat report');
  await importExistingPreset(flatEnv, 'Preamp: -8 dB\nFilter 1: ON PK Fc 250 Hz Gain 4.56 dB Q 1.4\nFilter 2: ON LSC Fc 105 Hz Gain 2 dB Q 0.7\n');
  await waitFor(() => fstate.existingPreset && fstate.existingPreset.parsed.ok, 'flat existing imported');
  await sleepTick();
  const fcm = fapp._debug.buildCombinedModel(fapp.getReport());
  assert.equal(fcm.ok, true, fcm.error || '');
  assert.equal(fcm.status, 'ok'); assert.equal(fcm.filters.length, 2);
  assert.ok(fcm.filters.every(f => !f.channel));
  assert.ok(fcm.preset.text.includes('Gain 4.56 dB') && !/^Channel:/m.test(fcm.preset.text));
  const flatHtml = fel('report-content').innerHTML;
  assert.ok(flatHtml.includes('最终完整链（总 / 双耳共用）') && !flatHtml.includes('最终完整链（总 / L / R / 双耳共用）'), 'universal chain stat label matches 2 values');
  assert.equal(fcm.preampDb, app._debug.DSP.computePreampDb(fcm.filters, 48000));
  // Unsupported directives: explicit list + block until acknowledged, then only supported filters merged.
  await importExistingPreset(env, EXISTING_UNSUPPORTED);
  await waitFor(() => state.existingPreset && state.existingPreset.parsed && !state.existingPreset.parsed.complete, 'unsupported preset parsed');
  await sleepTick();
  report = app.getReport();
  const blocked = app._debug.buildCombinedModel(report);
  assert.equal(blocked.ok, false); assert.equal(blocked.error, 'unparsed_directives');
  assert.equal(state.existingPreset.parsed.filters.length, 2);
  html = el('report-content').innerHTML;
  assert.ok(html.includes('GraphicEQ') && html.includes('Include: another-preset.txt') && html.includes('VST: SomePlugin') && html.includes('id="existingAckCheck"'));
  assert.ok(!html.includes('id="downloadCombinedApoBtn"'));
  assert.ok(!/\bundefined\b|\bNaN\b/.test(html));
  el('existingAckCheck').checked = true; el('existingAckCheck').dispatch('change', { target: el('existingAckCheck') });
  await sleepTick();
  const acked = app._debug.buildCombinedModel(app.getReport());
  assert.equal(acked.ok, true, acked.error || '');
  assert.equal(acked.acknowledgedUnsupported, true);
  assert.equal(acked.presetFilterCount, 2); assert.equal(acked.existingFilterCount, 2);
  assert.equal(acked.filters.length, report.compensation.filters.length + 2);
  assert.ok(acked.preset.text.includes('Acknowledged unsupported lines not merged: 4'));
  assert.ok(!acked.preset.text.includes('GraphicEQ') && !acked.preset.text.includes('Include:'));
  html = el('report-content').innerHTML;
  assert.ok(html.includes('id="downloadCombinedApoBtn"'));
  assert.ok(!/\bundefined\b|\bNaN\b/.test(html));
  el('downloadCombinedApoBtn').click(); el('downloadCombinedJsonBtn').click(); await tick();
  // A preset with only unsupported directives (no supported filters) must not offer a pointless ignore checkbox.
  await importExistingPreset(env, 'Preamp: -3 dB\nGraphicEQ: 20 -3; 100 3\nInclude: other.txt\n');
  await waitFor(() => state.existingPreset && state.existingPreset.parsed && state.existingPreset.parsed.ok === false, 'unsupported-only parsed');
  await sleepTick();
  const badOnly = app._debug.buildCombinedModel(app.getReport());
  assert.equal(badOnly.ok, false);
  assert.notEqual(badOnly.error, 'unparsed_directives');
  const badOnlyHtml = el('report-content').innerHTML;
  assert.ok(badOnlyHtml.includes('无法使用这个预设') && badOnlyHtml.includes('GraphicEQ') && badOnlyHtml.includes('Include: other.txt'));
  assert.ok(!badOnlyHtml.includes('id="existingAckCheck"'), 'no ignore-confirmation for unusable preset');
  assert.ok(badOnlyHtml.includes('该文件没有可合并的已解析 PK / LSC / HSC 滤波器，因此不提供确认忽略'));
  assert.ok(!badOnlyHtml.includes('id="downloadCombinedApoBtn"') && !/\bundefined\b|\bNaN\b/.test(badOnlyHtml));
  console.log('  import/strength + existing clean/flat/unsupported-ack/unsupported-only paths passed.');
}
function cExFilters(cm) { return cm.filters; }
const sleepTick = async () => { await tick(); await tick(); };

// ---------------------------------------------------------------------------
// D. Preference feature is gone; legacy v3 storage drops old preference fields
// ---------------------------------------------------------------------------
async function preferenceRemovalAndMigrationPath() {
  console.log('=== E2E v3.0: preference removal + legacy storage migration ===');
  const env = makeEnv(); await tick();
  const el = (id) => env.doc.querySelector('#' + id);
  // Importing an old preference module JSON is explicitly rejected and changes nothing.
  const before = env.store.size;
  await importJsonFile(env, { schema: 'earid.preference/1.0', bands: [{ key: 'low', status: 'confirmed', gainDb: 4 }] });
  await waitFor(() => /盲听偏好模块已移除/.test(el('toast').textContent), 'preference import rejected');
  assert.equal(env.sandbox.EarIDApp.getState().thresholdResult, null);
  assert.equal(env.store.has('earid_state_v4'), false);
  assert.equal(env.store.size, before);
  // Legacy v3 stored threshold + preference -> migrate threshold only, remove old key.
  const legacy = {
    v: 3, savedAt: '2026-12-28T10:00:00.000Z', refPeakDb: -12, inPageMusicGainDb: -18, compStrength: 'gentle',
    thresholdResult: JSON.parse(JSON.stringify(V2_FIXTURE.thresholdResult)),
    thresholdSource: { kind: 'test', originalCreatedAt: '2026-12-28T09:59:00.000Z', engineVersion: '2.0.0' },
    preferenceResult: { schema: 'earid.preference/1.0', gains: [4, -2, null], filters: [{ type: 'LSC', fc: 105, gain: 4, q: 0.7 }] },
    preferenceSource: { kind: 'test' },
  };
  const env2 = makeEnv({ earid_state_v3: JSON.stringify(legacy) });
  await tick(); await sleepTick();
  const app = env2.sandbox.EarIDApp, state = app.getState();
  assert.equal(state.screen, 'report', 'legacy threshold restored to report');
  assert.equal(state.compStrength, 'gentle');
  assert.ok(state.thresholdResult && state.thresholdResult.ears.L);
  assert.equal(state.preferenceResult, undefined);
  assert.equal(env2.store.has('earid_state_v3'), false, 'old v3 storage removed');
  const saved = JSON.parse(env2.store.get('earid_state_v4'));
  assert.equal(saved.v, 4); assert.equal(saved.compStrength, 'gentle');
  assert.equal('preferenceResult' in saved, false); assert.equal('preferenceSource' in saved, false);
  assert.equal('inPageMusicGainDb' in saved, false);
  const legacyHtml = env2.doc.querySelector('#report-content').innerHTML;
  assert.ok(legacyHtml.includes('id="combined-export-card"'));
  assert.ok(legacyHtml.includes('数据来源：本机保存的历史听阈') && legacyHtml.includes('原引擎 v2.0.0') && legacyHtml.includes('原记录时间'), 'legacy source attribution is not mislabeled as current test');
  assert.ok(!legacyHtml.includes('本次听阈实测'));
  assert.ok(!/偏好|盲听/.test(legacyHtml));
  console.log('  preference import rejected; legacy v3 preference dropped, threshold/settings migrated to v4.');
}

(async () => {
  await thresholdAndStrengthPath();
  await flatPath();
  await importAndMergePath();
  await preferenceRemovalAndMigrationPath();
  console.log('\nALL E2E v3.0 DOM-STUB TESTS PASSED');
})().catch((e) => { console.error('E2E FAILED:', e && e.stack || e); process.exitCode = 1; });
