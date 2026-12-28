/*
 * Ear-ID · Equalizer APO preset parser and exact-chain merger.
 * Pure logic (no DOM / Node APIs) so it runs both in the browser and in Node tests.
 *
 * Supported input: comments (#), Preamp, Channel: L / R / L R / all, and
 * Filter n: ON|OFF PK|LSC|HSC Fc ... Hz Gain ... dB Q ...
 * Anything else is reported in `unsupported` and never silently dropped.
 */
(function (root, factory) {
  const dsp = root.EarIDDSP || (typeof require === 'function' ? require('./dsp.js') : null);
  const api = factory(dsp);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EarIDAPO = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (DSP) {
  'use strict';

  const SUPPORTED_TYPES = { PK: true, LSC: true, HSC: true };

  function parseNum(raw) {
    if (typeof raw !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())) return NaN;
    return Number(raw);
  }

  /**
   * Parse an APO / Peace preset text.
   * @returns {{ok:boolean,error:string|null,preampDb:number|null,preampCount:number,
   *   filters:Array,disabledCount:number,unsupported:Array,complete:boolean,warnings:Array,stats:Object}}
   */
  function parseApoPreset(text) {
    const unsupported = [];
    const warnings = [];
    const filters = [];
    const rawLines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/);
    let preampDb = null;
    let preampCount = 0;
    let disabledCount = 0;
    let currentChannel = null; // null = all channels
    let recognized = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const lineNo = i + 1;
      let line = rawLines[i];
      const hash = line.indexOf('#');
      if (hash >= 0) line = line.slice(0, hash);
      line = line.trim();
      if (!line) continue;
      let m = /^Preamp\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*(?:dB)?\s*$/i.exec(line);
      if (m) {
        const v = Number(m[1]);
        if (!isFinite(v)) { unsupported.push({ line: lineNo, text: line, reason: 'Preamp 数值无效' }); continue; }
        preampDb = v; preampCount++; recognized++;
        continue;
      }
      m = /^Channel\s*:\s*(.+)$/i.exec(line);
      if (m) {
        const parts = m[1].trim().toUpperCase().split(/[\s,]+/).filter(Boolean);
        if (parts.length === 1 && (parts[0] === 'ALL' || parts[0] === 'BOTH')) { currentChannel = null; recognized++; continue; }
        if (parts.length >= 1 && parts.every(function (p) { return p === 'L' || p === 'R'; })) {
          const hasL = parts.indexOf('L') >= 0, hasR = parts.indexOf('R') >= 0;
          currentChannel = (hasL && hasR) ? null : (hasL ? 'L' : 'R');
          recognized++; continue;
        }
        unsupported.push({ line: lineNo, text: line, reason: '不支持的 Channel 写法（仅支持 L / R / L R / all）' });
        continue;
      }
      m = /^Filter\s+(\d+)\s*:\s*(ON|OFF)\b(.*)$/i.exec(line);
      if (m) {
        const state = m[2].toUpperCase();
        const rest = m[3].trim();
        if (state === 'OFF') { disabledCount++; recognized++; continue; }
        const tm = /^([A-Za-z][A-Za-z0-9]*)\b(.*)$/.exec(rest);
        if (!tm) { unsupported.push({ line: lineNo, text: line, reason: 'Filter 行缺少滤波器类型' }); continue; }
        const type = tm[1].toUpperCase();
        if (!SUPPORTED_TYPES[type]) { unsupported.push({ line: lineNo, text: line, reason: '不支持的滤波器类型 ' + tm[1] + '（仅支持 PK / LSC / HSC）' }); continue; }
        // Parse "Fc ... Hz Gain ... dB Q ..." tokens in any order, rejecting unknown leftovers.
        const tokens = tm[2].trim().split(/\s+/).filter(Boolean);
        const vals = {};
        let ok = true, reason = '';
        for (let t = 0; t < tokens.length; t++) {
          const key = tokens[t].toUpperCase();
          if (key !== 'FC' && key !== 'GAIN' && key !== 'Q') {
            ok = false; reason = 'Filter 行包含未识别的参数 ' + tokens[t]; break;
          }
          const num = parseNum(tokens[t + 1]);
          if (!isFinite(num)) { ok = false; reason = key + ' 数值无效'; break; }
          vals[key] = num; t++;
          const unit = tokens[t + 1] ? tokens[t + 1].toUpperCase() : '';
          if (key === 'FC' && unit === 'HZ') t++;
          else if (key === 'GAIN' && unit === 'DB') t++;
        }
        if (ok && (vals.FC == null || vals.GAIN == null || vals.Q == null)) { ok = false; reason = '仅支持同时包含 Fc / Gain / Q 的 PK、LSC、HSC'; }
        if (ok && !(vals.FC >= 1 && vals.FC <= 22000)) { ok = false; reason = 'Fc 超出 1–22000 Hz 支持范围'; }
        if (ok && !(vals.GAIN >= -60 && vals.GAIN <= 60)) { ok = false; reason = 'Gain 超出 −60…+60 dB 支持范围'; }
        if (ok && !(vals.Q >= 0.05 && vals.Q <= 50)) { ok = false; reason = 'Q 超出 0.05–50 支持范围'; }
        if (!ok) { unsupported.push({ line: lineNo, text: line, reason: reason }); continue; }
        filters.push({
          type: type, fc: vals.FC, gain: vals.GAIN, q: vals.Q,
          channel: currentChannel, source: 'existing', sourceFilter: Number(m[1]), sourceLine: lineNo,
        });
        recognized++;
        continue;
      }
      unsupported.push({ line: lineNo, text: line, reason: '不支持的指令（未解析，不会静默丢弃）' });
    }
    const universal = filters.filter(function (f) { return !f.channel; }).length;
    const left = filters.filter(function (f) { return f.channel === 'L'; }).length;
    const right = filters.filter(function (f) { return f.channel === 'R'; }).length;
    const stats = { filterCount: filters.length, universalCount: universal, leftCount: left, rightCount: right, lineCount: rawLines.length };
    let ok = true, error = null;
    if (!recognized) {
      ok = false;
      error = unsupported.length ? '没有可识别的 Preamp / Filter / Channel 指令；文件包含不支持的写法' : '文件中没有可识别的 APO 指令';
    } else if (!filters.length && disabledCount === 0 && unsupported.length) {
      // Only an unsupported block plus maybe a Preamp: still not an applicable chain.
      ok = false;
      error = '没有可解析的 PK / LSC / HSC 滤波器；请先处理未解析指令';
    }
    if (preampCount > 1) warnings.push('文件包含 ' + preampCount + ' 条 Preamp；合并时统一按最终链重算，旧 Preamp 均不参与叠加。');
    if (disabledCount) warnings.push('文件中有 ' + disabledCount + ' 个 OFF 滤波器；它们不参与合并。');
    if (unsupported.length) warnings.push('有 ' + unsupported.length + ' 行未能解析；未经确认不会忽略它们进行合并。');
    return {
      ok: ok, error: error, preampDb: preampDb, preampCount: preampCount,
      filters: filters, disabledCount: disabledCount, unsupported: unsupported,
      complete: unsupported.length === 0, warnings: warnings, stats: stats,
    };
  }

  /** All filters that affect one ear: universal filters plus that ear's Channel-specific ones. */
  function filtersForEar(filters, ear) {
    return (filters || []).filter(function (f) { return f && (!f.channel || f.channel === ear); });
  }

  /**
   * Exact cascade merge of threshold compensation with an imported existing preset.
   * The existing filter chain is preserved verbatim (types, Fc, Gain, Q) and applied
   * by channel: universal filters apply to both ears, Channel: L/R only to that ear.
   * The old preset Preamp is recorded but NOT added; one new Preamp is computed
   * from the final complete chain.
   */
  function mergeWithExistingPreset(thresholdFilters, parsed, fs, opts) {
    fs = fs || 48000;
    opts = opts || {};
    if (!parsed || !parsed.ok) return { ok: false, error: parsed && parsed.error ? parsed.error : 'invalid_preset' };
    if (parsed.unsupported && parsed.unsupported.length && !opts.acknowledgeUnsupported) {
      return { ok: false, error: 'unparsed_directives', unsupported: parsed.unsupported };
    }
    const thr = thresholdFilters || [];
    const existing = parsed.filters || [];
    const thrPerEar = thr.some(function (f) { return f && (f.channel === 'L' || f.channel === 'R'); });
    const exPerChannel = existing.some(function (f) { return f && (f.channel === 'L' || f.channel === 'R'); });
    let finalFilters = [];
    const chains = {};
    if (!thrPerEar && !exPerChannel) {
      // Everything is universal: one shared chain, no need to duplicate.
      thr.forEach(function (f) { finalFilters.push(Object.assign({}, f, { source: f.source || 'threshold' })); });
      existing.forEach(function (f) { finalFilters.push(Object.assign({}, f, { source: 'existing' })); });
      chains.both = { filters: finalFilters.slice(), preampDb: null };
    } else {
      ['L', 'R'].forEach(function (ear) {
        const list = [];
        filtersForEar(thr, ear).forEach(function (f) { list.push(Object.assign({}, f, { channel: ear, source: f.source || 'threshold' })); });
        filtersForEar(existing, ear).forEach(function (f) { list.push(Object.assign({}, f, { channel: ear, source: 'existing' })); });
        chains[ear] = { filters: list };
        list.forEach(function (f) { finalFilters.push(f); });
      });
    }
    const maxInfo = DSP.maxGainDb(finalFilters, fs);
    const preampDb = DSP.computePreampDb(finalFilters, fs);
    const marginDb = finalFilters.length ? round2(maxInfo.maxGainDb + preampDb) : 0;
    let existingFilterCount = 0;
    if (chains.both) existingFilterCount = existing.length;
    else existingFilterCount = chains.L.filters.filter(function (f) { return f.source === 'existing'; }).length + chains.R.filters.filter(function (f) { return f.source === 'existing'; }).length;
    return {
      ok: true, filters: finalFilters, chains: chains,
      preampDb: preampDb, maxGainDb: round2(maxInfo.maxGainDb), maxAtHz: Math.round(maxInfo.atHz), marginDb: marginDb,
      oldPreampDb: parsed.preampDb == null ? null : parsed.preampDb, ignoredOldPreamp: parsed.preampDb != null,
      presetFilterCount: parsed.filters.length, existingFilterCount: existingFilterCount,
      disabledCount: parsed.disabledCount || 0,
      unsupported: parsed.unsupported || [], acknowledgedUnsupported: !!(parsed.unsupported && parsed.unsupported.length && opts.acknowledgeUnsupported),
      complete: !(parsed.unsupported && parsed.unsupported.length),
      warnings: (parsed.warnings || []).slice(),
    };
  }

  function round2(x) { return Math.round(Number(x) * 100) / 100; }

  /** Response of one ear's chain (universal + that ear's channel-specific filters). */
  function earResponseDb(filters, ear, fs, freqs) {
    return DSP.chainResponseDb(filtersForEar(filters, ear), fs, freqs);
  }

  return {
    parseApoPreset: parseApoPreset, filtersForEar: filtersForEar,
    mergeWithExistingPreset: mergeWithExistingPreset, earResponseDb: earResponseDb,
  };
});
