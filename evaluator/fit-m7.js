/* M7: fits the eval on the LEARNING side of the M7 split only.
   Usage: node evaluator/fit-m7.js
   Cross-validates candidates 1-4 and the baselines on player-disjoint folds (M6's 24 learning matches never scored),
   picks the simplest candidate within one SE of the best (1 x dyadic SE), checks it against every success rule on the
   out-of-fold predictions (K_INTERVAL x dyadic SE), tries the next candidate if it fails, and freezes the first that
   passes (prints the evalM7 and evalM7Net blocks). If none passes, nothing is frozen.
   Everything printed is saved to replays/m7-fit.md; full numbers to replays/m7-fit.json. Never loads the eval test,
   the bot test or dropped matches. */
'use strict';
const fs = require('fs');
const os = require('os');
const util = require('util');
const path = require('path');
const { Worker } = require('worker_threads');
const C = require('./calibrate.js');
const M7 = require('./m7.js');
const S7 = require('./split-m7.js');
const E = require('./eval.js');
const CONFIG = require('./config.js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'replays', 'm7-fit');
const printed = [];
const consoleLog = console.log;
console.log = (...args) => { printed.push(util.format(...args)); consoleLog(...args); };
process.on('exit', () => fs.writeFileSync(OUT + '.md', printed.join('\n') + '\n'));

const K = M7.K_INTERVAL;
const LN3_10 = C.LN3_10;
const A_GRID = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3];
const B_GRID = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3];
const T_GRID = [20, 40, 60];
const WORKERS = Math.max(1, Math.min(6, os.cpus().length - 2));
const f3 = x => (x === null || x === undefined ? '–' : x.toFixed(3));
const f4 = x => (x === null || x === undefined ? '–' : x.toFixed(4));
const lam = l => (l === Infinity ? '∞' : String(l));
const sec = () => ((Date.now() - t0) / 1000).toFixed(0) + ' s';

const t0 = Date.now();
const split = S7.readSplitM7();
console.log('# M7 fit: learning side only (cross-validated; not a test)\n');
console.log('Loading the learning side only (split-m7.json, side learning):');
const { matches, built } = M7.learningRows(split, { log: s => console.log(s) });
const byFolder = {};
matches.forEach(m => { byFolder[m.folder] = (byFolder[m.folder] || 0) + 1; });
console.log(`  opened ${matches.length} learning matches (${Object.entries(byFolder).map(([k, v]) => `${k} ${v}`).join(', ')}); ${built} rebuilt, the rest from the cache.`);
const m6 = M7.m6LearningFiles();
const folds = M7.makeFolds(matches, m6);
const ctx = M7.buildContext(matches, folds);
const nScored = ctx.scored.length;
const skipped = matches.reduce((s, m) => s + m.skipped.length, 0);
console.log(`\n${ctx.rounds.length} usable rounds (${skipped} left out: disconnect or no winner), ${ctx.rows.n} moments.`);
console.log(`Scored in cross-validation: ${nScored} rounds in ${new Set(ctx.scored.map(ri => ctx.rounds[ri].mi)).size} matches ` +
  `(${new Set(ctx.scored.flatMap(ri => ctx.players[ctx.rounds[ri].mi])).size} players). M6's ${m6.size} learning matches are never scored; ` +
  `${folds.filter(f => f.fold === null).length} matches with players in two folds only train.`);
console.log(`Interval multiplier k = ${K} (coverage simulation); one-SE rules use 1 x SE.\n`);

// ---- Predictions and scores ----
const meanOf = (scores, key = 'main') => { const v = scores.map(x => x[key]).filter(x => x !== null); return v.reduce((s, x) => s + x, 0) / v.length; };
const fixed = (name, w) => { const f = M7.fixedPredictions(ctx, w); return { name, p: f.p, pLate: f.pLate, scores: M7.scoresOf(ctx, f.p, f.pLate) }; };
const FITTED = fixed('evalFitted', CONFIG.evalFitted), M3 = fixed('M3', CONFIG.eval), HALF = fixed('always 50%', null);

