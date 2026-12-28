/*
 * Ear-ID DSP core
 * Pure JavaScript (no DOM / WebAudio dependency) so it runs both in the browser
 * and in Node unit tests. Filter designs follow the RBJ cookbook biquads used by
 * Equalizer APO (PK / LSC / HSC).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EarIDDSP = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FREQ_MIN = 20;
  const FREQ_MAX = 20000;

  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function dbToLin(db) { return Math.pow(10, db / 20); }
  function round(x, digits) { const p = Math.pow(10, digits == null ? 2 : digits); return Math.round(x * p) / p; }

  // ---------------------------------------------------------------------------
  // Biquad design (RBJ Audio EQ Cookbook). Returned in normalized form:
  //   H(z) = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2)
  // ---------------------------------------------------------------------------
  function designBiquad(type, fc, gainDb, q, fs) {
    const f = clamp(Number(fc), 1, fs * 0.49);
    const Q = Math.max(0.05, Number(q) || 0.7071);
    const A = Math.pow(10, (Number(gainDb) || 0) / 40);
    const w0 = 2 * Math.PI * f / fs;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    const alpha = sinw / (2 * Q);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'PK') {
      b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
    } else if (type === 'LSC') {
      const t = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cosw + t);
      b1 = 2 * A * ((A - 1) - (A + 1) * cosw);
      b2 = A * ((A + 1) - (A - 1) * cosw - t);
      a0 = (A + 1) + (A - 1) * cosw + t;
      a1 = -2 * ((A - 1) + (A + 1) * cosw);
      a2 = (A + 1) + (A - 1) * cosw - t;
    } else if (type === 'HSC') {
      const t = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cosw + t);
      b1 = -2 * A * ((A - 1) + (A + 1) * cosw);
      b2 = A * ((A + 1) + (A - 1) * cosw - t);
      a0 = (A + 1) - (A - 1) * cosw + t;
      a1 = 2 * ((A - 1) - (A + 1) * cosw);
      a2 = (A + 1) - (A - 1) * cosw - t;
    } else {
      throw new Error('Unsupported filter type: ' + type);
    }
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  function responseDb(coeffs, f, fs) {
    const w = 2 * Math.PI * f / fs;
    const c1 = Math.cos(w), s1 = Math.sin(w);
    const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = coeffs.b0 + coeffs.b1 * c1 + coeffs.b2 * c2;
    const ni = -(coeffs.b1 * s1 + coeffs.b2 * s2);
    const dr = 1 + coeffs.a1 * c1 + coeffs.a2 * c2;
    const di = -(coeffs.a1 * s1 + coeffs.a2 * s2);
    const mag2 = (nr * nr + ni * ni) / Math.max(1e-30, dr * dr + di * di);
    return 10 * Math.log10(Math.max(mag2, 1e-30));
  }

  function chainResponseDb(filters, fs, freqs) {
    const cs = (filters || []).map(function (f) { return designBiquad(f.type, f.fc, f.gain, f.q, fs); });
    return Array.from(freqs, function (f) {
      let db = 0;
      for (let i = 0; i < cs.length; i++) db += responseDb(cs[i], f, fs);
      return db;
    });
  }

  /** Split filters into per-channel chains. Filters without `channel` apply to every output. */
  function channelChains(filters) {
    filters = filters || [];
    const hasChannel = filters.some(function (f) { return f && (f.channel === 'L' || f.channel === 'R'); });
    if (!hasChannel) return [{ channel: 'both', filters: filters }];
    const out = [];
    ['L', 'R'].forEach(function (ch) {
      const list = filters.filter(function (f) { return !f.channel || f.channel === ch; });
      out.push({ channel: ch, filters: list });
    });
    return out;
  }

  /** Maximum magnitude of the filter chain (dB) over the audible range. For channel-specific filters, channels are evaluated independently (max of either ear). */
  function maxGainDb(filters, fs, opts) {
    opts = opts || {};
    const fMin = opts.fMin || FREQ_MIN;
    const fMax = opts.fMax || Math.min(FREQ_MAX, fs * 0.49);
    const n = opts.points || 2400;
    const list = [];
    for (let i = 0; i < n; i++) {
      list.push(fMin * Math.pow(fMax / fMin, i / (n - 1)));
    }
    if (filters && filters.length) {
      filters.forEach(function (f) {
        list.push(clamp(f.fc, fMin, fMax));
        list.push(clamp(f.fc * 0.85, fMin, fMax));
        list.push(clamp(f.fc * 1.18, fMin, fMax));
      });
    }
    const chains = channelChains(filters).map(function (g) { return g.filters; }).filter(function (g) { return g.length; });
    let mg = -Infinity, mf = 0;
    if (!chains.length) return { maxGainDb: 0, atHz: 0 };
    for (let i = 0; i < list.length; i++) {
      for (let c = 0; c < chains.length; c++) {
        const db = chainResponseDb(chains[c], fs, [list[i]])[0];
        if (db > mg) { mg = db; mf = list[i]; }
      }
    }
    return { maxGainDb: mg === -Infinity ? 0 : mg, atHz: mf };
  }

  // ---------------------------------------------------------------------------
  // Hearing-threshold compensation (per-ear, 100 Hz – 12.8 kHz measured points)
  // Public-principle HearID-like mapping: threshold deviation relative to 1 kHz
  // is compensated by a smooth bank of PK filters; gains are capped for safety.
  // ---------------------------------------------------------------------------
  // v2.0 conservative strength presets. "strong" reproduces v1.2's full-strength
  // mapping for good-reliability data; "standard" is the default for new reports.
  const COMP_STRENGTH_PRESETS = {
    gentle: {
      key: 'gentle', label: '轻 · 保守', shortLabel: '轻', strength: 0.5,
      maxBoostDb: 6, maxCutDb: 6, lowBoostCapDb: 4, midHighCutCapDb: 3, airBoostCapDb: 3, extremeWeight: 0.5,
    },
    standard: {
      key: 'standard', label: '标准 · 默认', shortLabel: '标准', strength: 0.6,
      maxBoostDb: 8, maxCutDb: 8, lowBoostCapDb: 6, midHighCutCapDb: 4, airBoostCapDb: 5, extremeWeight: 0.5,
    },
    strong: {
      key: 'strong', label: '强 · 原始满强度', shortLabel: '强', strength: 1,
      maxBoostDb: 12, maxCutDb: 12, lowBoostCapDb: 12, midHighCutCapDb: 12, airBoostCapDb: 12, extremeWeight: 1,
    },
  };
  const COMP_DEFAULT_STRENGTH = 'standard';
  const COMP_EXTREME_POINT_DB = 18;
  const COMP_RELIABILITY_SCALE = { good: 1, warn: 0.8, low: 0.5 };

  function getStrengthPreset(key) {
    return COMP_STRENGTH_PRESETS[key] || COMP_STRENGTH_PRESETS[COMP_DEFAULT_STRENGTH];
  }

  // Legacy constants retained for callers/tests that inspect the old full-strength APIs.
  const COMP_MAX_BOOST_DB = 12;
  const COMP_MAX_CUT_DB = 12;
  const COMP_FILTER_Q = 1.4;
  const COMP_BASE_FREQS = [100, 200, 400, 800, 1000, 1600, 3200, 6400, 12800];

  function solveLinear(A, b) {
    const n = b.length;
    const M = A.map(function (row, i) { return row.slice().concat([b[i]]); });
    for (let col = 0; col < n; col++) {
      let piv = col;
      for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) return new Array(n).fill(0);
      if (piv !== col) { const t = M[piv]; M[piv] = M[col]; M[col] = t; }
      const div = M[col][col];
      for (let c = col; c <= n; c++) M[col][c] /= div;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = M[r][col];
        if (!f) continue;
        for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
      }
    }
    return M.map(function (row) { return row[n]; });
  }

  function interpLogTarget(freq, points) {
    // points sorted by freq, each {freq, targetDb}
    if (freq <= points[0].freq) return points[0].targetDb;
    const last = points[points.length - 1];
    if (freq >= last.freq) return last.targetDb;
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i], b = points[i + 1];
      if (freq >= a.freq && freq <= b.freq) {
        const t = (Math.log(freq) - Math.log(a.freq)) / (Math.log(b.freq) - Math.log(a.freq));
        return a.targetDb + (b.targetDb - a.targetDb) * t;
      }
    }
    return last.targetDb;
  }

  /**
   * Design per-ear compensation filters from measured relative thresholds.
   * v2.0: applies a conservative strength preset, reliability shrinkage and a
   * special low-frequency / 3.2–6.4 kHz cut / 12.8 kHz air guard.
   * @param {Array<{freq:number, relativeDb:number|null}>} points — measured hearing-threshold points (relative to this ear's 1 kHz).
   * @param {number} fs — sample rate used for the response fit (export simulation uses 48000).
   * @param {{strength?:string, reliability?:'good'|'warn'|'low'}} [opts]
   * @returns {{reason:string|null, targets:Array, filters:Array, predicted:Array, maxAbsError:number, cappedFreqs:number[], extremeFreqs:number[]}}
   */
  function designCompensationFilters(points, fs, opts) {
    fs = fs || 48000;
    opts = opts || {};
    const preset = getStrengthPreset(opts.strength);
    const reliability = opts.reliability && COMP_RELIABILITY_SCALE[opts.reliability] != null ? opts.reliability : 'good';
    const relScale = COMP_RELIABILITY_SCALE[reliability];
    const meta = {
      strength: preset.key, strengthLabel: preset.label, strengthFactor: preset.strength,
      maxBoostDb: preset.maxBoostDb, maxCutDb: preset.maxCutDb, lowBoostCapDb: preset.lowBoostCapDb,
      midHighCutCapDb: preset.midHighCutCapDb, airBoostCapDb: preset.airBoostCapDb, extremeWeight: preset.extremeWeight,
      reliability: reliability, reliabilityScale: relScale, extremePointDb: COMP_EXTREME_POINT_DB,
      filterQ: COMP_FILTER_Q,
    };
    const empty = function (reason) {
      return Object.assign({ reason: reason, targets: [], filters: [], predicted: [], maxAbsError: 0, cappedFreqs: [], extremeFreqs: [] }, meta);
    };
    const pts = (points || []).filter(function (p) { return p && COMP_BASE_FREQS.indexOf(Number(p.freq)) >= 0; });
    const anchor = pts.find(function (p) { return Number(p.freq) === 1000; });
    if (!anchor || typeof anchor.relativeDb !== 'number' || !isFinite(anchor.relativeDb)) return empty('no_anchor');
    const measured = pts.filter(function (p) { return Number(p.freq) !== 1000 && typeof p.relativeDb === 'number' && isFinite(p.relativeDb); })
      .map(function (p) { return { freq: Number(p.freq), relativeDb: round(Number(p.relativeDb), 1) }; })
      .sort(function (a, b) { return a.freq - b.freq; });
    if (measured.length < 3) return empty('insufficient_points');
    const targets = [];
    const cappedFreqs = [];
    const extremeFreqs = [];
    measured.forEach(function (p) {
      const extreme = Math.abs(p.relativeDb) > COMP_EXTREME_POINT_DB + 1e-9;
      if (extreme) extremeFreqs.push(p.freq);
      const weight = extreme ? preset.extremeWeight : 1;
      const scaled = p.relativeDb * preset.strength * relScale * weight;
      let boostCap = preset.maxBoostDb;
      if (p.freq <= 200) boostCap = Math.min(boostCap, preset.lowBoostCapDb);
      if (p.freq === 12800) boostCap = Math.min(boostCap, preset.airBoostCapDb);
      let cutCap = preset.maxCutDb;
      if (p.freq === 3200 || p.freq === 6400) cutCap = Math.min(cutCap, preset.midHighCutCapDb);
      const capped = scaled > boostCap + 1e-9 || scaled < -cutCap - 1e-9;
      if (capped) cappedFreqs.push(p.freq);
      const target = round(clamp(scaled, -cutCap, boostCap), 1);
      targets.push({
        freq: p.freq, relativeDb: p.relativeDb, targetDb: target,
        scaledDb: round(scaled, 2), rawTargetDb: round(scaled, 2),
        boostCapDb: boostCap, cutCapDb: cutCap, capped: capped, extreme: extreme,
        weight: weight, reliabilityScale: relScale,
      });
    });
    const targetAll = targets.map(function (t) { return { freq: t.freq, targetDb: t.targetDb }; });
    targetAll.push({ freq: 1000, targetDb: 0 });
    targetAll.sort(function (a, b) { return a.freq - b.freq; });
    const anyNonZero = targets.some(function (t) { return Math.abs(t.targetDb) >= 0.05; });
    if (!anyNonZero) {
      const predicted = targets.concat([{ freq: 1000 }]).map(function (t) { return { freq: t.freq, targetDb: t.freq === 1000 ? 0 : t.targetDb, actualDb: 0 }; });
      return Object.assign({ reason: 'flat', targets: targets, filters: [], predicted: predicted, maxAbsError: 0, cappedFreqs: cappedFreqs, extremeFreqs: extremeFreqs }, meta);
    }
    const centers = targets.map(function (t) { return t.freq; });
    // Include 1 kHz as a fit filter so the anchor can stay at 0 dB even when neighbouring bands overlap.
    if (centers.indexOf(1000) < 0) { centers.push(1000); centers.sort(function (a, b) { return a - b; }); }
    const centerTargets = centers.map(function (fc) {
      if (fc === 1000) return { freq: 1000, targetDb: 0 };
      return targets.find(function (t) { return t.freq === fc; });
    });
    const fMin = Math.max(20, centers[0] * 0.5);
    const fMax = Math.min(Math.min(20000, fs * 0.45), centers[centers.length - 1] * 1.35);
    const grid = [];
    for (let i = 0; i < 96; i++) grid.push(fMin * Math.pow(fMax / fMin, i / 95));
    const focus = targetAll.map(function (t) { return t.freq; });
    const allGrid = Array.from(new Set(grid.concat(focus, centers)));
    // Basis response in dB for 1 dB of gain at each PK centre (linear approximation for the fit).
    const basis = centers.map(function (fc) {
      const coeffs = designBiquad('PK', fc, 1, COMP_FILTER_Q, fs);
      return allGrid.map(function (f) { return responseDb(coeffs, f, fs); });
    });
    const n = centers.length;
    const AtA = Array.from({ length: n }, function () { return new Array(n).fill(0); });
    const Atb = new Array(n).fill(0);
    const lambda = 0.02;
    for (let i = 0; i < allGrid.length; i++) {
      const f = allGrid[i];
      const isFocus = focus.some(function (ff) { return Math.abs(ff - f) / f < 1e-6; });
      const w = isFocus ? 6.0 : 1.0;
      const y = interpLogTarget(f, targetAll);
      for (let a = 0; a < n; a++) {
        Atb[a] += w * basis[a][i] * y;
        for (let b = 0; b < n; b++) AtA[a][b] += w * basis[a][i] * basis[b][i];
      }
    }
    for (let a = 0; a < n; a++) AtA[a][a] += lambda;
    const gainLimitCut = preset.maxCutDb + 3;
    const gainLimitBoost = preset.maxBoostDb + 3;
    let gains = solveLinear(AtA, Atb).map(function (g) { return clamp(g, -gainLimitCut, gainLimitBoost); });
    // Refine with the exact nonlinear response at the current gains.
    const exact = function (g) {
      return centers.map(function (fc, k) { return { type: 'PK', fc: fc, gain: g[k], q: COMP_FILTER_Q }; });
    };
    for (let iter = 0; iter < 3; iter++) {
      const fl = exact(gains);
      for (let k = 0; k < n; k++) {
        const actual = chainResponseDb(fl, fs, [centers[k]])[0];
        const residual = centerTargets[k].targetDb - actual;
        gains[k] = clamp(gains[k] + residual * 0.6, -gainLimitCut, gainLimitBoost);
        fl[k].gain = gains[k];
      }
    }
    gains = gains.map(function (g) { return round(g, 2); });
    const filters = [];
    centers.forEach(function (fc, k) {
      if (Math.abs(gains[k]) >= 0.05) filters.push({ type: 'PK', fc: fc, gain: gains[k], q: COMP_FILTER_Q, key: 'hearing-comp' });
    });
    const predicted = targetAll.map(function (t) {
      return { freq: t.freq, targetDb: t.freq === 1000 ? 0 : t.targetDb, actualDb: round(chainResponseDb(filters, fs, [t.freq])[0], 2) };
    });
    let maxAbsError = 0;
    predicted.forEach(function (p) { maxAbsError = Math.max(maxAbsError, Math.abs(p.actualDb - p.targetDb)); });
    return Object.assign({ reason: null, targets: targets, filters: filters, predicted: predicted, maxAbsError: round(maxAbsError, 2), cappedFreqs: cappedFreqs, extremeFreqs: extremeFreqs }, meta);
  }

  // ---------------------------------------------------------------------------
  // Export helpers
  // ---------------------------------------------------------------------------
  function computePreampDb(filters, fs) {
    if (!filters || !filters.length) return 0;
    const mg = maxGainDb(filters, fs).maxGainDb;
    if (!(mg > 0)) return 0;
    // round up to whole dB and keep ~0.75 dB+ margin below the ceiling
    return -Math.ceil(mg + 0.75);
  }

  function fmtNum(x) {
    const r = Math.round(Number(x) * 1000) / 1000;
    return String(r).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  }

  function filterToApo(f, index) {
    const type = f.type === 'LSC' ? 'LSC' : f.type === 'HSC' ? 'HSC' : 'PK';
    return 'Filter ' + (index + 1) + ': ON ' + type +
      ' Fc ' + fmtNum(f.fc) + ' Hz Gain ' + fmtNum(round(f.gain, 2)) + ' dB Q ' + fmtNum(f.q);
  }

  /**
   * Build an Equalizer APO preset text (also importable into Peace via Import → Equalization).
   * opts: { title, timestamp, notes[] }
   */
  function buildApoPreset(filters, fs, opts) {
    opts = opts || {};
    fs = fs || 48000;
    filters = filters || [];
    const headroom = maxGainDb(filters, fs);
    const preamp = computePreampDb(filters, fs);
    const chains = channelChains(filters);
    const perChannel = chains.length > 1 || chains.some(function (c) { return c.channel === 'L' || c.channel === 'R'; });
    const lines = [];
    lines.push('# Ear-ID personal listening profile');
    lines.push('# Generated: ' + (opts.timestamp || new Date().toISOString()));
    lines.push('# Baseline: Direct/raw playback path (system sound effects, spatial audio and Equalizer APO/Peace EQ disabled during the test).');
    lines.push('# Apply to the headphone PLAYBACK device only. Do not apply to a microphone.');
    if (perChannel) {
      lines.push('# ' + (opts.perChannelNote || 'Per-ear hearing compensation: Channel: L / Channel: R each have their own filter chain.'));
    }
    if (opts.notes) (opts.notes || []).forEach(function (n) { lines.push('# ' + String(n).replace(/[\r\n]+/g, ' ')); });
    lines.push('#');
    lines.push('# Filters: ' + filters.length + ' | simulated max boost at ' + fs + ' Hz: ' + headroom.maxGainDb.toFixed(2) + ' dB @ ' + Math.round(headroom.atHz) + ' Hz');
    lines.push('# Preamp is set for headroom (about ' + Math.max(0.75, Math.abs(preamp) - headroom.maxGainDb).toFixed(2) + ' dB margin).');
    lines.push('');
    lines.push('Preamp: ' + fmtNum(preamp) + ' dB');
    lines.push('');
    if (!filters.length) {
      lines.push('# Flat result: no hearing compensation is needed, so no EQ filters are exported and there is nothing to import into Peace/APO.');
    } else if (perChannel) {
      let idx = 0;
      chains.forEach(function (chain) {
        const list = chain.filters;
        if (!list.length) return;
        lines.push('Channel: ' + chain.channel);
        list.forEach(function (f) { lines.push(filterToApo(f, idx++)); });
        lines.push('');
      });
    } else {
      filters.forEach(function (f, i) { lines.push(filterToApo(f, i)); });
    }
    lines.push('');
    return { text: lines.join('\n'), preampDb: preamp, maxGainDb: headroom.maxGainDb, atHz: headroom.atHz };
  }

  return {
    FREQ_MIN: FREQ_MIN, FREQ_MAX: FREQ_MAX,
    clamp: clamp, dbToLin: dbToLin, round: round,
    COMP_FILTER_Q: COMP_FILTER_Q, COMP_BASE_FREQS: COMP_BASE_FREQS,
    COMP_STRENGTH_PRESETS: COMP_STRENGTH_PRESETS, COMP_DEFAULT_STRENGTH: COMP_DEFAULT_STRENGTH,
    COMP_EXTREME_POINT_DB: COMP_EXTREME_POINT_DB, COMP_RELIABILITY_SCALE: COMP_RELIABILITY_SCALE,
    getStrengthPreset: getStrengthPreset,
    designCompensationFilters: designCompensationFilters,
    designBiquad: designBiquad, responseDb: responseDb, chainResponseDb: chainResponseDb,
    channelChains: channelChains, maxGainDb: maxGainDb,
    computePreampDb: computePreampDb, buildApoPreset: buildApoPreset, fmtNum: fmtNum,
  };
});
