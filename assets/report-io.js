/*
 * Ear-ID · report / module data contracts and recalculation helpers.
 * Pure logic (UMD) shared by the browser app and Node tests.
 *
 * Schemas:
 *   earid.report/2.0        legacy v1.2 threshold report (import only)
 *   earid.report/3.0        current threshold compensation report (export; import)
 *   earid.combined/1.0      combined export record: threshold compensation + imported APO preset
 */
(function (root, factory) {
  const dsp = root.EarIDDSP || (typeof require === 'function' ? require('./dsp.js') : null);
  const api = factory(dsp);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EarIDIO = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (DSP) {
  'use strict';

  const APP_VERSION = '3.0.0';
  const REPORT_SCHEMA = 'earid.report/3.0';
  const COMBINED_SCHEMA = 'earid.combined/1.0';
  const GENERIC_BASELINE = 'Direct/raw playback path (system sound effects, spatial audio and Equalizer APO/Peace EQ disabled during the test)';
  const DISCLAIMER = 'Personal listening experiment; not a medical device or hearing diagnosis.';

  function round(x, d) { const p = Math.pow(10, d == null ? 2 : d); return Math.round(Number(x) * p) / p; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function nowIso() { return new Date().toISOString(); }

  // -------------------------------------------------------------------------
  // Threshold validation & compensation recalculation
  // -------------------------------------------------------------------------
  function validateThresholdResult(tr) {
    if (!tr || typeof tr !== 'object') return { ok: false, error: '缺少 thresholdResult 对象' };
    if (!tr.ears || typeof tr.ears !== 'object') return { ok: false, error: '缺少 ears（左右耳数据）' };
    const warnings = [];
    for (const ear of ['L', 'R']) {
      const e = tr.ears[ear];
      if (!e || typeof e !== 'object' || !Array.isArray(e.points)) return { ok: false, error: '缺少 ' + ear + ' 耳的有效测点数组' };
      const bad = e.points.find(function (p) { return !p || !isNum(Number(p.freq)); });
      if (bad) return { ok: false, error: ear + ' 耳测点数据缺少有效频率' };
      const anchor = e.points.find(function (p) { return Number(p.freq) === 1000; });
      if (!anchor || !isNum(anchor.relativeDb)) warnings.push(ear + ' 耳缺少 1 kHz 基准点；补偿将标为数据不足');
      else if (e.points.filter(function (p) { return Number(p.freq) !== 1000 && isNum(p.relativeDb); }).length < 3) warnings.push(ear + ' 耳有效频点少于 3 个；补偿将标为数据不足');
      if (e.reliability && ['good', 'warn', 'low'].indexOf(e.reliability) < 0) warnings.push(ear + ' 耳 reliability 值无法识别，按 good 处理');
    }
    return { ok: true, error: null, warnings: warnings, thresholdResult: clone(tr) };
  }

  function buildCompensationForThreshold(thr, generatedAt, opts) {
    opts = opts || {};
    if (!thr || !thr.ears || !thr.ears.L || !thr.ears.R) return null;
    const strengthKey = opts.strength || DSP.COMP_DEFAULT_STRENGTH;
    const preset = DSP.getStrengthPreset(strengthKey);
    const fs = 48000;
    const sides = {};
    const allFilters = [];
    for (const ear of ['L', 'R']) {
      const e = thr.ears[ear];
      const reliability = ['good', 'warn', 'low'].indexOf(e && e.reliability) >= 0 ? e.reliability : 'good';
      const res = DSP.designCompensationFilters(e.points || [], fs, { strength: strengthKey, reliability: reliability });
      const filters = res.filters.map(function (f) { return Object.assign({}, f, { channel: ear }); });
      sides[ear] = {
        reason: res.reason, targets: res.targets || [], predicted: res.predicted || [],
        maxAbsError: res.maxAbsError || 0, cappedFreqs: res.cappedFreqs || [], extremeFreqs: res.extremeFreqs || [],
        filterCount: filters.length, filters,
        reliability: reliability, reliabilityScale: res.reliabilityScale, strength: res.strength,
        maxBoostDb: res.maxBoostDb, maxCutDb: res.maxCutDb, lowBoostCapDb: res.lowBoostCapDb,
        midHighCutCapDb: res.midHighCutCapDb, airBoostCapDb: res.airBoostCapDb,
      };
      filters.forEach(function (f) { allFilters.push(f); });
    }
    const dataOk = ['L', 'R'].every(function (e) { return sides[e].reason === null || sides[e].reason === 'flat'; });
    const status = !dataOk ? 'insufficient' : (allFilters.length ? 'ok' : 'flat');
    const maxInfo = DSP.maxGainDb(allFilters, fs);
    const preampDb = DSP.computePreampDb(allFilters, fs);
    const ts = generatedAt || nowIso();
    const notes = [];
    notes.push('Per-ear hearing compensation derived from this listener\'s relative threshold test (100 Hz - 12.8 kHz measured points).');
    notes.push('Strength: ' + preset.label + ' (' + Math.round(preset.strength * 100) + '% of measured deviation). General caps: +' + preset.maxBoostDb + ' / -' + preset.maxCutDb + ' dB.');
    notes.push('Guards: 100-200 Hz boost cap +' + preset.lowBoostCapDb + ' dB; 3.2-6.4 kHz cut cap -' + preset.midHighCutCapDb + ' dB; 12.8 kHz boost cap +' + preset.airBoostCapDb + ' dB. Extreme points (|relative threshold| > 18 dB) are flagged for retest' + (preset.extremeWeight < 1 ? ' and down-weighted x' + preset.extremeWeight + '.' : '; this explicit full-strength preset keeps weight 1.'));
    notes.push('Left ear filters: ' + sides.L.filterCount + ' | right ear filters: ' + sides.R.filterCount + ' (Channel: L / Channel: R).');
    notes.push('Personal listening experiment only; not a medical device or diagnosis. Retest after changing headphones, fit, ear tips/pads, or hearing state.');
    const presetOut = DSP.buildApoPreset(allFilters, fs, { timestamp: ts, notes: notes });
    return {
      method: 'per-ear relative threshold -> strength-scaled, guarded PK compensation',
      status: status, dataOk: dataOk, fs: fs, filterQ: DSP.COMP_FILTER_Q,
      strength: {
        key: preset.key, label: preset.label, shortLabel: preset.shortLabel, factor: preset.strength,
        maxBoostDb: preset.maxBoostDb, maxCutDb: preset.maxCutDb, lowBoostCapDb: preset.lowBoostCapDb,
        midHighCutCapDb: preset.midHighCutCapDb, airBoostCapDb: preset.airBoostCapDb,
        extremeWeight: preset.extremeWeight, extremePointDb: DSP.COMP_EXTREME_POINT_DB,
        reliabilityScale: DSP.COMP_RELIABILITY_SCALE,
      },
      strengthKey: preset.key,
      maxBoostDb: preset.maxBoostDb, maxCutDb: preset.maxCutDb,
      measuredFreqs: DSP.COMP_BASE_FREQS.slice(),
      L: sides.L, R: sides.R, filters: allFilters,
      preampDb: presetOut.preampDb, rawMaxBoostDb: round(maxInfo.maxGainDb, 1), rawMaxAtHz: Math.round(maxInfo.atHz),
      preset: presetOut,
    };
  }

  function buildThresholdReport(thr, opts) {
    opts = opts || {};
    const generatedAt = opts.generatedAt || nowIso();
    const comp = buildCompensationForThreshold(thr, generatedAt, { strength: opts.strength });
    if (!comp) return null;
    return {
      app: 'Ear-ID', version: opts.version || APP_VERSION, generatedAt: generatedAt, baseline: GENERIC_BASELINE,
      strength: comp.strength.key, thresholdResult: thr, compensation: comp,
      filters: comp.filters, preampDb: comp.preset.preampDb,
      rawMaxBoostDb: comp.rawMaxBoostDb, rawMaxAtHz: comp.rawMaxAtHz, preset: comp.preset,
    };
  }

  function thresholdReportToJson(m) {
    const c = m.compensation;
    return {
      schema: REPORT_SCHEMA, app: m.app, version: m.version, generatedAt: m.generatedAt,
      baseline: m.baseline, disclaimer: DISCLAIMER,
      engine: { name: 'Ear-ID', version: m.version, compensation: c.method, strength: c.strength.key },
      thresholdResult: m.thresholdResult,
      compensation: {
        method: c.method, status: c.status, filterQ: c.filterQ,
        strength: c.strength, maxBoostDb: c.maxBoostDb, maxCutDb: c.maxCutDb, measuredFreqs: c.measuredFreqs,
        L: {
          reason: c.L.reason, targets: c.L.targets, predicted: c.L.predicted, maxAbsErrorDb: c.L.maxAbsError,
          cappedFreqs: c.L.cappedFreqs, extremeFreqs: c.L.extremeFreqs, reliability: c.L.reliability,
          reliabilityScale: c.L.reliabilityScale, filters: c.L.filters,
        },
        R: {
          reason: c.R.reason, targets: c.R.targets, predicted: c.R.predicted, maxAbsErrorDb: c.R.maxAbsError,
          cappedFreqs: c.R.cappedFreqs, extremeFreqs: c.R.extremeFreqs, reliability: c.R.reliability,
          reliabilityScale: c.R.reliabilityScale, filters: c.R.filters,
        },
        filters: c.filters, preampDb: c.preampDb, rawMaxBoostDb: c.rawMaxBoostDb, rawMaxAtHz: c.rawMaxAtHz,
        simulationSampleRate: c.fs,
      },
      presetText: m.preset.text,
    };
  }

  // -------------------------------------------------------------------------
  // JSON file import
  // -------------------------------------------------------------------------
  function parseImportJson(text) {
    let obj;
    try { obj = JSON.parse(String(text || '')); } catch (_) { return { ok: false, error: '不是有效的 JSON 文件' }; }
    if (!obj || typeof obj !== 'object') return { ok: false, error: 'JSON 顶层必须是对象' };
    if (obj.schema === 'earid.preference/1.0') return { ok: false, error: '盲听偏好模块已移除，不再支持导入；请选择听阈报告 JSON（earid.report/2.0 或 3.0）' };
    let tr = null, schema = obj.schema || null, version = obj.version || null, originalCreatedAt = null;
    if (obj.thresholdResult && typeof obj.thresholdResult === 'object') {
      tr = obj.thresholdResult;
      originalCreatedAt = tr.createdAt || obj.generatedAt || null;
      if (schema && !/^earid\.(report\/(2\.0|3\.0)|threshold\/)/.test(schema)) {
        return Object.assign(validateThresholdResult(tr), { ok: false, error: '不支持的 JSON schema：' + schema });
      }
    } else if (obj.ears && obj.ears.L && obj.ears.R) {
      tr = obj; schema = schema || 'earid.threshold/raw';
      originalCreatedAt = tr.createdAt || null;
    } else {
      return { ok: false, error: '未找到 thresholdResult（听阈报告 JSON）' };
    }
    const v = validateThresholdResult(tr);
    if (!v.ok) return v;
    return {
      ok: true, kind: 'threshold', thresholdResult: v.thresholdResult, warnings: v.warnings,
      meta: {
        schema: schema || 'earid.report/3.0', version: version,
        originalCreatedAt: originalCreatedAt, importedAt: nowIso(),
      },
    };
  }

  return {
    APP_VERSION: APP_VERSION, REPORT_SCHEMA: REPORT_SCHEMA, COMBINED_SCHEMA: COMBINED_SCHEMA,
    GENERIC_BASELINE: GENERIC_BASELINE, DISCLAIMER: DISCLAIMER,
    validateThresholdResult: validateThresholdResult,
    buildCompensationForThreshold: buildCompensationForThreshold, buildThresholdReport: buildThresholdReport,
    thresholdReportToJson: thresholdReportToJson,
    parseImportJson: parseImportJson, clone: clone, nowIso: nowIso,
  };
});