const mats = {};
const matOf = spec => mats[JSON.stringify(spec)] || (mats[JSON.stringify(spec)] = M7.matrixFor(ctx, spec));
function run(name, spec, setting) {
  const cv = M7.crossValidateM7(ctx, matOf(spec), setting);
  return { name, spec, setting, p: cv.p, pLate: cv.pLate, zeroCounts: cv.zeroCounts, scores: M7.scoresOf(ctx, cv.p, cv.pLate) };
}
const diff = (a, b, key = 'main') => M7.pairedOf(ctx, a.scores, b.scores, key);

// Within a list: every entry within one SE (1 x SE) of the list's best, then the preference order.
function choose(list, prefer) {
  const best = list.reduce((a, b) => (meanOf(b.scores) < meanOf(a.scores) ? b : a));
  for (const s of list) s.vsBest = s === best ? { mean: 0, se: 0 } : diff(s, best);
  return list.filter(s => M7.withinOneSE(s.vsBest)).sort(prefer)[0];
}
const strongest = (a, b) => b.setting.lambda - a.setting.lambda || meanOf(a.scores) - meanOf(b.scores);
const settingText = s => !s.spec ? '–' : [s.spec.knee ? `K ${s.spec.knee}` : null, s.setting.conf ? `T ${s.setting.conf.fullAtSeconds} s, a ${s.setting.conf.a}, b ${s.setting.conf.b}` : null,
  `λ ${lam(s.setting.lambda)}`, s.setting.rankScale ? 'scale per rank' : null].filter(Boolean).join(', ');
const zerosText = s => Object.entries(s.zeroCounts || {}).map(([k, n]) => `${k} ${n}/10`).join(', ') || '–';

// ---- Candidates 1 and 2, net garbage ----
let tFit = Date.now();
const NET = run('net garbage, scale refitted', { kind: 'N' }, { lambda: 0 });
const oneFit = (Date.now() - tFit) / 1000 / M7.FOLDS;
console.log('Cross-validating candidates 1 and 2...');
const C1list = C.KNEES.flatMap(knee => C.LAMBDAS.map(l => run('1', { kind: 'D', knee }, { lambda: l })));
const C1 = choose(C1list, (a, b) => (b.spec.knee === 6) - (a.spec.knee === 6) || strongest(a, b));
const C2list = C.LAMBDAS.map(l => run('2', { kind: 'S', knee: C1.spec.knee }, { lambda: l }));
const C2 = choose(C2list, strongest);
console.log(`done (${sec()}).`);

// ---- Candidate 3: the (T, a, b) grid, with the edge rule; worker threads if one process would take > 10 min ----
const spec3 = { kind: 'S', knee: C2.spec.knee };
const conf = (T, a, b) => ({ a, b, fullAtSeconds: T, dangerRows: spec3.knee });
tFit = Date.now();
C.fitSigned({ X: matOf(spec3).X, K: matOf(spec3).K, y: ctx.rows.y, w: ctx.rows.w, g: M7.confidenceRows(ctx, conf(40, 1, 1)).g }, ctx.train[0], C2.setting.lambda, matOf(spec3).names, matOf(spec3).m);
const fit3 = (Date.now() - tFit) / 1000;
const grid3 = new Map();
async function runGrid(settings) {
  const todo = settings.filter(s => !grid3.has(JSON.stringify(s.conf)));
  if (!todo.length) return;
  const estimate = todo.length * M7.FOLDS * fit3 / 60;
  const useWorkers = estimate > 10;
  console.log(`  ${todo.length} settings x 10 folds; one fit took ${fit3.toFixed(2)} s, so about ${estimate.toFixed(1)} min in one process: ${useWorkers ? `${WORKERS} worker threads` : 'one process'}.`);
  let results;
  if (!useWorkers) {
    const mat = matOf(spec3);
    results = todo.map(setting => { const cv = M7.crossValidateM7(ctx, mat, setting); return { setting, scores: M7.scoresOf(ctx, cv.p, cv.pLate), zeroCounts: cv.zeroCounts }; });
  } else {
    const chunks = Array.from({ length: WORKERS }, (_, w) => todo.filter((_, i) => i % WORKERS === w)).filter(c => c.length);
    results = (await Promise.all(chunks.map(settings => new Promise((resolve, reject) => {
      const wk = new Worker(path.join(__dirname, 'm7-worker.js'), { workerData: { spec: spec3, settings } });
      wk.once('message', resolve);
      wk.once('error', reject);
      wk.once('exit', code => { if (code) reject(new Error(`worker exited with ${code}`)); });
    })))).flat();
  }
  for (const r of results) grid3.set(JSON.stringify(r.setting.conf), Object.assign({ name: '3', spec: spec3 }, r));
}

