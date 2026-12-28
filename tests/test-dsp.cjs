'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const dsp = require(path.join(__dirname, '..', 'assets', 'dsp.js'));

let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log('ok  ', name); } catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; } }

const REF_POINTS = [
  { freq: 100, relativeDb: 30 }, { freq: 200, relativeDb: 12.5 }, { freq: 400, relativeDb: 7.5 },
  { freq: 800, relativeDb: 2.5 }, { freq: 1000, relativeDb: 0 }, { freq: 1600, relativeDb: 5 },
  { freq: 3200, relativeDb: -7.5 }, { freq: 6400, relativeDb: -5 }, { freq: 12800, relativeDb: 15 },
];

test('peaking filter magnitude at Fc equals requested gain', () => {
  for (const g of [-9, -3, 3, 6]) {
    const c = dsp.designBiquad('PK', 1000, g, 1.4, 48000);
    const db = dsp.responseDb(c, 1000, 48000);
    assert.ok(Math.abs(db - g) < 0.01, `${g} -> ${db}`);
  }
});

test('low shelf / high shelf plateaus reach gain', () => {
  const c = dsp.designBiquad('LSC', 105, 6, 0.7, 48000);
  assert.ok(Math.abs(dsp.responseDb(c, 20, 48000) - 6) < 0.35);
  const c2 = dsp.designBiquad('HSC', 8000, -4, 0.7, 48000);
  assert.ok(Math.abs(dsp.responseDb(c2, 20000, 48000) - (-4)) < 0.35);
});

test('max gain matches earlier reference presets', () => {
  const eq = [
    ['PK', 32, 3.6, 1.4], ['PK', 64, 0, 1.4], ['PK', 125, 1.2, 1.4], ['PK', 250, 4.56, 1.4], ['PK', 500, 1.2, 1.4],
    ['PK', 1000, 3.6, 1.4], ['PK', 2000, 3.6, 1.4], ['PK', 4000, 3.6, 1.4], ['PK', 8000, 3.6, 1.4], ['PK', 16000, 8.4, 1.4],
  ].map(([type, fc, gain, q]) => ({ type, fc, gain, q }));
  const extra = [{ type: 'LSC', fc: 105, gain: 2.0, q: 0.7 }, { type: 'HSC', fc: 3000, gain: 1.5, q: 0.7 }];
  const m1 = dsp.maxGainDb(eq, 48000);
  const m2 = dsp.maxGainDb(eq.concat(extra), 48000);
  assert.ok(Math.abs(m1.maxGainDb - 8.71) < 0.08, 'eq-only max ' + m1.maxGainDb);
  assert.ok(Math.abs(m2.maxGainDb - 10.21) < 0.08, 'full max ' + m2.maxGainDb);
  assert.ok(m1.atHz > 15000 && m1.atHz < 16500);
});

