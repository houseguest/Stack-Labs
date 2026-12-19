/* M6: scores the frozen model (config.js evalFitted) on one side of the split.
   Usage: node evaluator/test-eval.js learning|final|top [--again]
   - learning: the rehearsal. Same code path, in-sample (the model was fitted on it), no guards, not a test.
   - final, top: the one-time tests. Refused while evaluator/eval.js or evaluator/config.js has uncommitted changes,
     and refused a second time (logged in replays/m6-tests.json) unless --again, which the output then says.
   Compares the frozen model with M3, net garbage (M3 scale) and always 50%: main score (time-averaged log loss),
   early guard (t < 20 s), verdict (pass / fail / inconclusive), then Brier, leader won, time bins, calibration and
   M3's checkpoints. Intervals resample whole groups.
   Saved in replays/: everything printed (m6-test-<side>.md, written even if the run crashes) and the key numbers
   (m6-test-<side>.json). A test run never overwrites an earlier report: a repeat gets m6-test-<side>-run2.* and so on.
   The learning rehearsal overwrites its own files. */
'use strict';
const fs = require('fs');
const util = require('util');
const path = require('path');
const { execFileSync } = require('child_process');
const C = require('./calibrate.js');
const SP = require('./split.js');
const CONFIG = require('./config.js');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, 'replays', 'm6-tests.json');
const FROZEN_FILES = ['evaluator/eval.js', 'evaluator/config.js'];
const GUARD_MARGIN = 0.03;

const side = process.argv[2];
const again = process.argv.includes('--again');
if (!SP.SIDES.includes(side)) {
  console.error('usage: node evaluator/test-eval.js learning|final|top [--again]');
  process.exit(1);
}
if (!CONFIG.evalFitted) {
  console.error('config.js has no evalFitted block: run node evaluator/fit-eval.js and freeze the model first');
  process.exit(1);
}

const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const dirty = git(['status', '--porcelain', '--', ...FROZEN_FILES]).split('\n').filter(Boolean).map(l => l.slice(3));
const commit = git(['rev-parse', 'HEAD']);
const log = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
const guard = C.guardRun({ side, again, dirty, log });
if (!guard.ok) {
  console.error(`Refused: ${guard.reason}.`);
  process.exit(1);
}

// From here on, everything printed is also kept and saved (the guard has passed, so this is a real run).
const OUT_BASE = C.reportBase(path.join(ROOT, 'replays'), side, guard.rehearsal);
const printed = [];
const consoleLog = console.log;
console.log = (...args) => { printed.push(util.format(...args)); consoleLog(...args); };
process.on('exit', () => fs.writeFileSync(OUT_BASE + '.md', printed.join('\n') + '\n'));

const f3 = x => (x === null || x === undefined ? '–' : x.toFixed(3));
const ci = b => `${f3(b.mean)} [${f3(b.lo)}, ${f3(b.hi)}]`;
const pc = x => (x === null ? '–' : `${(100 * x).toFixed(1)}%`);

if (guard.rehearsal) {
  console.log('# REHEARSAL on the learning side: in-sample (the model was fitted on these rounds). Not a test.\n');
} else {
  console.log(`# ${side.toUpperCase()} TEST${guard.repeat ? ' — REPEAT RUN (this set was tested before; see replays/m6-tests.json)' : ''}\n`);
  console.log(`Frozen model from commit ${commit}.\n`);
  log.push({ side, when: new Date().toISOString(), commit, repeat: guard.repeat, verdict: null });
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n'); // logged before scoring, so a crash still counts as a run
}

const split = SP.readSplit();
const models = { fitted: { eval: CONFIG.evalFitted }, m3: CONFIG };
const t0 = Date.now();
const { rounds, skipped } = C.loadRounds(split, side, { models, allowTest: side !== 'learning', checkpoints: true, log: s => console.log('  ' + s) });
const rows = C.rowsOf(rounds);
const groups = rounds.map(r => r.group);
const nR = rounds.length, nG = new Set(groups).size;
console.log(`\n${nR} rounds, ${nG} groups, ${rows.n} moments (${((Date.now() - t0) / 1000).toFixed(0)} s).` +
  (skipped.length ? ` Left out: ${skipped.join(', ')}.` : '') + '\n');

const fromMoments = key => Float64Array.from(rounds.flatMap(r => r.moments.map(mo => mo.p[key])));
const preds = [
  ['frozen model', fromMoments('fitted')], ['M3', fromMoments('m3')],
  ['net garbage', fromMoments('net')], ['always 50%', new Float64Array(rows.n).fill(0.5)]
];
const scores = preds.map(([, p]) => C.roundScores(rows, p, nR));
const [S, M3, NET, HALF] = scores;

console.log('## Scores (mean [95% interval], resampling whole groups)\n');
console.log('| Predictor | Main score | Early (t < 20 s) | Brier | Leader won |\n|---|---|---|---|---|');
preds.forEach(([name], k) => {
  const col = key => ci(C.bootstrap(scores[k].map(x => x[key]), groups));
  console.log(`| ${name} | ${col('main')} | ${col('early')} | ${col('brier')} | ${col('leader')} |`);
});