async function main() {
  console.log('Cross-validating candidate 3 (confidence by time and danger):');
  const grids = { a: A_GRID.slice(), b: B_GRID.slice(), T: T_GRID.slice() };
  const extensions = [];
  const settingsOf = () => grids.T.flatMap(T => grids.a.flatMap(a => grids.b.map(b => ({ lambda: C2.setting.lambda, conf: conf(T, a, b) }))));
  let best3;
  for (;;) {
    await runGrid(settingsOf());
    best3 = [...grid3.values()].filter(s => grids.T.includes(s.setting.conf.fullAtSeconds) && grids.a.includes(s.setting.conf.a) && grids.b.includes(s.setting.conf.b))
      .reduce((x, y) => (meanOf(y.scores) < meanOf(x.scores) ? y : x));
    const c = best3.setting.conf;
    const ext = M7.extendGrid(c, grids);
    if (!ext.length) break;
    extensions.push(...ext);
    console.log(`  best on the edge (T ${c.fullAtSeconds}, a ${c.a}, b ${c.b}): extending ${ext.join(', ')}.`);
  }
  // Recompute the best setting in this process (full predictions, for calibration and the pass check).
  const C3 = run('3', spec3, best3.setting);
  C3.zeroCounts = best3.zeroCounts;
  console.log(`done (${sec()}). Grid extensions: ${extensions.length ? extensions.join(', ') : 'none'}.`);

  // ---- Candidate 4 (report only) ----
  const C4 = run('4', spec3, Object.assign({}, best3.setting, { rankScale: true }));

  // ---- Report: grids ----
  console.log('\n## Cross-validation grid, candidates 1 and 2 (main = time-averaged log loss, out of fold; vs best = paired difference ± 1 dyadic SE)\n');
  console.log('| Candidate | Setting | Main | vs best | Weights set to 0 (folds) |\n|---|---|---|---|---|');
  for (const s of [...C1list, ...C2list]) {
    console.log(`| ${s.name} | ${settingText(s)}${s === C1 || s === C2 ? ' ←' : ''} | ${f4(meanOf(s.scores))} | ${s.vsBest.mean >= 0 ? '+' : ''}${f4(s.vsBest.mean)} ± ${f4(s.vsBest.se)} | ${zerosText(s)} |`);
  }
  const g3 = [...grid3.values()].sort((x, y) => meanOf(x.scores) - meanOf(y.scores));
  console.log(`\n## Candidate 3 grid (${g3.length} settings, K ${spec3.knee}, λ ${lam(C2.setting.lambda)}): best 10\n`);
  console.log('| T | a | b | Main |\n|---|---|---|---|');
  for (const s of g3.slice(0, 10)) console.log(`| ${s.setting.conf.fullAtSeconds} | ${s.setting.conf.a} | ${s.setting.conf.b} | ${f4(meanOf(s.scores))} |`);
  const at00 = g3.find(s => s.setting.conf.a === 0 && s.setting.conf.b === 0);
  if (at00) console.log(`(a = b = 0, the same as candidate 2: ${f4(meanOf(at00.scores))}.)`);

  // ---- Report: summary ----
  const ci = (scores, key) => { const d = M7.dyadicOf(ctx, scores.map(x => x[key])); return d.mean === null ? '–' : `${f3(d.mean)} [${f3(d.mean - K * d.se)}, ${f3(d.mean + K * d.se)}]`; };
  const summary = [
    ['0: evalFitted unchanged', FITTED], ['M3', M3], ['net garbage, scale refitted', NET], ['always 50%', HALF],
    [`1: refitted (${settingText(C1)})`, C1], [`2: + speed (${settingText(C2)})`, C2], [`3: + confidence (${settingText(C3)})`, C3],
    [`4: + scale per rank (report only)`, C4]
  ];
  console.log(`\n## Cross-validated scores (mean [${K} x dyadic SE interval], ${nScored} scored rounds; lower is better for log loss and Brier)\n`);
  console.log('| Predictor | Main | Early (t < 20 s) | Danger (≤ 6 safe rows) | 3 s before the end | Brier | Leader won |\n|---|---|---|---|---|---|---|');
  for (const [name, s] of summary) console.log(`| ${name} | ${ci(s.scores, 'main')} | ${ci(s.scores, 'early')} | ${ci(s.scores, 'danger')} | ${ci(s.scores, 'late')} | ${ci(s.scores, 'brier')} | ${ci(s.scores, 'leader')} |`);
  const dangerRounds = FITTED.scores.filter(x => x.danger !== null).length, earlyRounds = FITTED.scores.filter(x => x.early !== null).length;
  console.log(`\nRounds with an early moment: ${earlyRounds}; with a danger moment: ${dangerRounds}.`);

  // ---- The choice ----
  const cands = [FITTED, C1, C2, C3];
  const best = cands.reduce((a, b) => (meanOf(b.scores) < meanOf(a.scores) ? b : a));
  for (const s of cands) s.vsBestCand = s === best ? { mean: 0, se: 0 } : diff(s, best);
  const chosenAt = cands.findIndex(s => M7.withinOneSE(s.vsBestCand));
  console.log('\n## The choice (paired difference to the best ± 1 dyadic SE; the simplest within one SE)\n');
  console.log('| Candidate | Main | vs best |\n|---|---|---|');
  cands.forEach((s, i) => console.log(`| ${i} | ${f4(meanOf(s.scores))} | ${s.vsBestCand.mean >= 0 ? '+' : ''}${f4(s.vsBestCand.mean)} ± ${f4(s.vsBestCand.se)}${i === chosenAt ? ' ← chosen' : ''} |`));
  const result = { k: K, scoredRounds: nScored, rounds: ctx.rounds.length, moments: ctx.rows.n, chosenAt, passed: null, frozen: null };
  if (chosenAt === 0) {
    console.log('\n**evalFitted unchanged is within one SE of the best: nothing new to test. M7 stops here (nothing frozen).**');
    return finish(result, cands, summary);
  }

  // ---- Pass in cross-validation first ----
  const iv = d => Object.assign({}, d, { lo: d.mean - K * d.se, hi: d.mean + K * d.se });
  const checkOf = s => {
    const diffs = { fitted: iv(diff(s, FITTED)), m3: iv(diff(s, M3)), net: iv(diff(s, NET)), half: iv(diff(s, HALF)) };
    const early = iv(diff(s, HALF, 'early')), danger = iv(diff(s, FITTED, 'danger'));
    return { diffs, early, danger, v: M7.verdictM7({ diffs, early, danger }) };
  };
  console.log(`\n## Pass check in cross-validation (out-of-fold; model − other; intervals = mean ± ${K} x dyadic SE)\n`);
  console.log('| Candidate | vs evalFitted | vs M3 | vs net garbage | vs 50% | early guard (vs 50%, top < +0.01) | danger check (vs evalFitted, top < +0.02) | verdict |\n|---|---|---|---|---|---|---|---|');
  const civ = d => `${f4(d.mean)} [${f4(d.lo)}, ${f4(d.hi)}]`;
  const passed = M7.firstPassing(cands, chosenAt, (s, i) => {
    const ch = checkOf(s);
    console.log(`| ${i} | ${civ(ch.diffs.fitted)} | ${civ(ch.diffs.m3)} | ${civ(ch.diffs.net)} | ${civ(ch.diffs.half)} | ${civ(ch.early)} | ${civ(ch.danger)} | ${ch.v.verdict.toUpperCase()}: ${ch.v.reason} |`);
    s.check = ch;
    return ch.v;
  });
  result.passed = passed;
  if (passed === null) {
    console.log('\n**No candidate passes every rule in cross-validation. Nothing is frozen: stop.**');
    return finish(result, cands, summary);
  }
  const chosen = cands[passed];
  console.log(`\nCandidate ${passed} passes in cross-validation${passed !== chosenAt ? ` (candidate ${chosenAt}, the first choice, failed)` : ''}. It is frozen.`);

  // ---- Freeze: refit on all learning rounds ----
  const mat = matOf(chosen.spec);
  const { g } = M7.confidenceRows(ctx, chosen.setting.conf || null);
  const finalFit = C.fitSigned({ X: mat.X, K: mat.K, y: ctx.rows.y, w: ctx.rows.w, g }, ctx.all, chosen.setting.lambda, mat.names, mat.m);
  const r4 = v => (v === 0 ? 0 : Number(v.toPrecision(4)));
  const frozen = C.toEvalConfig({ kind: 'D', knee: chosen.spec.knee }, mat.names.slice(0, 11), finalFit.beta.slice(0, 11), null, null);
  if (chosen.spec.kind === 'S') frozen.speed = { recentPieces: r4(finalFit.beta[11] / LN3_10), pps: r4(finalFit.beta[12] / LN3_10) };
  if (chosen.setting.conf) frozen.confidence = Object.assign({}, chosen.setting.conf);
  const netFit = C.fitSigned({ X: matOf({ kind: 'N' }).X, K: 1, y: ctx.rows.y, w: ctx.rows.w, g: null }, ctx.all, 0, ['netGarbage'], [CONFIG.eval.netGarbage]);
  const frozenNet = {
    linesFor3to1: 10, space: { rows: 20, dangerRows: 6, dangerExtra: 0, perRow: 0 }, dirtyRow: 0, bumpiness: 0, surge: 0, b2b: 0,
    combo: { perLevel: 0, max: 0 }, wellRows: { perRow: 0, maxRows: 8 }, ready: 0, pace: { windowFrames: 600, perLine: 0 }, netGarbage: r4(netFit.beta[0] / LN3_10)
  };
  // In-sample main score of the frozen (rounded) block over every learning round: the rehearsal must reproduce it.
  const inSample = w => {
    let s = 0;
    for (const r of ctx.rounds) { const p = Float64Array.from(r.moments, row => M7.pFromRow(E, w, row)); s += M7.roundScore(r, p, null).main; }
    return s / ctx.rounds.length;
  };
  result.frozen = frozen; result.frozenNet = frozenNet;
  result.frozenInSample = inSample(frozen); result.frozenNetInSample = inSample(frozenNet);
  result.zeroedFinal = finalFit.zeroed;

  console.log('\n## Frozen weights (lines per unit; evalFitted and M3 next to them)\n');
  const ef = CONFIG.evalFitted, m3 = CONFIG.eval;
  const wRows = [
    ['space: per safe row (straight line)', 1, ef.space.perRow, frozen.space.perRow],
    [`space: extra per row inside the danger zone (M3 last 8, evalFitted last 6, M7 last ${frozen.space.dangerRows})`, m3.space.dangerExtra, ef.space.dangerExtra, frozen.space.dangerExtra],
    ['dirty row (−)', m3.dirtyRow, ef.dirtyRow, frozen.dirtyRow], ['bumpiness per row of step (−)', m3.bumpiness, ef.bumpiness, frozen.bumpiness],
    ['surge per line', m3.surge, ef.surge, frozen.surge], ['B2B active', m3.b2b, ef.b2b, frozen.b2b],
    ['combo per level (cap 6 levels)', m3.combo.perLevel, ef.combo.perLevel, frozen.combo.perLevel],
    ['well row (cap 8)', m3.wellRows.perRow, ef.wellRows.perRow, frozen.wellRows.perRow], ['ready attack', m3.ready, ef.ready, frozen.ready],
    ['pace per line (10 s)', m3.pace.perLine, ef.pace.perLine, frozen.pace.perLine], ['net garbage per line of attack', m3.netGarbage, ef.netGarbage, frozen.netGarbage]
  ];
  if (frozen.speed) wRows.push(['speed: per piece in the last 10 s', '–', '–', frozen.speed.recentPieces], ['speed: per piece per second so far', '–', '–', frozen.speed.pps]);
  console.log('| Feature | M3 | evalFitted | M7 |\n|---|---|---|---|');
  for (const [n, a, b, c] of wRows) console.log(`| ${n} | ${a} | ${b} | ${c} |`);
  if (frozen.confidence) {
    const c = frozen.confidence;
    console.log(`| confidence | – | – | ×${Math.exp(-c.a).toFixed(3)} at the start, ×1 from ${c.fullAtSeconds} s; up to ×${Math.exp(c.b).toFixed(3)} when the player in more danger is at 0 safe rows (zone ${c.dangerRows} rows) |`);
  }
  console.log(`\nWeights set to 0 in the final fit (the data wanted the opposite sign): ${finalFit.zeroed.length ? finalFit.zeroed.join(', ') : 'none'}. Across the folds of the chosen setting: ${zerosText(chosen)}.`);
  console.log(`net garbage baseline (evalM7Net): ${frozenNet.netGarbage} lines per line of attack.`);
  console.log(`In-sample main score of the frozen block over all ${ctx.rounds.length} learning rounds: ${result.frozenInSample.toFixed(9)} (the rehearsal must reproduce it through eval.js); evalM7Net: ${result.frozenNetInSample.toFixed(9)}.`);
  console.log('\n## Frozen config blocks (for evaluator/config.js)\n\nevalM7: ' + JSON.stringify(frozen, null, 2) + ',\nevalM7Net: ' + JSON.stringify(frozenNet, null, 2));
  return finish(result, cands, summary, chosen, passed);
}

