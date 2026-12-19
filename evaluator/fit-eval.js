/* M6: fits the eval on the LEARNING side of the split only.
   Usage: node evaluator/fit-eval.js
   Cross-validates candidates A-E and the baselines (leave one group out), picks one by the rules written before
   fitting, refits it on all learning rounds, and prints the report plus the frozen config block (evalFitted).
   Full numbers go to replays/m6-fit.json (gitignored). Never loads the final or top side. */
'use strict';
const fs = require('fs');
const path = require('path');
const C = require('./calibrate.js');
const SP = require('./split.js');
const CONFIG = require('./config.js');

const OUT = path.join(__dirname, '..', 'replays', 'm6-fit.json');
const f3 = x => (x === null || x === undefined ? '–' : x.toFixed(3));
const ci = b => `${f3(b.mean)} [${f3(b.lo)}, ${f3(b.hi)}]`;
const pm = b => `${b.mean >= 0 ? '+' : ''}${f3(b.mean)} ± ${f3(b.se)}`;
const lam = l => (l === Infinity ? '∞' : String(l));

const t0 = Date.now();
const split = SP.readSplit();
console.log('Loading the learning side only:');
const { rounds, skipped } = C.loadRounds(split, 'learning', { models: { m3: CONFIG }, log: s => console.log('  ' + s) });
const rows = C.rowsOf(rounds);
const groups = rounds.map(r => r.group);
const nR = rounds.length;
console.log(`\n${nR} rounds (${new Set(groups).size} groups, ${rows.n} moments) in ${((Date.now() - t0) / 1000).toFixed(0)} s.` +
  (skipped.length ? ` Left out: ${skipped.join(', ')}.` : ''));

// Fixed predictions from the moments, in row order.
const fromMoments = key => Float64Array.from(rounds.flatMap(r => r.moments.map(mo => mo.p[key])));
const pM3 = fromMoments('m3'), pNet = fromMoments('net'), pHalf = new Float64Array(rows.n).fill(0.5);

const mats = { C: C.matrix(rounds, { kind: 'C' }), N: C.matrix(rounds, { kind: 'N' }) };
for (const K of C.KNEES) mats['D' + K] = C.matrix(rounds, { kind: 'D', knee: K });

// Every setting tried: { cand, spec, setting, p, zeroCounts, scores }.
function run(cand, spec, setting) {
  const mat = mats[spec.kind === 'D' ? 'D' + spec.knee : spec.kind];
  const cv = C.crossValidate(mat, rows, setting);
  return { cand, spec, setting, p: cv.p, zeroCounts: cv.zeroCounts, folds: cv.folds, scores: C.roundScores(rows, cv.p, nR) };
}
const fixed = (cand, p) => ({ cand, spec: null, setting: null, p, zeroCounts: {}, scores: C.roundScores(rows, p, nR) });
const mainOf = s => s.scores.reduce((t, x) => t + x.main, 0) / nR;
const diffVs = (a, b) => C.pairedDiff(a.scores, b.scores, 'main', groups);

// Within a candidate: every setting within one standard error of its best, then the preference order.
function choose(list, prefer) {
  const best = list.reduce((a, b) => (mainOf(b) < mainOf(a) ? b : a));
  for (const s of list) s.vsBest = s === best ? { mean: 0, se: 0 } : diffVs(s, best);
  const ok = list.filter(s => s.vsBest.mean <= s.vsBest.se);
  return ok.sort(prefer)[0];
}
const strongest = (a, b) => b.setting.lambda - a.setting.lambda || mainOf(a) - mainOf(b);

