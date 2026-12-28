'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dsp = require(path.join(__dirname, '..', 'assets', 'dsp.js'));
const io = require(path.join(__dirname, '..', 'assets', 'report-io.js'));
const apo = require(path.join(__dirname, '..', 'assets', 'apo.js'));

let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log('ok  ', name); } catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; } }

// Generic fixture (NOT the user's private data): schema-compatible with a v1.2 report.
const V2_FIXTURE = {
  schema: 'earid.report/2.0', app: 'Ear-ID', version: '1.2.0', generatedAt: '2026-01-02T03:04:05.000Z',
  thresholdResult: {
    createdAt: '2026-01-02T02:55:00.000Z', refPeakDb: -12, include16k: true, replayLimit: 1, floorDb: -60, maxBoostDb: 6,
    ears: {
      L: { reliability: 'good', reasons: [], replays: 4, catches: 7, falseAlarms: 0, falseAlarmRate: 0, retestDiffDb: 0,
        points: [
          { freq: 100, offsetDb: -20, relativeDb: 22 }, { freq: 200, offsetDb: -30.5, relativeDb: 11.5 }, { freq: 400, offsetDb: -35, relativeDb: 7 },
          { freq: 800, offsetDb: -39, relativeDb: 3 }, { freq: 1000, offsetDb: -42, relativeDb: 0 }, { freq: 1600, offsetDb: -38.5, relativeDb: 3.5 },
          { freq: 3200, offsetDb: -48, relativeDb: -6 }, { freq: 6400, offsetDb: -46, relativeDb: -4 }, { freq: 12800, offsetDb: -29, relativeDb: 13 },
          { freq: 16000, offsetDb: -25, relativeDb: 17 },
        ] },
      R: { reliability: 'good', reasons: [], replays: 3, catches: 7, falseAlarms: 0, falseAlarmRate: 0, retestDiffDb: 0,
        points: [
          { freq: 100, offsetDb: -24, relativeDb: 18.5 }, { freq: 200, offsetDb: -32, relativeDb: 10.5 }, { freq: 400, offsetDb: -36, relativeDb: 6.5 },
          { freq: 800, offsetDb: -40.5, relativeDb: 2 }, { freq: 1000, offsetDb: -42.5, relativeDb: 0 }, { freq: 1600, offsetDb: -40.5, relativeDb: 2 },
          { freq: 3200, offsetDb: -49.5, relativeDb: -7 }, { freq: 6400, offsetDb: -45, relativeDb: -2.5 }, { freq: 12800, offsetDb: -29, relativeDb: 13.5 },
          { freq: 16000, offsetDb: -24, relativeDb: 18.5 },
        ] },
    },
  },
};

test('parseImportJson accepts v2/v3 reports and raw thresholdResult; rejects malformed input', () => {
  const a = io.parseImportJson(JSON.stringify(V2_FIXTURE));
  assert.equal(a.ok, true); assert.equal(a.kind, 'threshold');
  assert.equal(a.meta.schema, 'earid.report/2.0'); assert.equal(a.meta.version, '1.2.0');
  assert.equal(a.meta.originalCreatedAt, '2026-01-02T02:55:00.000Z');
  assert.equal(a.thresholdResult.ears.L.reliability, 'good');
  assert.ok(a.thresholdResult !== V2_FIXTURE.thresholdResult, 'import returns a clone');
  const v3 = io.buildThresholdReport(a.thresholdResult, { strength: 'standard', generatedAt: '2026-01-03T00:00:00.000Z' });
  const rt = io.parseImportJson(JSON.stringify(io.thresholdReportToJson(v3)));
  assert.equal(rt.ok, true); assert.equal(rt.meta.schema, 'earid.report/3.0');
  const raw = io.parseImportJson(JSON.stringify(V2_FIXTURE.thresholdResult));
  assert.equal(raw.ok, true); assert.equal(raw.kind, 'threshold');
  assert.equal(io.parseImportJson('{not json').ok, false);
  assert.equal(io.parseImportJson('{}').ok, false);
  assert.equal(io.parseImportJson(JSON.stringify({ schema: 'earid.report/2.0', thresholdResult: { ears: { L: {} } } })).ok, false);
  const prefRejected = io.parseImportJson(JSON.stringify({ schema: 'earid.preference/1.0', bands: [] }));
  assert.equal(prefRejected.ok, false);
  assert.match(prefRejected.error, /盲听偏好模块已移除/);
  assert.equal(io.buildPreferenceResult, undefined, 'preference builder removed');
  assert.equal(io.validatePreferenceModule, undefined, 'preference validator removed');
  assert.equal(io.PREFERENCE_SCHEMA, undefined, 'preference schema removed');
});