const diffs = { m3: C.pairedDiff(S, M3, 'main', groups), net: C.pairedDiff(S, NET, 'main', groups), half: C.pairedDiff(S, HALF, 'main', groups) };
const early = C.pairedDiff(S, HALF, 'early', groups);
const v = C.verdict({ diffs, early }, GUARD_MARGIN);
console.log('\n## Checks (paired differences, frozen model − other; below 0 = the frozen model is better)\n');
console.log('| Check | Difference [95% interval] |\n|---|---|');
console.log(`| main score vs M3 | ${ci(diffs.m3)} |`);
console.log(`| main score vs net garbage | ${ci(diffs.net)} |`);
console.log(`| main score vs always 50% | ${ci(diffs.half)} |`);
console.log(`| early guard: early log loss vs always 50% (top must be < +${GUARD_MARGIN}) | ${ci(early)} |`);
console.log(`\n**Verdict: ${v.verdict.toUpperCase()}**: ${v.reason}.${guard.rehearsal ? ' (Rehearsal: in-sample, so this verdict means nothing yet.)' : ''}`);
console.log(`With ${nG} groups, intervals from resampling groups are probably a little too narrow.`);

console.log('\n## Log loss by time since the round started (mean [95% interval])\n');
console.log(`| Predictor | ${C.BINS.map(b => b[0]).join(' | ')} |\n|---|${C.BINS.map(() => '---|').join('')}`);
preds.forEach(([name], k) => console.log(`| ${name} | ${C.BINS.map((_, b) => ci(C.bootstrap(scores[k].map(x => x.bins[b]), groups))).join(' | ')} |`));
console.log(`| rounds | ${C.BINS.map((_, b) => S.filter(x => x.bins[b] !== null).length).join(' | ')} |`);

console.log('\n## Calibration (P of the favoured player against how often they won, rounds weighted equally)\n');
const calS = C.calibration(rows, preds[0][1]), calM = C.calibration(rows, preds[1][1]);
console.log('| Favoured at | frozen: moments | predicted | won | M3: moments | predicted | won |\n|---|---|---|---|---|---|---|');
calS.forEach((b, k) => console.log(`| ${b.from}–${b.to}% | ${b.moments} | ${pc(b.predicted)} | ${pc(b.actual)} | ${calM[k].moments} | ${pc(calM[k].predicted)} | ${pc(calM[k].actual)} |`));

console.log("\n## M3's checkpoints (for comparison with M3's report only; they pick moments by the round's length)\n");
const CPS = ['25%', '50%', '75%', '3 s before'];
console.log('| Checkpoint | Predictor | Log loss | Brier | Leader won |\n|---|---|---|---|---|');
CPS.forEach((cp, c) => {
  for (const [name, key] of [['frozen model', 'fitted'], ['M3', 'm3'], ['net garbage', 'net'], ['always 50%', null]]) {
    const pw = rounds.map(r => { const p0 = key ? r.checkpoints[c][key] : 0.5; return r.winner === 0 ? p0 : 1 - p0; });
    const col = f => ci(C.bootstrap(pw.map(f), groups));
    console.log(`| ${name === 'frozen model' ? cp : ''} | ${name} | ${col(p => -Math.log(Math.min(1 - 1e-6, Math.max(1e-6, p))))} | ${col(p => (1 - p) ** 2)} | ${col(p => (p > 0.5 ? 1 : p === 0.5 ? 0.5 : 0))} |`);
  }
});

const mainFrozen = S.reduce((t, x) => t + x.main, 0) / nR;
if (guard.rehearsal) {
  const fitFile = path.join(ROOT, 'replays', 'm6-fit.json');
  if (fs.existsSync(fitFile)) {
    const fit = JSON.parse(fs.readFileSync(fitFile, 'utf8'));
    const want = fit.frozenInSample;
    if (fit.moments !== rows.n) {
      // The learning moments changed after the fit (for example the end-time fix added one), so the scores can't match exactly.
      console.log(`\nRehearsal consistency: not comparable: fit-eval.js scored ${fit.moments} moments, this run has ${rows.n} (main score ${mainFrozen.toFixed(9)} vs ${want.toFixed(9)} at the fit).`);
    } else {
      const ok = Math.abs(want - mainFrozen) < 1e-9;
      console.log(`\nRehearsal consistency: main score through eval.js ${mainFrozen.toFixed(9)}, fit-eval.js's in-sample score ${want.toFixed(9)}: ${ok ? 'match' : 'MISMATCH'}.`);
      if (!ok) process.exitCode = 1;
    }
  }
}

fs.writeFileSync(OUT_BASE + '.json', JSON.stringify({
  side, rehearsal: guard.rehearsal, repeat: guard.repeat, commit, when: new Date().toISOString(), rounds: nR, groups: nG,
  main: preds.map(([name], k) => ({ name, ...C.bootstrap(scores[k].map(x => x.main), groups) })), diffs, early, verdict: v
}, null, 2));
if (!guard.rehearsal) {
  log[log.length - 1].verdict = v.verdict;
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n');
}
console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