// The rest of the report (calibration, time bins, buckets, candidate 4, information-only intervals), then save.
function finish(result, cands, summary, chosen = null, passedAt = null) {
  const show = chosen || cands[result.chosenAt] || cands[cands.length - 1];
  const label = chosen ? `${passedAt} (frozen)` : `${cands.indexOf(show)} (not frozen)`;
  const pc = x => (x === null ? '–' : `${(100 * x).toFixed(1)}%`);
  const sc = ctx.scored.map(ri => ctx.rounds[ri]);
  console.log(`\n## Calibration (out of fold; P of the favoured player against how often they won; rounds weighted equally)\n`);
  const calA = M7.calibration(sc, ctx.scored.map(ri => show.p[ri])), calB = M7.calibration(sc, ctx.scored.map(ri => FITTED.p[ri]));
  console.log(`| Favoured at | ${label}: moments | predicted | won | evalFitted: moments | predicted | won |\n|---|---|---|---|---|---|---|`);
  calA.forEach((b, k) => console.log(`| ${b.from}–${b.to}% | ${b.moments} | ${pc(b.predicted)} | ${pc(b.actual)} | ${calB[k].moments} | ${pc(calB[k].predicted)} | ${pc(calB[k].actual)} |`));

  console.log(`\n## Log loss by time since the round started (out of fold; mean [${K} x dyadic SE])\n`);
  console.log(`| Predictor | ${M7.BINS.map(b => b[0]).join(' | ')} |\n|---|${M7.BINS.map(() => '---|').join('')}`);
  const binCell = (s, b) => { const d = M7.dyadicOf(ctx, s.scores.map(x => x.bins[b])); return d.mean === null ? '–' : `${d.mean.toFixed(3)} [${(d.mean - K * d.se).toFixed(3)}, ${(d.mean + K * d.se).toFixed(3)}]`; };
  for (const [name, s] of [[label, show], ['evalFitted', FITTED], ['M3', M3], ['always 50%', HALF]]) console.log(`| ${name} | ${M7.BINS.map((_, b) => binCell(s, b)).join(' | ')} |`);
  console.log(`| rounds | ${M7.BINS.map((_, b) => FITTED.scores.filter(x => x.bins[b] !== null).length).join(' | ')} |`);

  console.log(`\n## By rank and old-replay bucket (out of fold; cross-validated learning results, **not a test**)\n`);
  console.log(`| Bucket | Rounds | ${label}: main | evalFitted: main | ${label} − evalFitted: main | early − 50% | danger − evalFitted |\n|---|---|---|---|---|---|---|`);
  const names = { 'x+': 'x+', x: 'x', u: 'u', ss: 'ss', strongtop: 'strong/top (older)', as: 'A–S (my 4 + similar-a-s; M6 learning matches not scored)' };
  for (const b of M7.GROUP_ORDER) {
    const keep = ctx.scored.map(ri => ctx.rounds[ri].bucket === b);
    const n = keep.filter(Boolean).length;
    if (!n) { console.log(`| ${names[b]} | 0 | | | | | |`); continue; }
    const sub = (s, key) => s.scores.map((x, i) => (keep[i] ? x[key] : null));
    const one = (s, key) => { const d = M7.dyadicOf(ctx, sub(s, key)); return d.mean === null ? '–' : `${d.mean.toFixed(3)} [${(d.mean - K * d.se).toFixed(3)}, ${(d.mean + K * d.se).toFixed(3)}]`; };
    const pd = (a, bb, key) => { const d = M7.dyadicOf(ctx, a.scores.map((x, i) => (keep[i] && x[key] !== null && bb.scores[i][key] !== null ? x[key] - bb.scores[i][key] : null))); return d.mean === null ? '–' : `${d.mean.toFixed(3)} [${(d.mean - K * d.se).toFixed(3)}, ${(d.mean + K * d.se).toFixed(3)}]`; };
    console.log(`| ${names[b]} | ${n} | ${one(show, 'main')} | ${one(FITTED, 'main')} | ${pd(show, FITTED, 'main')} | ${pd(show, HALF, 'early')} | ${pd(show, FITTED, 'danger')} |`);
  }

  const C4 = summary[7][1], C3 = cands[3];
  const d43 = diff(C4, C3);
  const c4fit = M7.fitM7(ctx, matOf(C4.spec), ctx.all, C4.setting, M7.confidenceRows(ctx, C4.setting.conf).g);
  console.log(`\n## Candidate 4 (scale per rank, report only)\n\nMain ${f4(meanOf(C4.scores))} vs candidate 3 ${f4(meanOf(C3.scores))}: difference ${f4(d43.mean)} ± ${f4(d43.se)} (1 SE). ` +
    `Log scales fitted on all learning rounds (average 0): ${Object.entries(c4fit.rankScale).map(([b, v]) => `${b} ${v.toFixed(3)} (×${Math.exp(v).toFixed(2)})`).join(', ')}.`);

  console.log(`\n## Information only: other intervals for the main-score differences of ${label}\n`);
  console.log('| vs | dyadic (k x SE) | product-weight player resampling | match-level resampling |\n|---|---|---|---|');
  const match = ctx.scored.map(ri => ctx.rounds[ri].mi);
  for (const [name, o] of [['evalFitted', FITTED], ['M3', M3], ['net garbage', summary[2][1]], ['always 50%', HALF]]) {
    const v = show.scores.map((x, i) => x.main - o.scores[i].main);
    const d = M7.dyadicOf(ctx, v), pb = M7.productBootstrap(v, match, ctx.players), mb = M7.matchBootstrap(v, match);
    console.log(`| ${name} | ${f4(d.mean)} [${f4(d.mean - K * d.se)}, ${f4(d.mean + K * d.se)}] | [${f4(pb.lo)}, ${f4(pb.hi)}] | [${f4(mb.lo)}, ${f4(mb.hi)}] |`);
  }
  // Danger-check spread and the margin it implies at the eval test's size (from the CV SE, scaled by round counts).
  const dd = diff(show, FITTED, 'danger');
  const evalRounds = split.files.filter(f => f.side === 'evaltest').reduce((s, f) => s + f.rounds, 0);
  const vals = show.scores.map((x, i) => (x.danger === null || FITTED.scores[i].danger === null ? null : x.danger - FITTED.scores[i].danger)).filter(x => x !== null);
  const sd = Math.sqrt(vals.reduce((s, x) => s + (x - dd.mean) ** 2, 0) / (vals.length - 1));
  const half = K * dd.se * Math.sqrt(dd.rounds / (evalRounds * dd.rounds / nScored));
  console.log(`\nDanger check: spread per round of (${label} − evalFitted) = ${sd.toFixed(3)} over ${dd.rounds} rounds; interval half-width here ±${(K * dd.se).toFixed(4)}; ` +
    `expected at the eval test's size (${evalRounds} rounds, about ${Math.round(evalRounds * dd.rounds / nScored)} with a danger moment) about ±${half.toFixed(4)}.`);

  result.summary = summary.map(([name, s]) => ({ name, setting: s.setting || null, main: meanOf(s.scores) }));
  result.grid3 = [...grid3.values()].map(s => ({ conf: s.setting.conf, main: meanOf(s.scores) }));
  result.chosenScores = show.scores;
  result.chosenName = label;
  result.fixedScores = { evalFitted: FITTED.scores, half: HALF.scores };
  fs.writeFileSync(OUT + '.json', JSON.stringify(Object.assign({ created: new Date().toISOString() }, result), (k, v) => (v === Infinity ? 'Infinity' : v)));
  console.log(`\nFull numbers: replays/m7-fit.json; this report: replays/m7-fit.md. Total time ${sec()}.`);
}

main().catch(e => { console.error(e.stack || e); process.exit(1); });