test('v2 report import recalculates with current engine: standard default is conservative, strong reproduces full-strength rules', () => {
  const imp = io.parseImportJson(JSON.stringify(V2_FIXTURE));
  const standard = io.buildThresholdReport(imp.thresholdResult, { generatedAt: '2026-01-03T00:00:00.000Z' });
  const c = standard.compensation;
  assert.equal(standard.version, '3.0.0');
  assert.equal(c.status, 'ok');
  assert.equal(c.strengthKey, 'standard');
  assert.equal(c.maxBoostDb, 8); assert.equal(c.maxCutDb, 8);
  assert.equal(c.L.filterCount, 9); assert.equal(c.R.filterCount, 9);
  assert.ok(c.L.extremeFreqs.includes(100), '|22 dB| is extreme');
  assert.deepEqual(c.L.extremeFreqs, [100]);
  assert.deepEqual(c.R.extremeFreqs, [100]);
  const lt = (ear, f) => c[ear].targets.find(t => t.freq === f).targetDb;
  assert.equal(lt('L', 100), 6); // 22 * 0.6 * 0.5 (extreme) = 6.6 -> low cap 6
  assert.equal(lt('L', 200), 6); // 11.5 * 0.6 = 6.9 -> low cap 6
  assert.equal(lt('L', 3200), -3.6); // -6 * 0.6, under -4 cap
  assert.equal(lt('L', 12800), 5); // 13 * 0.6 = 7.8 -> air cap 5
  assert.ok(c.L.targets.find(t => t.freq === 100).capped);
  assert.ok(c.L.targets.find(t => t.freq === 100).extreme);
  assert.ok(c.L.cappedFreqs.includes(100) && c.L.cappedFreqs.includes(200) && c.L.cappedFreqs.includes(12800));
  assert.equal(c.L.reliabilityScale, 1);
  assert.equal(c.preampDb, dsp.computePreampDb(c.filters, 48000));
  assert.ok(dsp.maxGainDb(c.filters, 48000).maxGainDb + c.preampDb <= -0.5);
  // Full-strength explicit choice with good reliability and no extreme-free differences.
  const strong = io.buildThresholdReport(imp.thresholdResult, { strength: 'strong', generatedAt: '2026-01-03T00:00:00.000Z' });
  assert.equal(strong.compensation.strengthKey, 'strong');
  assert.equal(strong.compensation.maxBoostDb, 12);
  assert.equal(strong.compensation.L.targets.find(t => t.freq === 100).targetDb, 12);
  assert.equal(strong.compensation.L.targets.find(t => t.freq === 400).targetDb, 7);
  // Warn/low reliability scales targets down in current engine.
  const weak = JSON.parse(JSON.stringify(imp.thresholdResult));
  weak.ears.L.reliability = 'low'; weak.ears.R.reliability = 'warn';
  const wc = io.buildCompensationForThreshold(weak, '2026-01-03T00:00:00.000Z', { strength: 'standard' });
  assert.equal(wc.L.reliabilityScale, 0.5); assert.equal(wc.R.reliabilityScale, 0.8);
  assert.equal(wc.L.targets.find(t => t.freq === 400).targetDb, 2.1); // 7 * 0.6 * 0.5 = 2.1
  assert.equal(wc.R.targets.find(t => t.freq === 400).targetDb, 3.1); // 6.5 * .6 * .8 = 3.12 -> 3.1
  // JSON export schema 3.0 carries strength, extreme/capped markers and source thresholdResult.
  const json = io.thresholdReportToJson(standard);
  assert.equal(json.schema, 'earid.report/3.0');
  assert.equal(json.engine.strength, 'standard');
  assert.equal(json.compensation.strength.key, 'standard');
  assert.deepEqual(json.compensation.L.extremeFreqs, [100]);
  assert.equal(json.compensation.L.targets.find(t => t.freq === 100).capped, true);
  assert.equal(json.presetText, standard.preset.text);
  assert.equal(json.finalEq, undefined);
  assert.equal(io.buildThresholdReport(imp.thresholdResult, {}).compensation.filters.length, 18);
});

