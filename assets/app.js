/*
 * Ear-ID · Personal Listening Lab — application logic (v3.0)
 * Runs entirely locally in the browser. No network requests, no uploads.
 * Modules: per-ear hearing-threshold compensation + combined export with an
 * imported existing APO preset (exact per-channel cascade, unified Preamp).
 */
(function () {
  'use strict';

  const DSP = window.EarIDDSP;
  const IO = window.EarIDIO;
  const APO = window.EarIDAPO;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MINUS = '−';
  const APP_VERSION = IO.APP_VERSION;
  const STORAGE_KEY = 'earid_state_v4';
  const LEGACY_KEYS = ['earid_state_v3', 'earid_state_v2'];
  const REF_PEAK_MIN = -42;
  const REF_PEAK_MAX = -7;
  const REF_PEAK_DEFAULT = -12;
  const THRESH_BASE = [100, 200, 400, 800, 1600, 3200, 6400, 12800];
  const THRESH_ANCHOR = 1000;
  const THRESH_EXTRA = 16000;
  const THRESH_FLOOR = -60;
  const THRESH_MAX_BOOST = 6;
  const THRESH_RESOLUTION = 2.5;
  const CATCH_EVERY = 7;
  const TONE_DURATION = 0.85;
  const CUE_DURATION = 0.48;
  const THRESH_REPLAY_LIMIT = 1;

  // ---------------------------------------------------------------------------
  // Formatting / small helpers
  // ---------------------------------------------------------------------------
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fileStamp(iso) {
    const d = iso ? new Date(iso) : new Date();
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  }
  function signed(v, digits = 1) {
    if (v == null || !isFinite(v)) return '—';
    let n = Number(v);
    if (Math.abs(n) < 0.05) n = 0;
    const s = Math.abs(n).toFixed(digits);
    if (n > 0) return '+' + s;
    if (n < 0) return MINUS + s;
    return digits ? (0).toFixed(digits) : '0';
  }
  function dbOut(v, digits = 1) {
    if (v == null || !isFinite(v)) return '—';
    return signed(v, digits).replace('+', '') + ' dB';
  }
  function fmtHz(f) {
    if (f >= 1000) { const k = f / 1000; return (Number.isInteger(k) ? k : +k.toFixed(1)) + 'k'; }
    return String(f);
  }
  function round1(x) { return Math.round(x * 10) / 10; }
  function round2(x) { return Math.round(x * 100) / 100; }
  function randSeed() { return ((Date.now() & 0x7fffffff) ^ Math.floor(Math.random() * 0xffffffff)) >>> 0; }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function shuffle(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  let toastTimer = null;
  function showToast(msg, ms = 2800, warn = false) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle('warn', !!warn);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ---------------------------------------------------------------------------
  // Application state
  // ---------------------------------------------------------------------------
  const state = {
    screen: 'setup',
    setup: { refPeakDb: REF_PEAK_DEFAULT, ack: false, hearLeft: false, hearRight: false, deviceLabel: '', deviceId: null },
    compStrength: DSP.COMP_DEFAULT_STRENGTH,
    thresholdResult: null,
    thresholdSource: null,
    existingPreset: null, // memory only: { parsed, importedAt, acknowledged }
  };
  let runSession = null;
  let reportModel = null;

  // ---------------------------------------------------------------------------
  // Audio engine (threshold tones only)
  // ---------------------------------------------------------------------------
  const AudioEngine = {
    ctx: null,
    active: null,
    async ensure() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) throw new Error('当前浏览器不支持 Web Audio API，请使用新版 Edge / Chrome。');
        this.ctx = new AC({ latencyHint: 'interactive' });
      }
      if (this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch (_) {} }
      return this.ctx;
    },
    stop() {
      const a = this.active;
      if (!a) return;
      this.active = null;
      try { a.src.onended = null; a.src.stop(); } catch (_) {}
      try { a.src.disconnect(); a.gain.disconnect(); } catch (_) {}
      a.resolve('stopped');
    },
    playBuffer(audioBuffer, opts) {
      opts = opts || {};
      const vol = opts.volume == null ? 1 : opts.volume;
      return this.ensure().then((ctx) => {
        this.stop();
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        const gain = ctx.createGain();
        gain.gain.value = vol;
        src.connect(gain);
        gain.connect(ctx.destination);
        return new Promise((resolve) => {
          const token = { src, gain, resolve };
          this.active = token;
          src.onended = () => {
            if (this.active === token) this.active = null;
            try { src.disconnect(); gain.disconnect(); } catch (_) {}
            resolve('ended');
          };
          try { src.start(); } catch (e) { if (this.active === token) this.active = null; resolve('error'); }
        });
      });
    },
  };

  function buildToneBuffer(ctx, freq, ear, levelDb, opts) {
    opts = opts || {};
    const sr = ctx.sampleRate;
    const dur = opts.durationSec || TONE_DURATION;
    const n = Math.max(1, Math.floor(sr * dur));
    const buf = ctx.createBuffer(2, n, sr);
    const amp = Math.min(0.95, DSP.dbToLin(levelDb));
    const fade = Math.max(1, Math.floor(sr * (opts.fadeSec || 0.025)));
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      const active = ear === 'both' || (ear === 'L' && ch === 0) || (ear === 'R' && ch === 1);
      if (!active) continue;
      for (let i = 0; i < n; i++) {
        let g = 1;
        if (i < fade) g = 0.5 - 0.5 * Math.cos(Math.PI * i / fade);
        else if (i > n - fade) g = 0.5 - 0.5 * Math.cos(Math.PI * (n - i) / fade);
        d[i] = amp * g * Math.sin(2 * Math.PI * freq * i / sr);
      }
    }
    return buf;
  }
  function earName(ear) { return ear === 'L' ? '左耳' : '右耳'; }

  // ---------------------------------------------------------------------------
  // Screens & stepper
  // ---------------------------------------------------------------------------
  const SCREEN_IDS = { setup: 'screen-setup', threshold: 'screen-threshold', thresholdReport: 'screen-threshold-report', report: 'screen-report' };
  const SCREEN_STEP = { setup: 1, threshold: 2, thresholdReport: 2, report: 3 };
  function showScreen(name) {
    state.screen = name;
    $$('.screen').forEach((el) => el.classList.toggle('active', el.id === SCREEN_IDS[name]));
    const step = SCREEN_STEP[name] || 1;
    $$('#stepper .step').forEach((el) => {
      const n = Number(el.dataset.step);
      el.classList.toggle('active', n === step);
      el.classList.toggle('done', n < step || (name === 'report' && n <= step));
    });
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }

  // ---------------------------------------------------------------------------
  // Persistence (v4: threshold module only; legacy preference fields are ignored and cleaned up)
  // ---------------------------------------------------------------------------
  function saveProgress() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        v: 4, savedAt: new Date().toISOString(), refPeakDb: state.setup.refPeakDb,
        compStrength: state.compStrength, thresholdResult: state.thresholdResult, thresholdSource: state.thresholdSource,
      }));
    } catch (_) { /* storage may be disabled under file:// in some browsers; app still works */ }
  }
  function loadProgress() {
    try {
      let raw = localStorage.getItem(STORAGE_KEY);
      let legacy = false;
      if (!raw) {
        for (const k of LEGACY_KEYS) { raw = localStorage.getItem(k); if (raw) { legacy = true; break; } }
      }
      if (!raw) return false;
      const d = JSON.parse(raw);
      if (!d) return false;
      if (legacy || d.v === 2 || d.v === 3) {
        if (typeof d.refPeakDb === 'number' && d.refPeakDb >= REF_PEAK_MIN && d.refPeakDb <= REF_PEAK_MAX) state.setup.refPeakDb = d.refPeakDb;
        if (d.compStrength && DSP.COMP_STRENGTH_PRESETS[d.compStrength]) state.compStrength = d.compStrength;
        let restored = false;
        if (d.thresholdResult) {
          const v = IO.validateThresholdResult(d.thresholdResult);
          if (v.ok) {
            state.thresholdResult = v.thresholdResult;
            state.thresholdSource = { kind: 'legacy-saved', schema: 'earid.report/2.0', version: d.v === 3 ? '2.0.0' : '1.2.0', originalCreatedAt: d.thresholdResult.createdAt || d.savedAt || null, importedAt: null, engineVersion: APP_VERSION };
            restored = true;
          }
        }
        // Old preference results and any other legacy fields are intentionally dropped.
        try { LEGACY_KEYS.forEach((k) => localStorage.removeItem(k)); } catch (_) {}
        if (restored) saveProgress();
        return restored ? 'report' : false;
      }
      if (d.v !== 4) return false;
      if (typeof d.refPeakDb === 'number' && d.refPeakDb >= REF_PEAK_MIN && d.refPeakDb <= REF_PEAK_MAX) state.setup.refPeakDb = d.refPeakDb;
      if (d.compStrength && DSP.COMP_STRENGTH_PRESETS[d.compStrength]) state.compStrength = d.compStrength;
      if (d.thresholdResult) {
        const v = IO.validateThresholdResult(d.thresholdResult);
        if (v.ok) {
          state.thresholdResult = v.thresholdResult;
          state.thresholdSource = d.thresholdSource || { kind: 'saved', originalCreatedAt: v.thresholdResult.createdAt || d.savedAt || null, engineVersion: APP_VERSION };
          return 'report';
        }
      }
      return false;
    } catch (_) { return false; }
  }
  function clearSaved() { try { localStorage.removeItem(STORAGE_KEY); LEGACY_KEYS.forEach((k) => localStorage.removeItem(k)); } catch (_) {} }

  // ---------------------------------------------------------------------------
  // Setup screen
  // ---------------------------------------------------------------------------
  function renderSetup() {
    const r = $('#refPeakRange'); if (r) r.value = String(state.setup.refPeakDb);
    const out = $('#refPeakOut'); if (out) out.textContent = MINUS + Math.abs(Math.round(state.setup.refPeakDb)) + ' dBFS';
    const dev = $('#outputDeviceName');
    if (dev) dev.textContent = state.setup.deviceLabel || '系统默认输出设备';
    const ack = $('#ackCheck'); if (ack) ack.checked = !!state.setup.ack;
    const hl = $('#hearLeft'); if (hl) hl.checked = !!state.setup.hearLeft;
    const hr = $('#hearRight'); if (hr) hr.checked = !!state.setup.hearRight;
    const btn = $('#startThresholdBtn');
    if (btn) btn.disabled = !(state.setup.ack && state.setup.hearLeft && state.setup.hearRight);
  }

  async function chooseOutputDevice() {
    try {
      const ctx = await AudioEngine.ensure();
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.selectAudioOutput !== 'function' || typeof ctx.setSinkId !== 'function') {
        showToast('当前浏览器不支持在网页内选输出设备：请把你正在使用的耳机设为系统默认播放设备。', 5200, true);
        return;
      }
      const device = await navigator.mediaDevices.selectAudioOutput();
      await ctx.setSinkId(device.deviceId);
      state.setup.deviceLabel = device.label || '已选择的输出设备';
      state.setup.deviceId = device.deviceId;
      renderSetup();
      showToast('输出设备已切换到：' + state.setup.deviceLabel, 3200);
    } catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) showToast('未选择输出设备，继续使用当前默认输出。', 2600);
      else showToast('选择输出设备失败：' + (e && e.message ? e.message : e) + '。请直接使用系统默认输出。', 4800, true);
    }
  }

  async function playCue(side) {
    try {
      const ctx = await AudioEngine.ensure();
      const level = state.setup.refPeakDb - 4;
      const buf = buildToneBuffer(ctx, 587, side === 'both' ? 'both' : side, level, { durationSec: CUE_DURATION, fadeSec: 0.02 });
      await AudioEngine.playBuffer(buf, { volume: 1 });
    } catch (e) { showToast('无法播放提示音：' + e.message, 4000, true); }
  }
  async function playRefTone() {
    try {
      const ctx = await AudioEngine.ensure();
      const buf = buildToneBuffer(ctx, THRESH_ANCHOR, 'both', state.setup.refPeakDb, { durationSec: 0.9, fadeSec: 0.03 });
      await AudioEngine.playBuffer(buf, { volume: 1 });
    } catch (e) { showToast('无法播放参考音：' + e.message, 4000, true); }
  }

  // ---------------------------------------------------------------------------
  // Threshold test
  // ---------------------------------------------------------------------------
  function setThresholdView(view) {
    ['intro', 'run', 'interlude'].forEach((v) => { const el = $('#th-' + v); if (el) el.classList.toggle('hidden', v !== view); });
  }
  function setThresholdButtons(enabled) {
    const a = $('#th-heard-btn'), b = $('#th-notheard-btn');
    if (a) a.disabled = !enabled;
    if (b) b.disabled = !enabled;
  }
  function makeThresholdSession(include16k) {
    const seed = randSeed();
    const rng = mulberry32(seed);
    const firstEar = rng() < 0.5 ? 'L' : 'R';
    const order = [firstEar, firstEar === 'L' ? 'R' : 'L'];
    const schedules = {};
    for (const ear of ['L', 'R']) {
      const base = THRESH_BASE.concat([THRESH_ANCHOR, THRESH_ANCHOR]);
      if (include16k) base.push(THRESH_EXTRA);
      schedules[ear] = shuffle(base, rng);
    }
    return {
      seed, include16k, earOrder: order, schedules,
      measurements: { L: {}, R: {} }, catches: { L: { n: 0, falseAlarms: 0 }, R: { n: 0, falseAlarms: 0 } },
      replays: { L: 0, R: 0 },
      cancelled: false, pending: null, trialTimer: null, earState: null, interludeResolve: null,
      clampedCount: 0,
    };
  }
  function updateReplayButton() {
    const btn = $('#th-replay-btn'), cnt = $('#th-replay-count');
    const s = runSession, p = s && s.pending;
    const left = p ? Math.max(0, THRESH_REPLAY_LIMIT - (p.replaysUsed || 0)) : 0;
    if (btn) btn.disabled = !p || left <= 0;
    if (cnt) cnt.textContent = p ? (left > 0 ? '（本试次还可重听 ' + left + ' 次）' : '（本试次重听已用完）') : '';
  }
  function updateThresholdProgress(ear, index, total, session) {
    const earEl = $('#th-run-ear'); if (earEl) earEl.innerHTML = '<span class="ear-dot"></span> ' + earName(ear);
    const lab = $('#th-run-progress-label'); if (lab) lab.textContent = '第 ' + Math.min(index + 1, total) + ' / ' + total + ' 个测点';
    const pct = Math.round(Math.max(0, Math.min(1, index / total)) * 100);
    const pctEl = $('#th-run-progress-pct'); if (pctEl) pctEl.textContent = pct + '%';
    const bar = $('#th-run-progress-bar'); if (bar) bar.style.width = pct + '%';
    const tm = $('#th-trial-meta'); if (tm) tm.textContent = earName(ear) + ' · 第 ' + Math.min(index + 1, total) + ' / ' + total + ' 个测点';
    const dots = $('#th-trial-dots');
    if (dots) {
      let html = '';
      for (let i = 0; i < total; i++) html += '<i class="' + (i < index ? 'on' : (i === index ? 'cur' : '')) + '"></i>';
      dots.innerHTML = html;
    }
  }
  function presentThresholdTone(session, p, isReplay) {
    const status = $('#th-status'), sub = $('#th-sub'), orb = $('#th-orb');
    if (status) status.textContent = isReplay ? '再听一次…' : '仔细听…';
    if (sub) sub.textContent = earName(p.ear) + ' · 很小的声音也可能出现，请保持专注';
    if (orb) { orb.classList.remove('silent'); orb.classList.add('playing'); }
    if (!p.isCatch) {
      try {
        const ctx = AudioEngine.ctx;
        const buf = buildToneBuffer(ctx, p.freq, p.ear, state.setup.refPeakDb + p.offsetDb);
        AudioEngine.playBuffer(buf, { volume: 1 }).then((res) => { if (res === 'error' && !session.cancelled) showToast('声音播放失败，请点击页面后重试。', 3000, true); });
      } catch (e) { console.error(e); showToast('声音生成失败：' + e.message, 3500, true); }
    }
    clearTimeout(session.trialTimer);
    session.trialTimer = setTimeout(() => {
      if (session.pending === p) {
        if (orb) orb.classList.remove('playing');
        if (status) status.textContent = '刚才听到了吗？';
        if (sub) sub.textContent = '按你的真实感受选择，不必猜测';
      }
    }, TONE_DURATION * 1000 + 40);
  }
  function runSingleTrial(session, ear, freq, offsetDb, isCatch) {
    return new Promise((resolve) => {
      if (session.cancelled) { resolve('cancelled'); return; }
      const p = { ear, freq, offsetDb, isCatch, resolve, replaysUsed: 0 };
      session.pending = p;
      setThresholdButtons(true);
      presentThresholdTone(session, p, false);
      updateReplayButton();
    });
  }
  function replayThresholdTone() {
    const s = runSession;
    if (!s || !s.pending) return;
    if (state.screen !== 'threshold') return;
    const run = $('#th-run');
    if (run && run.classList.contains('hidden')) return;
    const p = s.pending;
    if ((p.replaysUsed || 0) >= THRESH_REPLAY_LIMIT) return;
    p.replaysUsed = (p.replaysUsed || 0) + 1;
    s.replays[p.ear] = (s.replays[p.ear] || 0) + 1;
    presentThresholdTone(s, p, true);
    updateReplayButton();
  }
  function answerThreshold(kind) {
    const s = runSession;
    if (!s || !s.pending) return;
    const p = s.pending;
    s.pending = null;
    clearTimeout(s.trialTimer);
    AudioEngine.stop();
    const orb = $('#th-orb'); if (orb) orb.classList.remove('playing');
    setThresholdButtons(false);
    updateReplayButton();
    const status = $('#th-status'); if (status) status.textContent = '已记录';
    p.resolve(kind === 'heard' ? 'heard' : 'notheard');
  }
  async function presentYesNo(session, ear, freq, offsetDb) {
    if (session.cancelled) return 'cancelled';
    if (session.earState.realSinceCatch >= CATCH_EVERY) {
      session.earState.realSinceCatch = 0;
      const a = await runSingleTrial(session, ear, null, null, true);
      if (session.cancelled) return 'cancelled';
      session.catches[ear].n++;
      if (a === 'heard') session.catches[ear].falseAlarms++;
      await sleep(330);
      if (session.cancelled) return 'cancelled';
    }
    session.earState.realSinceCatch++;
    const ans = await runSingleTrial(session, ear, freq, offsetDb, false);
    await sleep(330);
    return session.cancelled ? 'cancelled' : ans;
  }
  async function measureFrequency(session, ear, freq) {
    const present = (off) => presentYesNo(session, ear, freq, off);
    let ans = await present(0);
    if (session.cancelled || ans === 'cancelled') return { cancelled: true };
    let hi, lo;
    if (ans === 'heard') {
      hi = 0; let cur = 0; let hitFloor = false;
      while (true) {
        cur = Math.max(THRESH_FLOOR, cur - 10);
        const h = await present(cur);
        if (session.cancelled || h === 'cancelled') return { cancelled: true };
        if (h === 'heard') {
          hi = cur;
          if (cur <= THRESH_FLOOR) { hitFloor = true; break; }
        } else { lo = cur; break; }
      }
      if (hitFloor) return { offsetDb: THRESH_FLOOR, clamped: 'floor' };
    } else {
      lo = 0; let found = false;
      for (const cand of [3, THRESH_MAX_BOOST]) {
        const h = await present(cand);
        if (session.cancelled || h === 'cancelled') return { cancelled: true };
        if (h === 'heard') { hi = cand; found = true; break; }
        lo = cand;
      }
      if (!found) return { unmeasured: true, offsetDb: null, clamped: 'above_max' };
    }
    while (hi - lo > THRESH_RESOLUTION) {
      const mid = (hi + lo) / 2;
      const h = await present(mid);
      if (session.cancelled || h === 'cancelled') return { cancelled: true };
      if (h === 'heard') hi = mid; else lo = mid;
    }
    return { offsetDb: hi, clamped: null };
  }
  async function runThresholdSession(include16k) {
    const session = makeThresholdSession(include16k);
    runSession = session;
    showScreen('threshold');
    setThresholdView('run');
    try {
      for (let ei = 0; ei < session.earOrder.length; ei++) {
        if (session.cancelled) return;
        const ear = session.earOrder[ei];
        const schedule = session.schedules[ear];
        session.earState = { realSinceCatch: 0 };
        for (let i = 0; i < schedule.length; i++) {
          if (session.cancelled) return;
          updateThresholdProgress(ear, i, schedule.length, session);
          await sleep(260);
          if (session.cancelled) return;
          const freq = schedule[i];
          const res = await measureFrequency(session, ear, freq);
          if (session.cancelled || (res && res.cancelled)) return;
          const bag = session.measurements[ear][freq] || (session.measurements[ear][freq] = []);
          if (res.unmeasured) bag.push(null); else { bag.push(res.offsetDb); if (res.clamped) session.clampedCount++; }
          updateThresholdProgress(ear, i + 1, schedule.length, session);
          await sleep(220);
        }
        if (session.cancelled) return;
        if (ei < session.earOrder.length - 1) {
          setThresholdButtons(false);
          $('#th-interlude-title').textContent = earName(ear) + '完成！';
          $('#th-interlude-text').textContent = '放松肩颈、眨眨眼。准备好后点击下方按钮，继续测' + earName(session.earOrder[ei + 1]) + '。';
          setThresholdView('interlude');
          const cont = await new Promise((resolve) => { session.interludeResolve = resolve; });
          session.interludeResolve = null;
          if (!cont || session.cancelled) return;
          setThresholdView('run');
        }
      }
      if (session.cancelled) return;
      finalizeThreshold(session);
    } catch (e) {
      console.error(e);
      if (!session.cancelled) showToast('听阈测试出现错误：' + (e && e.message ? e.message : e), 4200, true);
      if (runSession === session) { runSession = null; showScreen('threshold'); setThresholdView('intro'); }
    }
  }
  function finalizeThreshold(session) {
    if (runSession === session) runSession = null;
    AudioEngine.stop();
    const result = {
      createdAt: new Date().toISOString(), refPeakDb: state.setup.refPeakDb, include16k: session.include16k,
      replayLimit: THRESH_REPLAY_LIMIT, earOrder: session.earOrder.slice(), floorDb: THRESH_FLOOR, maxBoostDb: THRESH_MAX_BOOST, ears: {},
    };
    const baseFreqs = THRESH_BASE.concat([THRESH_ANCHOR]);
    const allFreqs = baseFreqs.concat(session.include16k ? [THRESH_EXTRA] : []);
    for (const ear of ['L', 'R']) {
      const m = session.measurements[ear];
      const anchorVals = (m[THRESH_ANCHOR] || []).filter((v) => typeof v === 'number');
      const anchor = anchorVals.length ? anchorVals.reduce((a, b) => a + b, 0) / anchorVals.length : null;
      const points = allFreqs.map((freq) => {
        const raw = m[freq] || [];
        const vals = raw.filter((v) => typeof v === 'number');
        const offset = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        let relativeDb = null;
        if (offset != null && anchor != null) relativeDb = freq === THRESH_ANCHOR ? 0 : round1(offset - anchor);
        return { freq, offsetDb: offset == null ? null : round1(offset), relativeDb, unmeasured: raw.length > 0 && vals.length === 0, clamped: offset != null && offset <= THRESH_FLOOR + 0.01 };
      });
      const retestDiff = anchorVals.length >= 2 ? Math.abs(round1(anchorVals[0] - anchorVals[1])) : null;
      const catches = session.catches[ear];
      const falseAlarmRate = catches.n > 0 ? catches.falseAlarms / catches.n : 0;
      let reliability = 'good', reasons = [];
      if (anchor == null) { reliability = 'low'; reasons.push('1 kHz 参考点未测得'); }
      if (catches.n > 0 && falseAlarmRate > 0.35) { reliability = 'low'; reasons.push('静音诱饵误报偏多'); }
      else if (catches.n > 0 && falseAlarmRate > 0.2) { if (reliability === 'good') reliability = 'warn'; reasons.push('偶尔对静音误报'); }
      if (retestDiff != null) {
        if (retestDiff > 8) { reliability = 'low'; reasons.push('1 kHz 两次复测相差较大'); }
        else if (retestDiff > 4) { if (reliability === 'good') reliability = 'warn'; reasons.push('1 kHz 两次复测有波动'); }
      } else if (reliability !== 'low' || !reasons.length) { if (reliability === 'good') reliability = 'warn'; reasons.push('1 kHz 复测次数不足'); }
      result.ears[ear] = {
        points, anchorOffsetDb: anchor == null ? null : round1(anchor), retestDiffDb: retestDiff,
        retestValues: anchorVals.map((v) => round1(v)),
        replays: session.replays && session.replays[ear] ? session.replays[ear] : 0,
        catches: catches.n, falseAlarms: catches.falseAlarms, falseAlarmRate: Math.round(falseAlarmRate * 100) / 100,
        reliability, reasons,
      };
    }
    state.thresholdResult = result;
    state.thresholdSource = { kind: 'test', schema: null, version: APP_VERSION, originalCreatedAt: result.createdAt, importedAt: null, engineVersion: APP_VERSION };
    reportModel = null;
    saveProgress();
    renderThresholdReport();
    showScreen('thresholdReport');
  }

  function reliabilityMeta(level) {
    if (level === 'good') return { label: '可信度良好', cls: 'good', icon: '✓' };
    if (level === 'warn') return { label: '可信度一般', cls: 'warn', icon: '!' };
    return { label: '可信度偏低', cls: 'low', icon: '!' };
  }
  function hearingChartSvg(result) {
    const freqList = THRESH_BASE.concat([THRESH_ANCHOR], result.include16k ? [THRESH_EXTRA] : []);
    const W = 720, H = 292, L = 54, R = 18, T = 20, B = 42;
    const plotW = W - L - R, plotH = H - T - B;
    const fMin = 100, fMax = result.include16k ? 16000 : 12800;
    const lmin = Math.log2(fMin), lmax = Math.log2(fMax);
    let maxAbs = 6;
    for (const ear of ['L', 'R']) for (const p of result.ears[ear].points) if (p.relativeDb != null) maxAbs = Math.max(maxAbs, Math.abs(p.relativeDb));
    const yMax = Math.max(10, Math.ceil(maxAbs / 5) * 5);
    const x = (f) => L + (Math.log2(f) - lmin) / (lmax - lmin) * plotW;
    const y = (v) => T + (1 - (v + yMax) / (2 * yMax)) * plotH;
    const colors = { L: '#5de4c7', R: '#ff8fb8' };
    const names = { L: '左耳', R: '右耳' };
    let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="双耳相对听敏曲线">';
    s += '<defs><linearGradient id="hearGlow" x1="0" x2="1"><stop offset="0" stop-color="#5de4c7" stop-opacity=".25"/><stop offset="1" stop-color="#ff8fb8" stop-opacity=".2"/></linearGradient></defs>';
    const ticks = [-yMax, -yMax / 2, 0, yMax / 2, yMax];
    for (const tv of ticks) {
      const yy = y(tv); const zero = tv === 0;
      s += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="' + (zero ? 'rgba(190,210,255,.34)' : 'rgba(160,180,255,.1)') + '" stroke-width="' + (zero ? 1.4 : 1) + '"' + (zero ? '' : ' stroke-dasharray="3 6"') + '/>';
      s += '<text x="' + (L - 10) + '" y="' + (yy + 4) + '" text-anchor="end" fill="#7e8eb4" font-size="11" font-family="Cascadia Code, Consolas, monospace">' + signed(tv, Math.abs(tv % 1) > 1e-9 ? 1 : 0) + '</text>';
    }
    s += '<text x="' + (L - 10) + '" y="' + (T - 5) + '" text-anchor="end" fill="#64739a" font-size="10">dB</text>';
    for (const f of freqList) {
      const xx = x(f);
      s += '<line x1="' + xx + '" y1="' + T + '" x2="' + xx + '" y2="' + (H - B) + '" stroke="rgba(160,180,255,.075)" stroke-width="1"/>';
      let anchor = 'middle', dx = 0;
      if (result.include16k && f === 12800) { anchor = 'end'; dx = -3; }
      else if (result.include16k && f === 16000) { anchor = 'start'; dx = 3; }
      s += '<text x="' + (xx + dx).toFixed(1) + '" y="' + (H - 16) + '" text-anchor="' + anchor + '" fill="#7e8eb4" font-size="11" font-family="Cascadia Code, Consolas, monospace">' + fmtHz(f) + '</text>';
    }
    s += '<text x="' + (W - R) + '" y="' + (H - 2) + '" text-anchor="end" fill="#5d6b8e" font-size="10">Hz</text>';
    for (const ear of ['L', 'R']) {
      const pts = result.ears[ear].points.filter((p) => p.relativeDb != null);
      let path = '';
      for (const p of pts) path += (path ? ' L ' : 'M ') + x(p.freq).toFixed(1) + ' ' + y(p.relativeDb).toFixed(1);
      if (path) {
        s += '<path d="' + path + '" fill="none" stroke="' + colors[ear] + '" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity=".92"/>';
        for (const p of pts) s += '<circle cx="' + x(p.freq).toFixed(1) + '" cy="' + y(p.relativeDb).toFixed(1) + '" r="4.4" fill="#0b1328" stroke="' + colors[ear] + '" stroke-width="2.4"><title>' + names[ear] + ' ' + fmtHz(p.freq) + 'Hz: ' + signed(p.relativeDb, 1) + ' dB</title></circle>';
      }
    }
    s += '</svg>';
    return s;
  }

  function renderThresholdReport() {
    const r = state.thresholdResult;
    const box = $('#th-report-content');
    if (!r || !box) return;
    const relMeta = { L: reliabilityMeta(r.ears.L.reliability), R: reliabilityMeta(r.ears.R.reliability) };
    const freqs = THRESH_BASE.concat([THRESH_ANCHOR], r.include16k ? [THRESH_EXTRA] : []);
    let rows = '';
    for (const f of freqs) {
      const pl = r.ears.L.points.find((p) => p.freq === f), pr = r.ears.R.points.find((p) => p.freq === f);
      const cell = (p, isAnchor) => {
        if (!p || p.offsetDb == null) return '<td class="num">未测得</td><td class="num">—</td>';
        const rel = p.relativeDb == null ? '—' : (isAnchor ? '0.0（基准）' : signed(p.relativeDb, 1));
        const cls = p.relativeDb > 0 ? 'pos' : p.relativeDb < 0 ? 'neg' : '';
        return '<td class="num">' + dbOut(p.offsetDb, 1) + '</td><td class="num ' + cls + '">' + rel + '</td>';
      };
      const extra = r.include16k && f === THRESH_EXTRA ? ' <span class="tiny">仅记录</span>' : '';
      rows += '<tr><td><strong>' + fmtHz(f) + (f === 1000 ? ' Hz' : '') + extra + '</strong></td>' + cell(pl, f === 1000) + cell(pr, f === 1000) + '</tr>';
    }
    const earCard = (ear) => {
      const e = r.ears[ear]; const m = relMeta[ear];
      return '<div class="hearing-pill"><span class="kind ' + (m.cls === 'good' ? 'good' : m.cls === 'warn' ? 'amber' : 'red') + '">' + ear + '</span><div><strong>' + earName(ear) + ' · <span class="badge ' + m.cls + '">' + m.label + '</span></strong><small>1 kHz 复测差：' + (e.retestDiffDb == null ? '—' : e.retestDiffDb.toFixed(1) + ' dB') + ' · 静音诱饵：' + e.catches + ' 次，误报 ' + e.falseAlarms + ' 次' + (e.reasons && e.reasons.length ? '<br>' + e.reasons.join('；') : '') + '</small></div></div>';
    };
    const src = state.thresholdSource;
    const srcBanner = src && src.kind === 'imported'
      ? '<div class="callout small import-note"><strong>数据来源：导入的历史 JSON</strong>（' + escapeHtml(src.schema || '—') + (src.version ? ' · 原版本 ' + escapeHtml(src.version) : '') + '；原始测试时间 ' + escapeHtml(fmtDate(src.originalCreatedAt)) + '）。原始听阈数据已保留；下一步由当前引擎 v' + escapeHtml(APP_VERSION) + ' 按最新补偿算法与强度档位重新计算，不沿用旧报告里的预设。</div>'
      : '';
    box.innerHTML = srcBanner +
      '<div class="report-grid">' +
        '<article class="card chart-card">' +
          '<div class="card-head"><span class="num-tag">相对听敏</span><h2>双耳曲线</h2><span class="badge neutral">0 dB = 各自的 1 kHz</span></div>' +
          '<div class="legend"><span><i style="background:#5de4c7"></i>左耳</span><span><i style="background:#ff8fb8"></i>右耳</span></div>' +
          '<div class="chart-wrap">' + hearingChartSvg(r) + '</div>' +
          '<p class="small-note"><strong>怎么读：</strong>数值是「该频点刚好听见所需的电平 − 1 kHz 刚好听见所需的电平」。<strong>正值</strong>＝这个频点相对需要更大音量；<strong>负值</strong>＝相对更敏感。它是下一步左右耳独立补偿曲线的直接依据，<strong>不是医学听力图</strong>。</p>' +
        '</article>' +
        '<div>' +
          '<article class="card"><div class="card-head"><span class="num-tag">本次可信度</span><h2>重复性与误报检查</h2></div><div class="hearing-pill-list">' + earCard('L') + earCard('R') + '</div>' +
            '<p class="small-note">只看两件事：① 1 kHz 前后两次测得的阈值差；② 定期插入的静音诱饵中你按「听到了」的比例。差异大或误报多只说明这次测量波动较大，不代表耳朵有病变。</p>' +
          '</article>' +
          '<article class="card" style="margin-top:16px"><div class="card-head"><span class="num-tag">下一步</span><h2>听阈怎么用？</h2></div>' +
            '<ul class="checklist"><li><span class="tick">1</span><div><strong>听阈是补偿的直接输入</strong><small>左右耳分别按相对听阈生成补偿目标；v3.0 默认「标准」档（测得偏差的 60%，通用上限 ±8 dB，并带低频 / 中高频 / 空气感专项限制）。在下一步补偿报告里可切换轻 / 标准 / 强档重算，无需重测。</small></div></li>' +
            '<li><span class="tick">2</span><div><strong>极端点与低可信度会被收缩</strong><small>|相对听阈| &gt; 18 dB 的频点会按档位权重处理并提示复测：轻 / 标准档降权 ×0.5，强档权重 ×1 仅提示、不降权；可信度 warn / low 时整体再收缩。仍建议安静环境重测，不要把测量波动当成确定结论。</small></div></li>' +
            '<li><span class="tick">3</span><div><strong>下一步：生成补偿并可按需合并导出</strong><small>按 100 Hz–12.8 kHz 实测点拟合左右声道 PK 滤波器（Q=' + DSP.COMP_FILTER_Q + '）。如果已有 APO 预设，可在报告页导入作为第二来源合并导出：原链按声道精确串联并统一重算 Preamp。16 kHz 仍只记录、不参与补偿。</small></div></li></ul>' +
          '</article>' +
        '</div>' +
      '</div>' +
      '<article class="card" style="margin-top:20px"><div class="card-head"><span class="num-tag">数据表</span><h2>双耳相对听阈明细</h2></div>' +
        '<div style="overflow-x:auto"><table class="q-table"><thead><tr><th>频点</th><th>左耳 · 阈值电平</th><th>左耳 · 相对 1 kHz</th><th>右耳 · 阈值电平</th><th>右耳 · 相对 1 kHz</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<p class="small-note">「阈值电平」为相对参考音的数字衰减，单位 dB；测点步进约 ' + THRESH_RESOLUTION + ' dB。' + (r.include16k ? '16 kHz 仅作记录，不参与补偿。' : '') + ' 1 kHz 的阈值取两次测量的平均值；每个试次最多可重听 ' + THRESH_REPLAY_LIMIT + ' 次。</p>' +
      '</article>';
  }

  // ---------------------------------------------------------------------------
  // Charts / threshold report
  // ---------------------------------------------------------------------------
  function compensationChartSvg(comp) {
    const W = 700, H = 230, L = 48, R = 16, T = 16, B = 34;
    const pw = W - L - R, ph = H - T - B;
    const n = 240, freqs = [];
    for (let i = 0; i < n; i++) freqs.push(20 * Math.pow(1000, i / (n - 1)));
    const series = {}; let vmin = 0, vmax = 0;
    for (const ear of ['L', 'R']) {
      const vals = DSP.chainResponseDb((comp[ear] && comp[ear].filters) || [], 48000, freqs);
      series[ear] = vals;
      for (const v of vals) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
    }
    vmin = Math.min(-1, Math.floor(vmin - 1)); vmax = Math.max(1, Math.ceil(vmax + 1));
    const x = (f) => L + Math.log10(f / 20) / Math.log10(1000) * pw;
    const y = (v) => T + (1 - (v - vmin) / (vmax - vmin)) * ph;
    const colors = { L: '#5de4c7', R: '#ff8fb8' };
    let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="左右耳独立补偿频响曲线">';
    const ticks = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    for (const f of ticks) {
      s += '<line x1="' + x(f).toFixed(1) + '" y1="' + T + '" x2="' + x(f).toFixed(1) + '" y2="' + (H - B) + '" stroke="rgba(160,180,255,.08)" stroke-width="1"/>';
      s += '<text x="' + x(f).toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" fill="#7e8eb4" font-size="10.5" font-family="Cascadia Code, Consolas, monospace">' + fmtHz(f) + '</text>';
    }
    const yTicks = Array.from(new Set([vmin, Math.round((vmin + vmax) / 2), 0, vmax]));
    for (const tv of yTicks) {
      const yy = y(tv);
      s += '<line x1="' + L + '" y1="' + yy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + yy.toFixed(1) + '" stroke="' + (tv === 0 ? 'rgba(190,210,255,.3)' : 'rgba(160,180,255,.1)') + '" stroke-width="' + (tv === 0 ? 1.3 : 1) + '"' + (tv === 0 ? '' : ' stroke-dasharray="3 5"') + '/>';
      s += '<text x="' + (L - 8) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end" fill="#7e8eb4" font-size="10.5" font-family="Cascadia Code, Consolas, monospace">' + signed(tv, Math.abs(tv % 1) > 1e-9 ? 1 : 0) + '</text>';
    }
    for (const ear of ['L', 'R']) {
      let line = '';
      for (let i = 0; i < n; i++) line += (i ? ' L ' : 'M ') + x(freqs[i]).toFixed(1) + ' ' + y(series[ear][i]).toFixed(1);
      s += '<path d="' + line + '" fill="none" stroke="' + colors[ear] + '" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>';
      for (const pt of (comp[ear] && comp[ear].predicted) || []) {
        if (!(pt.freq >= 20 && pt.freq <= 20000)) continue;
        s += '<circle cx="' + x(pt.freq).toFixed(1) + '" cy="' + y(pt.actualDb).toFixed(1) + '" r="3.4" fill="#0b1328" stroke="' + colors[ear] + '" stroke-width="2"><title>' + (ear === 'L' ? '左耳' : '右耳') + ' ' + fmtHz(pt.freq) + ' Hz: 拟合 ' + signed(pt.actualDb, 2) + ' dB / 目标 ' + signed(pt.targetDb, 1) + ' dB</title></circle>';
      }
    }
    if (!comp.filters.length) s += '<text x="' + (W / 2) + '" y="' + (T + ph / 2 - 4) + '" text-anchor="middle" fill="#9aa7c7" font-size="13">平直 · 无需补偿滤波器</text>';
    s += '</svg>';
    return s;
  }

  function buildReportModel(generatedAt) {
    if (!state.thresholdResult) return null;
    return IO.buildThresholdReport(state.thresholdResult, { generatedAt: generatedAt || new Date().toISOString(), strength: state.compStrength, version: APP_VERSION });
  }
  function thresholdSourceHtml(m) {
    const src = state.thresholdSource || {};
    const engine = '当前引擎 v' + APP_VERSION + ' 按强度档位「' + m.compensation.strength.label + '」重算于 ' + fmtDate(m.generatedAt);
    if (src.kind === 'imported') {
      return '<div class="callout small import-note"><strong>数据来源：导入的历史 JSON</strong>（' + escapeHtml(src.schema || '—') + (src.version ? ' · 原版本 ' + escapeHtml(src.version) : '') + '；原始测试时间 ' + escapeHtml(fmtDate(src.originalCreatedAt)) + '）<br>' + engine + '；不使用旧报告里的滤波器或 Preamp。</div>';
    }
    if (src.kind === 'legacy-saved' || src.kind === 'saved') {
      return '<div class="callout small import-note"><strong>数据来源：本机保存的历史听阈</strong>（原引擎 ' + escapeHtml(src.version ? 'v' + src.version : '版本未知') + '；原记录时间 ' + escapeHtml(fmtDate(src.originalCreatedAt || m.thresholdResult.createdAt)) + '）<br>' + engine + '。</div>';
    }
    return '<div class="callout small"><strong>数据来源：本次听阈实测</strong>（原始测试时间 ' + escapeHtml(fmtDate(src.originalCreatedAt || m.thresholdResult.createdAt)) + '）<br>' + engine + '。</div>';
  }

  // ---------------------------------------------------------------------------
  // Combined export: threshold compensation + imported existing APO preset
  // ---------------------------------------------------------------------------
  function buildCombinedModel(m) {
    const comp = m && m.compensation;
    if (!m || !comp) return { ok: false, error: '还没有听阈补偿结果；请先完成听阈测试或导入历史 JSON。' };
    if (comp.status === 'insufficient') return { ok: false, error: '听阈数据不足（任一耳缺 1 kHz 或有效频点少于 3 个），无法合并导出；请重测或导入有效的听阈 JSON。' };
    const ex = state.existingPreset;
    if (!ex || !ex.parsed || !ex.parsed.ok) {
      return { ok: false, error: ex && ex.parsed && ex.parsed.error ? '导入的预设不可用：' + ex.parsed.error : '尚未导入已有 APO 预设作为第二来源。' };
    }
    if (ex.parsed.unsupported && ex.parsed.unsupported.length && !ex.acknowledged) {
      return { ok: false, error: 'unparsed_directives', unsupported: ex.parsed.unsupported };
    }
    const fs = 48000;
    const res = APO.mergeWithExistingPreset(comp.filters || [], ex.parsed, fs, { acknowledgeUnsupported: !!ex.acknowledged });
    if (!res.ok) return { ok: false, error: res.error === 'unparsed_directives' ? '导入的预设包含未解析指令；需先明确确认忽略它们才能合并。' : ('合并失败：' + (res.error || 'unknown')) };
    const status = res.filters.length ? 'ok' : 'flat';
    const notes = [];
    notes.push('Threshold compensation strength: ' + comp.strength.label + ' (' + Math.round(comp.strength.factor * 100) + '% of measured deviation).');
    notes.push('Imported preset: ' + res.presetFilterCount + ' supported ON filters (' + res.existingFilterCount + ' filter entries in the final complete chain; universal filters are applied to both ears); OFF skipped: ' + res.disabledCount + '.');
    notes.push('Imported Preamp: ' + (res.oldPreampDb == null ? 'none' : res.oldPreampDb + ' dB') + ' (recorded but NOT added); new Preamp computed once from the final complete chain.');
    if (res.unsupported.length) notes.push('Acknowledged unsupported lines not merged: ' + res.unsupported.length + '.');
    notes.push('Personal listening experiment only; not a medical device or diagnosis.');
    const preset = DSP.buildApoPreset(res.filters, fs, { timestamp: m.generatedAt, notes, perChannelNote: 'Combined export (existing preset): threshold compensation + imported APO filters cascaded per ear (Channel: L / Channel: R).' });
    return {
      ok: true, kind: 'existing', status, filters: res.filters, chains: res.chains,
      preampDb: preset.preampDb, maxGainDb: res.maxGainDb, maxAtHz: res.maxAtHz, marginDb: res.marginDb, preset,
      oldPreampDb: res.oldPreampDb, existingFilterCount: res.existingFilterCount, presetFilterCount: res.presetFilterCount,
      disabledCount: res.disabledCount, unsupported: res.unsupported, acknowledgedUnsupported: res.acknowledgedUnsupported,
      warnings: res.warnings,
    };
  }
  function combinedJson(m, cm) {
    return {
      schema: IO.COMBINED_SCHEMA, app: 'Ear-ID', version: APP_VERSION, generatedAt: m.generatedAt, baseline: m.baseline, disclaimer: IO.DISCLAIMER,
      threshold: { strength: m.compensation.strength, thresholdResult: m.thresholdResult, compensation: IO.thresholdReportToJson(m).compensation, presetText: m.preset.text },
      secondSource: {
        type: 'existing', summary: {
          presetFilterCount: cm.presetFilterCount, resolvedFilterCount: cm.existingFilterCount, disabledCount: cm.disabledCount,
          oldPreampDb: cm.oldPreampDb, oldPreampIgnored: true, unsupported: cm.unsupported, acknowledgedUnsupported: cm.acknowledgedUnsupported,
        }, filters: state.existingPreset.parsed.filters,
      },
      final: { status: cm.status, filters: cm.filters, preampDb: cm.preampDb, maxBoostDb: cm.maxGainDb, maxAtHz: cm.maxAtHz, marginDb: cm.marginDb, simulationSampleRate: 48000 },
      presetText: cm.status === 'ok' && cm.preset ? cm.preset.text : null,
    };
  }

  function combinedCardHtml(m, cm) {
    const ex = state.existingPreset;
    let existingHtml = '';
    if (ex && ex.parsed) {
      const p = ex.parsed;
      if (!p.ok) {
        existingHtml += '<div class="callout warn small"><strong>无法使用这个预设：</strong>' + escapeHtml(p.error || '解析失败') + '</div>';
      } else {
        existingHtml += '<div class="parsed-summary"><strong>已解析：</strong>' + p.stats.filterCount + ' 个支持的 ON 滤波器（通用 ' + p.stats.universalCount + ' 个 → 双耳；Channel: L ' + p.stats.leftCount + ' 个；Channel: R ' + p.stats.rightCount + ' 个）；OFF 跳过 ' + p.disabledCount + ' 个；原 Preamp ' + (p.preampDb == null ? '无' : dbOut(p.preampDb, 1)) + '（合并时不叠加，会按最终完整链重算）。</div>';
        if (p.warnings && p.warnings.length) existingHtml += '<ul class="unsupported-list">' + p.warnings.map((w) => '<li>' + escapeHtml(w) + '</li>').join('') + '</ul>';
      }
      if (p.unsupported && p.unsupported.length) {
        existingHtml += '<div class="callout warn small"><strong>有 ' + p.unsupported.length + ' 行未解析——未经确认不会静默丢弃：</strong><ul class="unsupported-list">' +
          p.unsupported.map((u) => '<li>第 ' + u.line + ' 行：<code>' + escapeHtml(u.text) + '</code> — ' + escapeHtml(u.reason) + '</li>').join('') + '</ul>' +
          (p.ok
            ? '<label class="inline-check ack-unsupported"><input type="checkbox" id="existingAckCheck"' + (ex.acknowledged ? ' checked' : '') + '><span>我已知悉：上述未解析指令不会参与合并；仅合并已解析的 PK / LSC / HSC 滤波器。</span></label>'
            : '<p class="tiny" style="margin:8px 0 0">该文件没有可合并的已解析 PK / LSC / HSC 滤波器，因此不提供确认忽略；请先修正或移除未解析内容。</p>') + '</div>';
      }
    }
    let body = '';
    if (cm && cm.ok) {
      const flat = cm.status === 'flat';
      const lCount = cm.chains.L ? cm.chains.L.filters.length : 0;
      const rCount = cm.chains.R ? cm.chains.R.filters.length : 0;
      const bCount = cm.chains.both ? cm.chains.both.filters.length : 0;
      body += '<div class="result-banner' + (flat ? ' warn' : '') + '"><span class="rb-icon">' + (flat ? '＝' : '✓') + '</span><div><strong>合并结果：' + (flat ? '平直 · 无需 APO 预设' : '可导出 APO 预设') + '</strong><p>第二来源：已导入的已有 APO 预设（按声道精确串联）。最终完整链：' + cm.filters.length + ' 行滤波器；模拟最大提升 ' + dbOut(cm.maxGainDb, 2) + ' @ ' + Math.round(cm.maxAtHz) + ' Hz；Preamp ' + dbOut(cm.preampDb, 0) + '；余量约 ' + dbOut(cm.marginDb, 2) + '（最终链统一计算一次）。</p></div></div>';
      body += '<div class="combine-detail"><h3>第二来源贡献：已有 APO 预设</h3>' +
        '<p class="small-note" style="margin-top:0">已解析的已有预设滤波器原样保留类型 / 频率 / 增益 / Q，不重拟合、不做增益相加。无 Channel 的已有预设滤波器作用于双耳（在最终完整链中对左右耳各出现一次）；<code>Channel: L</code> / <code>Channel: R</code> 只进入对应耳；再与同耳的听阈补偿链串联。已有预设的原 Preamp ' + (cm.oldPreampDb == null ? '（无）' : dbOut(cm.oldPreampDb, 1)) + ' 不叠加、不保留偏移，已按最终完整链统一重算 Preamp ' + dbOut(cm.preampDb, 0) + '。' +
        (cm.unsupported.length ? ' 已确认忽略 ' + cm.unsupported.length + ' 行未解析指令，它们不参与合并。' : '') + '</p>' +
        '<div class="stat-row" style="grid-template-columns:repeat(4,1fr)"><div class="stat"><small>已有预设支持的 ON 滤波器</small><strong>' + cm.presetFilterCount + '</strong></div><div class="stat"><small>最终链中的已有预设条目</small><strong>' + cm.existingFilterCount + '</strong></div><div class="stat"><small>' + (bCount ? '最终完整链（总 / 双耳共用）' : '最终完整链（总 / L / R）') + '</small><strong>' + (bCount ? cm.filters.length + ' / ' + bCount : cm.filters.length + ' / ' + lCount + ' / ' + rCount) + '</strong></div><div class="stat"><small>OFF 跳过</small><strong>' + cm.disabledCount + '</strong></div></div></div>';
      if (!flat) {
        body += '<div class="final-preset" style="margin-top:16px"><div class="fp-head"><strong>合并 APO 预设预览</strong><small>' + escapeHtml(fmtDate(m.generatedAt)) + '</small></div><pre id="combinedApoPreview">' + escapeHtml(cm.preset.text) + '</pre></div>' +
          '<div class="export-bar"><button class="btn primary" id="downloadCombinedApoBtn" type="button">⬇ 下载合并 APO 预设 (.txt)</button><button class="btn ghost" id="copyCombinedApoBtn" type="button">复制合并预设</button><button class="btn ghost" id="downloadCombinedJsonBtn" type="button">下载合并记录 (.json)</button></div>';
      } else {
        body += '<div class="export-bar"><button class="btn primary" id="downloadCombinedJsonBtn" type="button">⬇ 下载合并记录 (.json)</button></div>';
      }
    } else if (cm) {
      const msg = cm.error === 'unparsed_directives' ? '导入的预设包含未解析指令；请先在上方勾选确认（或移除这些指令）后再合并。' : (cm.error || '当前无法合并。');
      body += '<div class="callout warn small"><strong>尚不能合并导出：</strong>' + escapeHtml(msg) + '</div>';
    }
    return '<article class="card export-card" id="combined-export-card"><div class="card-head"><span class="num-tag">合并导出</span><h2>听阈补偿 + 已有 APO 预设（第二来源）</h2></div>' +
      '<p class="small-note" style="margin-top:0">合并 = 左右耳独立听阈补偿 + 你导入的已有 APO 预设。已有预设只在本页内存解析，不保存原文件名或路径，不改写原文件；原链按声道精确串联（不做增益相加），原 Preamp 不叠加，按最终完整链统一重算唯一 Preamp。</p>' +
      '<div class="existing-import"><label class="file-btn btn ghost sm" for="existingPresetFile">⬆ 选择已有 APO 预设（.txt / .peace）</label><input type="file" id="existingPresetFile" accept=".txt,.peace,text/plain" class="hidden"><span class="tiny">支持 Preamp、Channel: L/R、Filter n: ON/OFF PK/LSC/HSC（需含 Fc/Gain/Q）；其它指令会明确列出，未经确认不会忽略。</span>' +
      (ex ? '<button class="btn ghost sm danger-text" id="clearExistingPresetBtn" type="button">清除已导入预设</button>' : '') + '</div>' +
      existingHtml + body + '</article>';
  }

  function exportCardHtml(m) {
    const ts = fmtDate(m.generatedAt);
    const c = m.compensation;
    const st = c.strength;
    const strengthLine = '当前强度档位：' + st.label + '（' + Math.round(st.factor * 100) + '% 强度）；通用单点上限 +' + c.maxBoostDb + ' / −' + c.maxCutDb + ' dB；低频提升上限 +' + st.lowBoostCapDb + ' dB；3.2–6.4 kHz 衰减上限 −' + st.midHighCutCapDb + ' dB；12.8 kHz 提升上限 +' + st.airBoostCapDb + ' dB。';
    if (c.status === 'insufficient') {
      return '<article class="card export-card" id="insufficient-export-card"><div class="export-grid" style="grid-template-columns:1fr">' +
        '<div><div class="card-head"><span class="num-tag">听阈导出</span><h2>听阈数据不足，暂不生成 APO 预设</h2></div>' +
          '<pre class="small-note" style="white-space:pre-wrap;color:#aebfe2;font-size:12.5px;">要生成左右耳独立补偿，每只耳至少需要测得 1 kHz 基准点以及 3 个其他频点。\n\n• 当前至少一只耳的听阈数据不足（缺 1 kHz 或未测得频点过多），因此这里不提供 APO 预设下载，避免生成不可靠的补偿。\n• 可以重新测听阈（安静环境、舒适音量；听不清可用「再听一次」），或下载 JSON 报告查看已有数据。</pre>' +
          '<div class="export-bar"><button class="btn primary" id="downloadJsonBtn" type="button">⬇ 下载听阈报告 (.json)</button></div>' +
        '</div>' +
      '</div></article>';
    }
    if (!m.filters.length) {
      return '<article class="card export-card" id="flat-export-card"><div class="export-grid" style="grid-template-columns:1fr">' +
        '<div><div class="card-head"><span class="num-tag">听阈导出</span><h2>平直结果：无需 APO 预设</h2></div>' +
          '<pre class="small-note" style="white-space:pre-wrap;color:#aebfe2;font-size:12.5px;">在当前强度档位下，左右耳各测量频点的补偿目标都为 0；没有需要补偿的频点。\n\n• ' + escapeHtml(strengthLine) + '\n• 不需要下载或导入 Peace / Equalizer APO 预设，保持 EQ 关闭即可。\n• 仍可下载完整 JSON 听阈报告留档，或切换强度档位/重新测试。</pre>' +
          '<div class="export-bar"><button class="btn primary" id="downloadJsonBtn" type="button">⬇ 下载听阈报告 (.json)</button></div>' +
        '</div>' +
      '</div></article>';
    }
    return '<article class="card export-card" id="eq-export-card"><div class="export-grid">' +
      '<div><div class="card-head"><span class="num-tag">听阈导出</span><h2>听阈补偿 · 导入 Peace / Equalizer APO</h2></div>' +
        '<pre class="small-note" style="white-space:pre-wrap;color:#aebfe2;font-size:12.5px;">左右耳独立补偿：共 ' + m.filters.length + ' 个滤波器（左耳 ' + c.L.filterCount + ' 个、右耳 ' + c.R.filterCount + ' 个）。' + escapeHtml(strengthLine) + '\n\n模拟最大提升 ' + dbOut(m.rawMaxBoostDb, 2) + '，Preamp 自动设为 ' + dbOut(m.preset.preampDb, 0) + ' 防削波。\n\n该预设只包含听阈补偿；如需叠加已有 APO 预设，请用下方「合并导出」。\n\n使用方法：\n1. 打开 Peace → 导入 → Equalization → 选下载的 .txt 文件（确认导入后左右声道滤波器都存在）；\n2. 把输出设备设为要补偿的耳机对应的播放端；\n3. 确认导入后 Preamp 与 Channel: L/R 滤波器均被识别；不要额外再叠加增益，保存并开启 Peace/APO 后再试听。\n\n本工具不会自动修改系统音频配置。\n</pre>' +
        '<div class="export-bar"><button class="btn primary" id="downloadApoBtn" type="button">⬇ 下载听阈 APO 预设 (.txt)</button><button class="btn ghost" id="copyApoBtn" type="button">复制预设文本</button><button class="btn ghost" id="downloadJsonBtn" type="button">下载听阈报告 (.json)</button></div>' +
      '</div>' +
      '<div class="final-preset"><div class="fp-head"><strong>听阈 APO 预设预览</strong><small>' + escapeHtml(ts) + '</small></div><pre id="apoPreview">' + escapeHtml(m.preset.text) + '</pre></div>' +
    '</div></article>';
  }
  function buildReportJson(m) { return IO.thresholdReportToJson(m); }

  function renderReport() {
    const m = buildReportModel();
    if (!m) { showToast('还没有听阈结果，请先测试或导入历史 JSON。', 3600, true); enterThresholdIntro(); return; }
    reportModel = m;
    const r = m.thresholdResult, c = m.compensation;
    const relL = reliabilityMeta(r.ears.L.reliability), relR = reliabilityMeta(r.ears.R.reliability);
    const relMeta = { L: relL, R: relR };
    let statusTag;
    if (c.status === 'flat') statusTag = '<span class="badge neutral">平直 · 无需补偿</span>';
    else if (c.status === 'insufficient') statusTag = '<span class="badge low">听阈数据不足</span>';
    else statusTag = '<span class="badge good">左右耳独立补偿</span>';
    const countTag = c.filters.length ? '<span class="badge neutral">' + c.filters.length + ' 个滤波器</span>' : '';
    const strengthOptions = Object.keys(DSP.COMP_STRENGTH_PRESETS).map((k) => { const p = DSP.COMP_STRENGTH_PRESETS[k]; return '<option value="' + k + '"' + (k === c.strength.key ? ' selected' : '') + '>' + escapeHtml(p.label) + '（' + Math.round(p.strength * 100) + '%）</option>'; }).join('');
    const predMap = { L: {}, R: {} }, relMap = { L: {}, R: {} }, targetMap = { L: {}, R: {} };
    for (const ear of ['L', 'R']) {
      for (const p of c[ear].predicted) predMap[ear][p.freq] = p;
      for (const p of r.ears[ear].points) relMap[ear][p.freq] = p;
      for (const t of c[ear].targets) targetMap[ear][t.freq] = t;
    }
    const cell = (ear, freq, kind) => {
      if (kind === 'rel') {
        const rel = relMap[ear][freq];
        if (!rel || rel.relativeDb == null) return '<td class="num">未测得</td>';
        const cls = rel.relativeDb > 0 ? 'pos' : rel.relativeDb < 0 ? 'neg' : '';
        return '<td class="num ' + cls + '">' + (freq === 1000 ? '0.0（基准）' : signed(rel.relativeDb, 1)) + '</td>';
      }
      const p = predMap[ear][freq];
      if (!p) return '<td class="num">—</td>';
      if (kind === 'target') {
        const t = targetMap[ear][freq];
        let marks = '';
        if (t && t.extreme) marks += t.weight < 1 ? ' <span class="tiny">极端·降权 ×' + t.weight + '</span>' : ' <span class="tiny">极端·仅提示</span>';
        const baseT = c[ear].targets.find((x) => x.freq === freq);
        if (baseT && baseT.capped) marks += ' <span class="tiny">触顶</span>';
        return '<td class="num">' + signed(p.targetDb, 2) + marks + '</td>';
      }
      return '<td class="num">' + signed(p.actualDb, 2) + '</td>';
    };
    let detailRows = '';
    for (const f of DSP.COMP_BASE_FREQS) {
      detailRows += '<tr><td><strong>' + fmtHz(f) + (f === 1000 ? ' Hz' : '') + '</strong></td>' +
        cell('L', f, 'rel') + cell('L', f, 'target') + cell('L', f, 'actual') +
        cell('R', f, 'rel') + cell('R', f, 'target') + cell('R', f, 'actual') + '</tr>';
    }
    const sideCard = (ear) => {
      const sd = c[ear], nm = earName(ear);
      let line;
      if (sd.reason === 'no_anchor') line = '缺少 1 kHz 基准点，无法为该耳生成补偿。';
      else if (sd.reason === 'insufficient_points') line = '有效频点不足（至少需要 1 kHz + 3 个其他频点），无法为该耳生成补偿。';
      else if (sd.reason === 'flat') line = '当前强度与保护规则下补偿目标为 0：该耳无需补偿。';
      else {
        line = sd.filterCount + ' 个 PK 滤波器 · 实测点最大拟合误差 ' + signed(sd.maxAbsError, 2) + ' dB';
        if (sd.reliabilityScale < 1) line += ' · 可信度 ' + sd.reliability + ' 已收缩 ×' + sd.reliabilityScale;
        if (sd.extremeFreqs.length) line += (c.strength.extremeWeight < 1 ? ' · 极端点（已降权 ×' + c.strength.extremeWeight + '，建议复测）：' : ' · 极端点（仅提示复测，不降权）：') + sd.extremeFreqs.map(fmtHz).join('、') + ' Hz';
        if (sd.cappedFreqs.length) line += ' · 触及上限：' + sd.cappedFreqs.map(fmtHz).join('、') + ' Hz';
      }
      return '<div class="hearing-pill"><span class="kind ' + (ear === 'L' ? 'good' : 'amber') + '">' + ear + '</span><div><strong>' + nm + ' · ' + relMeta[ear].label + '</strong><small>' + line + '</small></div></div>';
    };
    const st = c.strength;
    const extremeExplain = st.extremeWeight < 1 ? '极端点降权 ×' + st.extremeWeight + ' 并提示复测' : '极端点仅标记并提示复测（权重 ×1，不降权）';
    const strengthExplain = '当前档位：<b>' + escapeHtml(st.label) + '</b> · 按测得偏差的 ' + Math.round(st.factor * 100) + '% 计算 · 通用单点上限 +' + st.maxBoostDb + ' / −' + st.maxCutDb + ' dB · 低频（100–200 Hz）提升上限 +' + st.lowBoostCapDb + ' dB · 3.2–6.4 kHz 衰减上限 −' + st.midHighCutCapDb + ' dB · 12.8 kHz 提升上限 +' + st.airBoostCapDb + ' dB · |偏差| &gt; ' + st.extremePointDb + ' dB 的' + extremeExplain + ' · 可信度 warn / low 时整体再收缩 ×' + st.reliabilityScale.warn + ' / ×' + st.reliabilityScale.low + '。';
    const cm = buildCombinedModel(m);
    let html = '';
    html += '<div class="card" style="margin-bottom:20px"><div class="start-bar" style="padding:0;margin:0;border:none;background:none;box-shadow:none">' +
      '<div class="start-info"><div><div class="eyebrow" style="margin-bottom:6px">GENERATED ' + escapeHtml(fmtDate(m.generatedAt)) + ' · ENGINE v' + escapeHtml(APP_VERSION) + '</div><h2 style="font-size:26px">你的个人听感档案</h2><p class="small-note" style="margin-top:6px">基线：直通原声（系统音效、空间音效与 Peace / Equalizer APO 的 EQ 已关闭）</p></div></div>' +
      '<div class="strength-control"><label for="compStrengthSelect" class="tiny">补偿强度档位（切换后立即重算，无需重测）</label><select id="compStrengthSelect">' + strengthOptions + '</select></div>' +
    '</div></div>';
    html += thresholdSourceHtml(m);
    html += '<div class="report-grid" style="margin-top:20px">' +
      '<article class="card chart-card"><div class="card-head"><span class="num-tag">A · 听阈</span><h2>双耳相对听敏</h2><span class="badge ' + relL.cls + '">左耳：' + relL.label + '</span><span class="badge ' + relR.cls + '">右耳：' + relR.label + '</span></div>' +
        '<div class="legend"><span><i style="background:#5de4c7"></i>左耳</span><span><i style="background:#ff8fb8"></i>右耳</span></div>' +
        '<div class="chart-wrap">' + hearingChartSvg(r) + '</div>' +
        '<p class="small-note">相对 1 kHz 的听阈曲线是下面 B 补偿曲线的<strong>直接输入</strong>：需要更大音量的频点按差值提升，更敏感的频点按差值衰减；再按强度档位、保护规则与可信度收缩。</p>' +
      '</article>' +
      '<article class="card"><div class="card-head"><span class="num-tag">B · 补偿</span><h2>左右耳独立补偿曲线</h2></div>' +
        '<div class="legend"><span><i style="background:#5de4c7"></i>左耳</span><span><i style="background:#ff8fb8"></i>右耳</span></div>' +
        '<div class="chart-wrap">' + compensationChartSvg(c) + '</div>' +
        '<div class="hearing-pill-list" style="margin-top:10px">' + sideCard('L') + sideCard('R') + '</div>' +
        '<p class="small-note">以 100 Hz–12.8 kHz 的实测点为目标，用 PK 滤波器（Q=' + c.filterQ + '）拟合平滑曲线。' + strengthExplain + ' 16 kHz 仅记录，不参与补偿。</p>' +
      '</article>' +
    '</div>';
    html += '<article class="card" style="margin-top:20px"><div class="card-head"><span class="num-tag">明细</span><h2>听阈 → 当前强度目标 → 拟合响应</h2></div>' +
      '<div style="overflow-x:auto"><table class="q-table"><thead><tr><th rowspan="2">频点</th><th colspan="3">左耳（dB）</th><th colspan="3">右耳（dB）</th></tr><tr><th>相对听阈</th><th>补偿目标</th><th>拟合响应</th><th>相对听阈</th><th>补偿目标</th><th>拟合响应</th></tr></thead><tbody>' + detailRows + '</tbody></table></div>' +
      '<p class="small-note"><strong>读表：</strong>「相对听阈」是原始测量；「补偿目标」是按当前强度档位缩放、专项限制、极端点规则与可信度收缩后的最终目标。标「触顶」的频点被上限截断；标「极端·降权 ×0.5」的频点同时被降低权重；强档的「极端·仅提示」只提示复测、不改变权重。「拟合响应」是导出的左右声道滤波器链在该频点的实际模拟响应（48 kHz）。切换强度档位会立即重新计算并更新本表、曲线与导出预设。</p>' +
    '</article>';
    html += exportCardHtml(m);
    html += combinedCardHtml(m, cm);
    html += '<div class="callout small" style="margin-top:16px"><strong>提醒：</strong>这份补偿绑定测试当天使用的耳机、佩戴、耳部状态与参考音量；换耳机、耳罩/耳塞或隔很久后建议重测。听阈补偿不是医疗治疗，也不能恢复听力；长时间听若有刺耳、疲劳或耳鸣，请降低音量并休息。若可信度偏低，测量波动也会进入补偿（已按规则收缩），请谨慎使用或重测。</div>';
    const box = $('#report-content');
    box.innerHTML = html;
    // Bind dynamic controls.
    const sel = $('#compStrengthSelect');
    if (sel) sel.addEventListener('change', (e) => {
      const v = e.target.value;
      if (!DSP.COMP_STRENGTH_PRESETS[v]) return;
      state.compStrength = v; reportModel = null; saveProgress(); renderReport();
      showToast('已按「' + DSP.COMP_STRENGTH_PRESETS[v].label + '」重算听阈补偿与导出预设；已有预设的合并结果同步更新。', 3000);
    });
    const apoBtn = $('#downloadApoBtn');
    if (apoBtn) apoBtn.addEventListener('click', () => downloadText('Ear-ID_Preset_' + fileStamp(m.generatedAt) + '.txt', m.preset.text, 'text/plain;charset=utf-8'));
    const copyBtn = $('#copyApoBtn');
    if (copyBtn) copyBtn.addEventListener('click', () => copyText(m.preset.text));
    const jsonBtn = $('#downloadJsonBtn');
    if (jsonBtn) jsonBtn.addEventListener('click', () => downloadText('Ear-ID_Report_' + fileStamp(m.generatedAt) + '.json', JSON.stringify(buildReportJson(m), null, 2), 'application/json;charset=utf-8'));
    const exFile = $('#existingPresetFile');
    if (exFile) exFile.addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) handleExistingPresetFile(f); });
    const clearEx = $('#clearExistingPresetBtn');
    if (clearEx) clearEx.addEventListener('click', () => {
      state.existingPreset = null;
      showToast('已清除本页导入的已有预设（未写入本地存储）。', 2800); renderReport();
    });
    const ack = $('#existingAckCheck');
    if (ack) ack.addEventListener('change', (e) => {
      if (state.existingPreset) { state.existingPreset.acknowledged = !!e.target.checked; renderReport(); }
    });
    if (cm && cm.ok) {
      const cApo = $('#downloadCombinedApoBtn');
      if (cApo) cApo.addEventListener('click', () => downloadText('Ear-ID_Combined_' + fileStamp(m.generatedAt) + '.txt', cm.preset.text, 'text/plain;charset=utf-8'));
      const cCopy = $('#copyCombinedApoBtn');
      if (cCopy) cCopy.addEventListener('click', () => copyText(cm.preset.text));
      const cJson = $('#downloadCombinedJsonBtn');
      if (cJson) cJson.addEventListener('click', () => downloadText('Ear-ID_Combined_' + fileStamp(m.generatedAt) + '.json', JSON.stringify(combinedJson(m, cm), null, 2), 'application/json;charset=utf-8'));
    }
  }

  function enterReport() {
    if (!state.thresholdResult) { showToast('还没有听阈结果，请先测试或导入历史 JSON。', 3600, true); enterThresholdIntro(); return; }
    renderReport();
    showScreen('report'); saveProgress();
  }
  function downloadText(filename, text, mime) {
    try {
      const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast('已开始下载：' + filename, 2600);
    } catch (e) { showToast('下载失败：' + e.message + '，可改用复制文本。', 4200, true); }
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); showToast('预设文本已复制到剪贴板。', 2200); return; }
      throw new Error('clipboard unavailable');
    } catch (_) {
      try {
        const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove();
        if (ok) showToast('预设文本已复制到剪贴板。', 2200); else showToast('复制失败，请手动选择预览区文本。', 3200, true);
      } catch (e) { showToast('复制失败，请手动选择预览区文本。', 3200, true); }
    }
  }

  // ---------------------------------------------------------------------------
  // Import / existing preset
  // ---------------------------------------------------------------------------
  function readFileText(file) {
    if (file && typeof file.text === 'function') return file.text();
    return new Promise((resolve, reject) => {
      try {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(fr.error || new Error('读取文件失败'));
        fr.readAsText(file);
      } catch (e) { reject(e); }
    });
  }
  function openImportPicker() {
    const inp = $('#importFileInput');
    if (!inp) { showToast('当前页面缺少导入控件。', 3000, true); return; }
    try { inp.value = ''; } catch (_) {}
    inp.click();
  }
  async function handleImportFileChange(e) {
    const file = e.target && e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await readFileText(file);
      const parsed = IO.parseImportJson(text);
      if (!parsed.ok) { showToast('导入失败：' + parsed.error, 5200, true); return; }
      state.thresholdResult = parsed.thresholdResult;
      state.thresholdSource = { kind: 'imported', schema: parsed.meta.schema, version: parsed.meta.version, originalCreatedAt: parsed.meta.originalCreatedAt, importedAt: parsed.meta.importedAt, engineVersion: APP_VERSION, warnings: parsed.warnings };
      reportModel = null; saveProgress();
      renderThresholdReport(); showScreen('thresholdReport');
      showToast('已导入听阈 JSON（原始测试时间 ' + fmtDate(parsed.meta.originalCreatedAt) + '）；已按当前引擎 v' + APP_VERSION + ' 准备重算。' + (parsed.warnings.length ? ' 注意：' + parsed.warnings.join('；') : ''), 5600);
    } catch (err) {
      console.error(err);
      showToast('无法读取该 JSON 文件：' + (err && err.message ? err.message : err), 4600, true);
    } finally {
      try { if (e.target) e.target.value = ''; } catch (_) {}
    }
  }
  async function handleExistingPresetFile(file) {
    try {
      const text = await readFileText(file);
      const parsed = APO.parseApoPreset(text);
      state.existingPreset = { parsed, importedAt: new Date().toISOString(), acknowledged: false };
      if (parsed.ok) {
        showToast('已解析已有预设：' + parsed.stats.filterCount + ' 个支持的 ON 滤波器' + (parsed.unsupported.length ? '；另有 ' + parsed.unsupported.length + ' 行未解析，需确认后才能合并。' : '。'), 4400, parsed.unsupported.length > 0);
      } else {
        showToast('导入预设失败：' + (parsed.error || '无法解析'), 4800, true);
      }
    } catch (err) {
      console.error(err);
      showToast('无法读取预设文件：' + (err && err.message ? err.message : err), 4400, true);
    }
    if (state.screen === 'report') renderReport();
  }

  // ---------------------------------------------------------------------------
  // Navigation / global audio stop
  // ---------------------------------------------------------------------------
  function panicStopAudio() {
    AudioEngine.stop();
    showToast('已停止当前声音。', 1600);
  }
  function enterSetup() {
    AudioEngine.stop();
    renderSetup();
    showScreen('setup');
  }
  function resetAllState() {
    AudioEngine.stop();
    if (runSession) { runSession.cancelled = true; if (runSession.interludeResolve) runSession.interludeResolve(false); runSession = null; }
    reportModel = null;
    state.thresholdResult = null; state.thresholdSource = null; state.existingPreset = null;
    state.compStrength = DSP.COMP_DEFAULT_STRENGTH;
    state.setup.ack = false; state.setup.hearLeft = false; state.setup.hearRight = false;
    clearSaved();
  }
  function restartAll() {
    const hasData = !!(state.thresholdResult || state.existingPreset);
    if (hasData && !window.confirm('确定要清除本机保存的听阈结果并重新开始吗？导入的已有预设也会从内存移除。')) return;
    resetAllState();
    enterSetup();
  }
  function cancelThresholdSession() {
    const s = runSession;
    if (!s) return;
    s.cancelled = true;
    if (s.pending) { const p = s.pending; s.pending = null; clearTimeout(s.trialTimer); AudioEngine.stop(); p.resolve('cancelled'); }
    if (s.interludeResolve) { const r = s.interludeResolve; s.interludeResolve = null; r(false); }
    runSession = null;
    const orb = $('#th-orb'); if (orb) orb.classList.remove('playing');
    setThresholdButtons(false);
    updateReplayButton();
  }
  function tryExitThreshold() {
    if (!runSession) { enterSetup(); return; }
    if (!window.confirm('确定退出本次听阈测试吗？本次未完成的听阈结果不会保存。')) return;
    cancelThresholdSession();
    enterSetup();
  }
  function enterThresholdIntro() {
    cancelThresholdSession();
    showScreen('threshold');
    setThresholdView('intro');
    AudioEngine.stop();
  }

  // ---------------------------------------------------------------------------
  // Keyboard shortcuts
  // ---------------------------------------------------------------------------
  function onKeyDown(e) {
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.repeat) return;
    if (e.key === 'Escape') { panicStopAudio(); return; }
    if (runSession && state.screen === 'threshold' && runSession.pending && !$('#th-run').classList.contains('hidden')) {
      if (e.code === 'Space') { e.preventDefault(); answerThreshold('heard'); return; }
      if (e.key === 'n' || e.key === 'N') { e.preventDefault(); answerThreshold('notheard'); return; }
      if (e.key === 'r' || e.key === 'R') { e.preventDefault(); replayThresholdTone(); return; }
    }
  }

  // ---------------------------------------------------------------------------
  // Initialisation & wiring
  // ---------------------------------------------------------------------------
  function init() {
    try { if (window.history && 'scrollRestoration' in window.history) window.history.scrollRestoration = 'manual'; } catch (_) {}
    renderSetup();
    const refRange = $('#refPeakRange');
    if (refRange) {
      refRange.addEventListener('input', (e) => { state.setup.refPeakDb = Number(e.target.value); renderSetup(); });
      refRange.addEventListener('change', () => { saveProgress(); });
    }
    $('#ackCheck').addEventListener('change', (e) => { state.setup.ack = e.target.checked; renderSetup(); });
    $('#hearLeft').addEventListener('change', (e) => { state.setup.hearLeft = e.target.checked; renderSetup(); });
    $('#hearRight').addEventListener('change', (e) => { state.setup.hearRight = e.target.checked; renderSetup(); });
    $('#chooseOutputBtn').addEventListener('click', chooseOutputDevice);
    $('#playLeftBtn').addEventListener('click', () => playCue('L'));
    $('#playRightBtn').addEventListener('click', () => playCue('R'));
    $('#playRefBtn').addEventListener('click', playRefTone);
    $('#startThresholdBtn').addEventListener('click', async () => {
      if (!(state.setup.ack && state.setup.hearLeft && state.setup.hearRight)) return;
      try { await AudioEngine.ensure(); } catch (e) { showToast('音频引擎无法启动：' + e.message, 3600, true); return; }
      AudioEngine.stop();
      state.thresholdResult = null; state.thresholdSource = null; reportModel = null; saveProgress();
      showScreen('threshold'); setThresholdView('intro');
    });
    $('#setupImportBtn').addEventListener('click', openImportPicker);
    $('#panicStopBtn').addEventListener('click', panicStopAudio);
    // Threshold controls
    $('#th-back-setup').addEventListener('click', tryExitThreshold);
    $('#th-intro-back').addEventListener('click', () => { AudioEngine.stop(); enterSetup(); });
    $('#th-exit-btn').addEventListener('click', tryExitThreshold);
    $('#th-start-btn').addEventListener('click', async () => {
      try { await AudioEngine.ensure(); } catch (e) { showToast('音频引擎无法启动：' + e.message, 3600, true); return; }
      AudioEngine.stop();
      runThresholdSession($('#include16k').checked).catch((e) => { console.error(e); });
    });
    $('#th-heard-btn').addEventListener('click', () => answerThreshold('heard'));
    $('#th-notheard-btn').addEventListener('click', () => answerThreshold('notheard'));
    $('#th-replay-btn').addEventListener('click', replayThresholdTone);
    $('#th-continue-btn').addEventListener('click', () => { if (runSession && runSession.interludeResolve) { const r = runSession.interludeResolve; runSession.interludeResolve = null; r(true); } });
    // Threshold report
    $('#thr-retest-btn').addEventListener('click', () => {
      if (!window.confirm('重测听阈会清除当前听阈结果（导入的已有预设不受影响），继续吗？')) return;
      state.thresholdResult = null; state.thresholdSource = null; reportModel = null; saveProgress();
      showScreen('threshold'); setThresholdView('intro');
    });
    $('#thr-continue-btn').addEventListener('click', enterReport);
    $('#thr-import-btn').addEventListener('click', openImportPicker);
    $('#reportImportBtn').addEventListener('click', openImportPicker);
    // Shared import file picker
    const importInput = $('#importFileInput');
    if (importInput) importInput.addEventListener('change', handleImportFileChange);
    // Global
    $('#restartBtn').addEventListener('click', restartAll);
    $('#brandHome').addEventListener('click', (e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('beforeunload', (e) => {
      if (runSession) { e.preventDefault(); e.returnValue = ''; }
    });

    const restored = loadProgress();
    renderSetup();
    if (restored === 'report') {
      renderReport();
      showScreen('report');
      setTimeout(() => showToast('已恢复上次的听阈结果与补偿强度档位。', 4200), 300);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // Small read-only test/inspection surface. Does not expose any network capability.
  window.EarIDApp = {
    version: APP_VERSION,
    getState: () => state,
    getReport: () => reportModel,
    getRuntime: () => ({ runSession, reportModel }),
    _debug: {
      DSP, IO, APO,
      makeThresholdSession, measureFrequency, finalizeThreshold,
      buildReportModel, buildReportJson, buildCombinedModel, combinedJson,
      compensationChartSvg, hearingChartSvg, exportCardHtml, combinedCardHtml,
      renderReport, renderThresholdReport, handleImportFileChange, handleExistingPresetFile,
      parseApoPreset: APO.parseApoPreset, enterReport, enterSetup,
    },
  };
})();