console.log('Cross-validating...');
const A = fixed('A', pM3);
const B = run('B', { kind: 'C' }, { lambda: Infinity });
const Clist = C.LAMBDAS.filter(l => l !== Infinity).map(l => run('C', { kind: 'C' }, { lambda: l })).concat([Object.assign({}, B, { cand: 'C' })]);
const Cbest = choose(Clist, strongest);
const Dlist = C.KNEES.flatMap(K => C.LAMBDAS.map(l => run('D', { kind: 'D', knee: K }, { lambda: l })));
const Dbest = choose(Dlist, (a, b) => (b.spec.knee === 8) - (a.spec.knee === 8) || strongest(a, b));
const Elist = C.EARLY_T.flatMap(T => C.LAMBDAS.map(l => run('E', Dbest.spec, { lambda: l, earlyT: T })));
const Ebest = choose(Elist, strongest);
const netFit = run('net, scale fitted', { kind: 'N' }, { lambda: 0 });
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s.\n`);

// Across candidates: the simplest within one standard error of the best.
const cands = [A, B, Cbest, Dbest, Ebest];
const best = cands.reduce((a, b) => (mainOf(b) < mainOf(a) ? b : a));
for (const s of cands) s.vsBestCand = s === best ? { mean: 0, se: 0 } : diffVs(s, best);
const chosen = cands.find(s => s.vsBestCand.mean <= s.vsBestCand.se);

const settingText = s => !s.setting ? '–' :
  [s.spec.kind === 'D' ? `K ${s.spec.knee}` : null, s.setting.earlyT ? `T ${s.setting.earlyT} s` : null, `λ ${lam(s.setting.lambda)}`].filter(Boolean).join(', ');
const zerosText = s => Object.entries(s.zeroCounts).map(([k, n]) => `${k} ${n}/${s.folds}`).join(', ') || '–';

// ---- Report ----
console.log('## Split counts\n');
console.log('| Side | Matches | Rounds | Groups |\n|---|---|---|---|');
for (const c of SP.counts(split)) console.log(`| ${c.side} | ${c.matches} | ${c.rounds} | ${c.groups} |`);
console.log(`\nUsed for learning: ${nR} rounds, ${rows.n} moments, ${new Set(groups).size} groups (cross-validation folds).\n`);

console.log('## Cross-validation grid (main score = time-averaged log loss, out of fold; vs best = paired difference to the candidate\'s best setting ± SE)\n');
console.log('| Candidate | Setting | Main | vs best | Weights set to 0 (folds) |\n|---|---|---|---|---|');
for (const s of [...Clist, ...Dlist, ...Elist]) {
  const mark = s === Cbest || s === Dbest || s === Ebest ? ' ←' : '';
  console.log(`| ${s.cand} | ${settingText(s)}${mark} | ${f3(mainOf(s))} | ${pm(s.vsBest)} | ${zerosText(s)} |`);
}

const summary = [
  ['A: M3 as is', A], ['B: M3, scale only', B], [`C: weights refitted (${settingText(Cbest)})`, Cbest],
  [`D: space split (${settingText(Dbest)})`, Dbest], [`E: early factor (${settingText(Ebest)})`, Ebest],
  ['always 50%', fixed('50%', pHalf)], ['net garbage (M3 scale)', fixed('net', pNet)], ['net garbage, scale fitted', netFit]
];
console.log('\n## Cross-validated scores (mean [95% interval], resampling whole groups)\n');
console.log('| Predictor | Main score | Early (t < 20 s) | Brier | Leader won | vs best candidate |\n|---|---|---|---|---|---|');
for (const [name, s] of summary) {
  const col = k => ci(C.bootstrap(s.scores.map(x => x[k]), groups));
  const vs = cands.includes(s) ? pm(s.vsBestCand) : '';
  console.log(`| ${s === chosen ? '**' + name + '**' : name} | ${col('main')} | ${col('early')} | ${col('brier')} | ${col('leader')} | ${vs} |`);
}
console.log(`\nBest candidate: ${best.cand}. Chosen (simplest within one SE): **${chosen.cand}**.`);

// ---- Freeze ----
let frozen, finalFit = null;
const allIdx = Array.from({ length: rows.n }, (_, i) => i);
if (chosen.cand === 'A') {
  frozen = JSON.parse(JSON.stringify(CONFIG.eval));
} else {
  const mat = mats[chosen.spec.kind === 'D' ? 'D' + chosen.spec.knee : chosen.spec.kind];
  finalFit = C.fitSetting(mat, rows, allIdx, chosen.setting);
  frozen = C.toEvalConfig(chosen.spec, mat.names, finalFit.beta, finalFit.e, chosen.setting.earlyT);
}
const frozenSpec = chosen.spec || { kind: 'C' };
const frozenMat = mats[frozenSpec.kind === 'D' ? 'D' + frozenSpec.knee : frozenSpec.kind];
// In-sample predictions of the frozen (rounded) weights, for the rehearsal to reproduce through eval.js.
const frozenBeta = C.betaFromConfig(frozenSpec, frozenMat.names, Object.assign({}, frozen, { space: Object.assign({ perRow: 1 }, frozen.space) }));
const pFrozen = new Float64Array(rows.n);
C.predictInto(pFrozen, frozenMat, rows, allIdx, { beta: frozenBeta, e: frozen.early ? frozen.early.startFactor : null }, frozen.early ? frozen.early.fullAtFrames / 60 : null);
const frozenInSample = C.roundScores(rows, pFrozen, nR).reduce((t, x) => t + x.main, 0) / nR;

console.log('\n## Frozen weights (lines per unit; M3 next to them)\n');
const m3 = CONFIG.eval;
const wRows = [
  ['space: per safe row (straight line)', 1, frozen.space.perRow === undefined ? 1 : frozen.space.perRow],
  [`space: extra per row inside the last ${frozen.space.dangerRows} (M3: last ${m3.space.dangerRows})`, m3.space.dangerExtra, frozen.space.dangerExtra],
  ['dirty row (−)', m3.dirtyRow, frozen.dirtyRow], ['bumpiness per row of step (−)', m3.bumpiness, frozen.bumpiness],
  ['surge per line', m3.surge, frozen.surge], ['B2B active', m3.b2b, frozen.b2b],
  [`combo per level (cap ${m3.combo.max / m3.combo.perLevel} levels)`, m3.combo.perLevel, frozen.combo.perLevel],
  ['well row (cap 8)', m3.wellRows.perRow, frozen.wellRows.perRow], ['ready attack', m3.ready, frozen.ready],
  ['pace per line (10 s)', m3.pace.perLine, frozen.pace.perLine], ['net garbage per line of attack', m3.netGarbage, frozen.netGarbage]
];
console.log('| Feature | M3 | Fitted | Fitted / M3 |\n|---|---|---|---|');
for (const [name, a, b] of wRows) console.log(`| ${name} | ${a} | ${b} | ${(b / a).toFixed(2)} |`);
if (frozen.early) console.log(`| early factor | – | ×${frozen.early.startFactor} at the start, rising to ×1 at ${frozen.early.fullAtFrames / 60} s | |`);
console.log(`\nWeights set to 0 in the final fit (the data wanted the opposite sign from M3): ${finalFit && finalFit.zeroed.length ? finalFit.zeroed.join(', ') : 'none'}.`);
console.log(`Weights set to 0 across cross-validation folds of the chosen setting: ${zerosText(chosen)}.`);
console.log(`In-sample main score of the frozen weights: ${frozenInSample.toFixed(6)} (the rehearsal must reproduce it through eval.js).`);

console.log('\n## Calibration (out of fold; P of the favoured player against how often they won, rounds weighted equally)\n');
const calChosen = C.calibration(rows, chosen.p), calM3 = C.calibration(rows, pM3);
console.log(`| Favoured at | ${chosen.cand}: moments | predicted | won | M3: moments | predicted | won |\n|---|---|---|---|---|---|---|`);
const pc = x => (x === null ? '–' : `${(100 * x).toFixed(1)}%`);
calChosen.forEach((b, k) => {
  const c = calM3[k];
  console.log(`| ${b.from}–${b.to}% | ${b.moments} | ${pc(b.predicted)} | ${pc(b.actual)} | ${c.moments} | ${pc(c.predicted)} | ${pc(c.actual)} |`);
});

console.log('\n## Log loss by time since the round started (out of fold; mean [95% interval], rounds that reach the bin)\n');
const binRows = [[chosen.cand + ' (chosen)', chosen], ['M3', A], ['net garbage', summary[6][1]], ['always 50%', summary[5][1]]];
console.log(`| Predictor | ${C.BINS.map(b => b[0]).join(' | ')} |\n|---|${C.BINS.map(() => '---|').join('')}`);
for (const [name, s] of binRows) {
  console.log(`| ${name} | ${C.BINS.map((_, b) => ci(C.bootstrap(s.scores.map(x => x.bins[b]), groups))).join(' | ')} |`);
}
console.log(`| rounds | ${C.BINS.map((_, b) => A.scores.filter(x => x.bins[b] !== null).length).join(' | ')} |`);

const block = 'evalFitted: ' + JSON.stringify(frozen, null, 2);
console.log('\n## Frozen config block (for evaluator/config.js)\n\n' + block);

fs.writeFileSync(OUT, JSON.stringify({
  created: new Date().toISOString(), rounds: nR, moments: rows.n, groups: new Set(groups).size, skipped,
  grid: [...Clist, ...Dlist, ...Elist, B, netFit].map(s => ({ cand: s.cand, setting: settingText(s), main: mainOf(s), vsBest: s.vsBest || null, zeroCounts: s.zeroCounts })),
  candidates: cands.map(s => ({ cand: s.cand, setting: settingText(s), main: mainOf(s), vsBestCand: s.vsBestCand })),
  chosen: { cand: chosen.cand, setting: settingText(chosen), zeroedFinal: finalFit ? finalFit.zeroed : [], fittedE: finalFit ? finalFit.e : null },
  frozen, frozenInSample
}, (k, v) => (v === Infinity ? 'Infinity' : v), 2));
console.log(`\nFull numbers: replays/m6-fit.json. Total time ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