test('importing a stored v2 report is recomputed, never reusing its old preset/filters', () => {
  const old = JSON.parse(JSON.stringify(V2_FIXTURE));
  old.compensation = { preampDb: -13, filters: [{ type: 'PK', fc: 9999, gain: 99, q: 1 }] };
  old.presetText = 'Preamp: -99 dB\nFilter 1: ON PK Fc 9999 Hz Gain 99 dB Q 1';
  const imp = io.parseImportJson(JSON.stringify(old));
  assert.equal(imp.ok, true);
  const m = io.buildThresholdReport(imp.thresholdResult, { strength: 'standard' });
  assert.ok(m.preset.text.indexOf('Fc 9999') < 0, 'old preset text ignored');
  assert.ok(m.filters.every(f => Math.abs(f.gain) < 12));
  assert.equal(m.compensation.strengthKey, 'standard');
});

const SAMPLE_EXISTING = `# generic existing preset
Preamp: -6 dB

Filter 1: ON PK Fc 80 Hz Gain 2.5 dB Q 1.1
Filter 2: ON PK Fc 4000 Hz Gain -1.5 dB Q 2
Channel: L
Filter 3: ON PK Fc 3000 Hz Gain 1 dB Q 1.4
Channel: R
Filter 4: ON HSC Fc 11000 Hz Gain 3.25 dB Q 0.7
Filter 5: OFF PK Fc 1000 Hz Gain 12 dB Q 1.4
`;

test('APO parser reads Preamp, Channel L/R and ON PK/LSC/HSC; OFF is skipped with a count', () => {
  const p = apo.parseApoPreset(SAMPLE_EXISTING);
  assert.equal(p.ok, true); assert.equal(p.error, null); assert.equal(p.complete, true);
  assert.equal(p.preampDb, -6); assert.equal(p.preampCount, 1);
  assert.equal(p.filters.length, 4); assert.equal(p.disabledCount, 1);
  assert.deepEqual(p.stats, { filterCount: 4, universalCount: 2, leftCount: 1, rightCount: 1, lineCount: 11 });
  assert.deepEqual(p.filters.map(f => [f.type, f.fc, f.gain, f.q, f.channel]), [
    ['PK', 80, 2.5, 1.1, null], ['PK', 4000, -1.5, 2, null], ['PK', 3000, 1, 1.4, 'L'], ['HSC', 11000, 3.25, 0.7, 'R'],
  ]);
  assert.deepEqual(apo.filtersForEar(p.filters, 'L').map(f => f.fc), [80, 4000, 3000]);
  assert.deepEqual(apo.filtersForEar(p.filters, 'R').map(f => f.fc), [80, 4000, 11000]);
  // Accept a couple of real-world formatting variants.
  const variants = apo.parseApoPreset('PREAMP: -3.5 dB\nChannel: L R\nFilter 7: ON lsc Fc 120 Hz Gain +2.0 dB Q 0.7\nChannel: all\nFilter 8: ON PK Fc 1000 Hz Gain 1 dB Q 1.0');
  assert.equal(variants.ok, true); assert.equal(variants.filters.length, 2);
  assert.equal(variants.filters[0].channel, null); assert.equal(variants.filters[1].channel, null);
  assert.equal(variants.preampDb, -3.5);
  // Empty / garbage.
  assert.equal(apo.parseApoPreset('').ok, false);
  assert.equal(apo.parseApoPreset('# only comments\n').ok, false);
});