test('buildApoPreset syntax, single preamp and flat message', () => {
  const filters = [
    { type: 'LSC', fc: 105, gain: 4, q: 0.7 },
    { type: 'PK', fc: 250, gain: -2, q: 0.9 },
    { type: 'PK', fc: 3000, gain: 2, q: 0.8 },
    { type: 'HSC', fc: 11000, gain: 1, q: 0.7 },
  ];
  const out = dsp.buildApoPreset(filters, 48000, { timestamp: 'test', notes: ['unit test'] });
  assert.match(out.text, /^Preamp: -\d+ dB$/m);
  assert.equal((out.text.match(/^Filter \d+: ON (PK|LSC|HSC) Fc /gm) || []).length, 4);
  assert.ok(out.preampDb < 0);
  assert.ok(out.maxGainDb + out.preampDb <= -0.5, `maxGain ${out.maxGainDb}, preamp ${out.preampDb}`);
  assert.match(out.text, /^# Baseline: Direct\/raw playback path/m);
  assert.match(out.text, /^# Apply to the headphone PLAYBACK device only\./m);
  const empty = dsp.buildApoPreset([], 48000);
  assert.match(empty.text, /^Preamp: 0 dB$/m);
  assert.ok(!/^Filter/m.test(empty.text));
  assert.match(empty.text, /Flat result: no hearing compensation is needed/);
  assert.match(empty.text, /nothing to import into Peace\/APO/i);
});

test('strength presets: standard is conservative default, gentle is milder, strong reproduces v1.2 for good data', () => {
  assert.equal(dsp.COMP_DEFAULT_STRENGTH, 'standard');
  assert.ok(!('PREFERENCE_BANDS' in dsp), 'preference-only DSP was removed');
  assert.ok(!('designCombinedCompensation' in dsp), 'preference fusion was removed');
  const gentle = dsp.designCompensationFilters(REF_POINTS, 48000, { strength: 'gentle', reliability: 'good' });
  const standard = dsp.designCompensationFilters(REF_POINTS, 48000, { strength: 'standard', reliability: 'good' });
  const strong = dsp.designCompensationFilters(REF_POINTS, 48000, { strength: 'strong', reliability: 'good' });
  for (const r of [gentle, standard, strong]) {
    assert.equal(r.reason, null);
    assert.deepEqual(r.extremeFreqs, [100], '|30 dB| is flagged as an extreme point');
    assert.ok(r.maxAbsError < 0.6, 'fit error ' + r.maxAbsError);
    assert.ok(r.filters.every(f => f.type === 'PK' && f.fc >= 100 && f.fc <= 12800));
  }
  const target = (r, f) => r.targets.find(t => t.freq === f).targetDb;
  assert.equal(standard.strengthFactor, 0.6);
  assert.equal(target(standard, 100), 6, 'extreme low point down-weighted then low boost cap +6');
  assert.equal(target(standard, 200), 6, 'low boost cap +6');
  assert.equal(target(standard, 3200), -4, '3.2k cut limited to -4');
  assert.equal(target(standard, 6400), -3);
  assert.equal(target(standard, 12800), 5, 'air cap +5');
  assert.equal(target(standard, 400), 4.5);
  assert.ok(standard.cappedFreqs.includes(100) && standard.cappedFreqs.includes(200) && standard.cappedFreqs.includes(3200) && standard.cappedFreqs.includes(12800));
  for (const p of REF_POINTS) {
    if (p.freq === 1000) continue;
    assert.ok(Math.abs(target(gentle, p.freq)) <= Math.abs(target(standard, p.freq)) + 1e-9, 'gentle <= standard at ' + p.freq);
  }
  assert.equal(target(gentle, 100), 4); assert.equal(target(gentle, 12800), 3); assert.equal(target(gentle, 3200), -3);
  assert.equal(target(strong, 100), 12); assert.equal(target(strong, 12800), 12);
  assert.deepEqual(strong.cappedFreqs.slice().sort((a, b) => a - b), [100, 200, 12800]);
  const f = (r, fc) => r.filters.find(x => x.fc === fc);
  assert.ok(Math.abs(f(strong, 100).gain - 10.17) < 0.02);
  assert.ok(Math.abs(f(strong, 3200).gain - (-8.25)) < 0.02);
  assert.ok(Math.abs(f(strong, 12800).gain - 12.82) < 0.02);
  assert.equal(f(strong, 100).q, 1.4);
  const warn = dsp.designCompensationFilters(REF_POINTS, 48000, { strength: 'standard', reliability: 'warn' });
  const low = dsp.designCompensationFilters(REF_POINTS, 48000, { strength: 'standard', reliability: 'low' });
  assert.equal(warn.reliabilityScale, 0.8); assert.equal(low.reliabilityScale, 0.5);
  assert.equal(target(warn, 400), 3.6);
  assert.equal(target(low, 400), 2.3);
  assert.ok(target(warn, 12800) <= target(standard, 12800));
  const cut = dsp.designCompensationFilters(REF_POINTS.map(p => ({ freq: p.freq, relativeDb: p.freq === 1000 ? 0 : -5 })), 48000, { strength: 'strong' });
  for (const p of cut.predicted) {
    if (p.freq === 1000) assert.ok(Math.abs(p.actualDb) < 0.5, 'anchor ' + p.actualDb);
    else assert.ok(Math.abs(p.actualDb + 5) < 0.5, 'cut target at ' + p.freq + ': ' + p.actualDb);
  }
  const flat = dsp.designCompensationFilters(REF_POINTS.map(p => ({ freq: p.freq, relativeDb: 0 })), 48000);
  assert.equal(flat.reason, 'flat'); assert.equal(flat.filters.length, 0);
  assert.equal(dsp.designCompensationFilters(REF_POINTS.filter(p => p.freq !== 1000), 48000).reason, 'no_anchor');
  assert.equal(dsp.designCompensationFilters(REF_POINTS.filter(p => [1000, 200, 400].indexOf(p.freq) >= 0), 48000).reason, 'insufficient_points');
});

test('APO preset emits independent Channel: L / Channel: R chains and per-channel headroom', () => {
  const L = [{ type: 'PK', fc: 100, gain: 6, q: 1.4, channel: 'L' }, { type: 'PK', fc: 3200, gain: -4, q: 1.4, channel: 'L' }];
  const R = [{ type: 'PK', fc: 100, gain: 6, q: 1.4, channel: 'R' }, { type: 'PK', fc: 12800, gain: 8, q: 1.4, channel: 'R' }];
  const both = L.concat(R);
  const mg = dsp.maxGainDb(both, 48000);
  assert.ok(mg.maxGainDb > 6 && mg.maxGainDb < 12, 'channel chains are not summed together: ' + mg.maxGainDb);
  const out = dsp.buildApoPreset(both, 48000, { timestamp: 'test', notes: ['note'] });
  const chL = out.text.indexOf('\nChannel: L\n'), chR = out.text.indexOf('\nChannel: R\n');
  assert.ok(chL > 0 && chR > chL, 'both Channel sections emitted');
  const lPart = out.text.slice(chL + 1, chR), rPart = out.text.slice(chR + 1);
  assert.equal((lPart.match(/^Filter \d+: ON PK /gm) || []).length, 2);
  assert.equal((rPart.match(/^Filter \d+: ON PK /gm) || []).length, 2);
  assert.match(lPart, /Fc 100 Hz Gain 6 dB/); assert.doesNotMatch(lPart, /Fc 12800/);
  assert.match(rPart, /Fc 12800 Hz Gain 8 dB/); assert.doesNotMatch(rPart, /Fc 3200/);
  assert.ok(out.maxGainDb + out.preampDb <= -0.5, 'headroom respected');
  assert.match(out.text, /Per-ear hearing compensation: Channel: L \/ Channel: R/);
  const chains = dsp.channelChains(both);
  assert.equal(chains.length, 2); assert.equal(chains[0].channel, 'L'); assert.equal(chains[1].channel, 'R');
  const custom = dsp.buildApoPreset(both, 48000, { timestamp: 'test', perChannelNote: 'Custom merged note' });
  assert.match(custom.text, /^# Custom merged note$/m);
  assert.doesNotMatch(custom.text, /Per-ear hearing compensation/);
});

if (!process.exitCode) console.log(`\nAll DSP tests passed (${passed} groups).`);