test('exact-chain merge: existing filters keep values, universal filters apply to both ears, channels stay separate', () => {
  const parsed = apo.parseApoPreset(SAMPLE_EXISTING);
  const thr = [
    { type: 'PK', fc: 100, gain: 3.5, q: 1.4, key: 'hearing-comp', channel: 'L' },
    { type: 'PK', fc: 3200, gain: -2.5, q: 1.4, key: 'hearing-comp', channel: 'L' },
    { type: 'PK', fc: 100, gain: 3, q: 1.4, key: 'hearing-comp', channel: 'R' },
  ];
  const merged = apo.mergeWithExistingPreset(thr, parsed, 48000);
  assert.equal(merged.ok, true);
  assert.equal(merged.filters.length, 3 + 6, 'channel-aware final chain: existing universal 2 + L-only 1 apply to L (3), universal 2 + R-only 1 apply to R (3): total 9');
  const seqL = merged.chains.L.filters.map(f => [f.type, f.fc, f.gain, f.q, f.source, f.channel]);
  const seqR = merged.chains.R.filters.map(f => [f.type, f.fc, f.gain, f.q, f.source, f.channel]);
  assert.deepEqual(seqL, [
    ['PK', 100, 3.5, 1.4, 'threshold', 'L'], ['PK', 3200, -2.5, 1.4, 'threshold', 'L'],
    ['PK', 80, 2.5, 1.1, 'existing', 'L'], ['PK', 4000, -1.5, 2, 'existing', 'L'], ['PK', 3000, 1, 1.4, 'existing', 'L'],
  ]);
  assert.deepEqual(seqR, [
    ['PK', 100, 3, 1.4, 'threshold', 'R'],
    ['PK', 80, 2.5, 1.1, 'existing', 'R'], ['PK', 4000, -1.5, 2, 'existing', 'R'], ['HSC', 11000, 3.25, 0.7, 'existing', 'R'],
  ]);
  assert.equal(merged.chains.L.filters.some(f => f.fc === 3000 && f.source === 'existing') && merged.chains.R.filters.some(f => f.fc === 3000), false);
  assert.equal(merged.chains.R.filters.some(f => f.fc === 11000), true);
  assert.equal(merged.chains.L.filters.some(f => f.fc === 11000), false);
  assert.equal(merged.existingFilterCount, 6);
  assert.equal(merged.oldPreampDb, -6);
  assert.equal(merged.ignoredOldPreamp, true);
  assert.equal(merged.preampDb, dsp.computePreampDb(merged.filters, 48000));
  assert.notEqual(merged.preampDb, -6, 'old preamp is not simply kept/added');
  assert.ok(merged.maxGainDb + merged.preampDb <= -0.5, 'margin ' + merged.marginDb);
  // Frequency response for L = sum(threshold L) + sum(universal + L existing); R is different.
  const freqs = [80, 100, 1000, 3000, 4000, 11000, 16000];
  const fL = apo.earResponseDb(merged.filters, 'L', 48000, freqs);
  const expectL = dsp.chainResponseDb(merged.chains.L.filters, 48000, freqs);
  for (let i = 0; i < freqs.length; i++) assert.ok(Math.abs(fL[i] - expectL[i]) < 1e-9);
  const fR = apo.earResponseDb(merged.filters, 'R', 48000, freqs);
  assert.notDeepEqual(fL.map(x => +x.toFixed(2)), fR.map(x => +x.toFixed(2)));
  // Export: one Preamp, Channel L before R, counts match, values preserved, every Filter global index unique.
  const preset = dsp.buildApoPreset(merged.filters, 48000, { timestamp: 'test', perChannelNote: 'Combined exact cascade' });
  assert.equal((preset.text.match(/^Preamp:/gm) || []).length, 1);
  assert.equal(preset.preampDb, merged.preampDb);
  assert.ok(preset.text.includes('Gain 2.5 dB Q 1.1'));
  assert.ok(preset.text.includes('Gain 3.25 dB Q 0.7'));
  assert.ok(preset.text.includes('# Combined exact cascade'));
  const lines = preset.text.split('\n');
  const n = lines.filter(l => /^Filter /.test(l)).map(l => Number(/^Filter (\d+):/.exec(l)[1]));
  assert.deepEqual(n, n.slice().sort((a, b) => a - b));
  assert.equal(new Set(n).size, n.length);
  const pChains = preset.text.split(/\nChannel: /).slice(1);
  assert.equal(pChains.length, 2);
  const outL = pChains[0].split('\n').filter(l => /^Filter /.test(l));
  const outR = pChains[1].split('\n').filter(l => /^Filter /.test(l));
  assert.equal(outL.length, 5); assert.equal(outR.length, 4);
  // Reparse the generated preset: same final filter multiset.
  const reparsed = apo.parseApoPreset(preset.text);
  assert.equal(reparsed.ok, true); assert.equal(reparsed.unsupported.length, 0);
  assert.equal(reparsed.filters.length, merged.filters.length);
  assert.equal(reparsed.preampDb, merged.preampDb);
  const key = f => [f.type, f.fc, f.gain, f.q, f.channel || null].join('|');
  assert.deepEqual(reparsed.filters.map(key).sort(), merged.filters.map(key).sort());
});

test('universal-only existing preset with flat threshold stays a single universal chain; preamp recomputed', () => {
  const parsed = apo.parseApoPreset('Preamp: -8 dB\nFilter 1: ON PK Fc 250 Hz Gain 4.56 dB Q 1.4\nFilter 2: ON LSC Fc 105 Hz Gain 2 dB Q 0.7');
  const merged = apo.mergeWithExistingPreset([], parsed, 48000);
  assert.equal(merged.ok, true);
  assert.equal(merged.filters.length, 2);
  assert.ok(merged.chains.both);
  assert.ok(merged.filters.every(f => !f.channel));
  assert.equal(merged.existingFilterCount, 2);
  assert.equal(merged.preampDb, dsp.computePreampDb(merged.filters, 48000));
  const preset = dsp.buildApoPreset(merged.filters, 48000, { timestamp: 'test' });
  assert.equal((preset.text.match(/^Channel:/gm) || []).length, 0);
  assert.match(preset.text, /^Preamp: -\d+ dB$/m);
  // Universal existing + flat threshold => no merged filters at all = flat (no APO export).
  const emptyEx = apo.parseApoPreset('Preamp: -6 dB');
  assert.equal(emptyEx.ok, true);
  const emptyMerged = apo.mergeWithExistingPreset([], emptyEx, 48000);
  assert.equal(emptyMerged.ok, true); assert.equal(emptyMerged.filters.length, 0); assert.equal(emptyMerged.preampDb, 0);
});

test('unsupported directives are listed explicitly and block merging until acknowledged', () => {
  const text = 'Preamp: -5 dB\nChannel: L\nFilter 1: ON PK Fc 200 Hz Gain 2 dB Q 1.4\nGraphicEQ: 20 -3; 100 3\nInclude: other.txt\nVST: ReaEQ\nFilter 2: ON LPQ Fc 500 Hz Q 1.2\nFilter 3: ON PK Fc 3000 Hz Gain 1 dB Q 0.8\n';
  const p = apo.parseApoPreset(text);
  assert.equal(p.ok, true); assert.equal(p.complete, false);
  assert.equal(p.filters.length, 2);
  assert.equal(p.unsupported.length, 4);
  assert.ok(p.unsupported.some(u => /GraphicEQ/.test(u.text)));
  assert.ok(p.unsupported.some(u => /Include/.test(u.text)));
  assert.ok(p.unsupported.some(u => /VST/.test(u.text)));
  assert.ok(p.unsupported.some(u => /LPQ/.test(u.reason)));
  assert.ok(p.warnings.some(w => /未能解析/.test(w)));
  const thr = [{ type: 'PK', fc: 100, gain: 4, q: 1.4, channel: 'L' }, { type: 'PK', fc: 100, gain: 4, q: 1.4, channel: 'R' }];
  const blocked = apo.mergeWithExistingPreset(thr, p, 48000);
  assert.equal(blocked.ok, false); assert.equal(blocked.error, 'unparsed_directives');
  assert.equal(blocked.unsupported.length, 4);
  const forced = apo.mergeWithExistingPreset(thr, p, 48000, { acknowledgeUnsupported: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.acknowledgedUnsupported, true);
  assert.equal(forced.filters.length, 4, 'only supported parsed filters are cascaded: threshold L/R + two Channel:L existing filters');
  assert.equal(forced.presetFilterCount, 2);
  assert.equal(forced.existingFilterCount, 2);
  const onlyBad = apo.parseApoPreset('Preamp: -3 dB\nGraphicEQ: 20 -3; 100 3\nInclude: other.txt');
  assert.equal(onlyBad.ok, false);
  assert.match(onlyBad.error, /没有可解析/);
  assert.equal(onlyBad.unsupported.length, 2);
});

test('optional private regression: use EARID_PRIVATE_REPORT env path read-only when provided', () => {
  const p = process.env.EARID_PRIVATE_REPORT;
  if (!p) { console.log('    info: EARID_PRIVATE_REPORT not set; private regression skipped'); return; }
  const text = fs.readFileSync(p, 'utf8');
  const imp = io.parseImportJson(text);
  assert.equal(imp.ok, true, 'private report imports');
  assert.equal(imp.kind, 'threshold');
  const m = io.buildThresholdReport(imp.thresholdResult, { generatedAt: '2026-01-05T00:00:00.000Z' });
  assert.equal(m.compensation.strengthKey, 'standard');
  assert.equal(m.compensation.status, 'ok');
  assert.equal(m.compensation.L.filterCount, 9); assert.equal(m.compensation.R.filterCount, 9);
  assert.equal(m.compensation.L.targets.find(t => t.freq === 100).targetDb, 6);
  assert.equal(m.compensation.L.targets.find(t => t.freq === 12800).targetDb, 5);
  assert.equal(m.compensation.L.targets.find(t => t.freq === 3200).targetDb, -4);
  assert.equal(m.compensation.R.targets.find(t => t.freq === 100).targetDb, 6);
  assert.deepEqual(m.compensation.L.extremeFreqs, [100]);
  assert.deepEqual(m.compensation.R.extremeFreqs, [100]);
  const strong = io.buildThresholdReport(imp.thresholdResult, { strength: 'strong', generatedAt: '2026-01-05T00:00:00.000Z' });
  const fl = (fc) => strong.compensation.L.filters.find(f => f.fc === fc).gain;
  assert.ok(Math.abs(fl(100) - 10.17) < 0.02, 'strong L 100 gain matches archived v1.2 preset: ' + fl(100));
  assert.ok(Math.abs(fl(12800) - 12.82) < 0.02, 'strong L 12800 gain matches archived v1.2 preset: ' + fl(12800));
  console.log('    info: private report regression passed (standard targets + strong matches archived v1.2 filter gains)');
});

if (!process.exitCode) console.log(`\nAll import/merge tests passed (${passed} groups).`);
