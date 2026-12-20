/* M7: scores the frozen model (config.js evalM7) on one side of the M7 split.
   Usage: node evaluator/test-m7.js learning|evaltest [--again]
   - learning: the rehearsal. The same code path, in-sample (the model was fitted on it), no guards, not a test.
   - evaltest: the one-time test. Refused while eval.js, config.js, m7.js, split-m7.js or this file has uncommitted
     changes, and refused a second time (logged in replays/m7-tests.json) unless --again, which the output then says.
     A crash is recorded in the log and the report (verdict 'error', and whether any score had been shown). If no
     score was shown, the bug may be fixed (and committed) and the test run again with --again, and that report says
     it's a re-run after such a crash; once any score was shown, the run counts.
   Rows are rebuilt from the replays and every model is scored through eval.js evaluate() on no-peeking positions.
   Compares evalM7 with evalFitted, M3, net garbage (evalM7Net) and always 50%: main score, early guard, danger check,
   verdict; then the 3 s checkpoint, each rank, calibration, time bins, Brier, leader won, M3's checkpoints and the
   information-only intervals. Intervals = mean +- K_INTERVAL x dyadic SE.
   Saved in replays/: everything printed (m7-test-<side>.md) and the key numbers (m7-test-<side>.json). A test run
   never overwrites an earlier report (-run2, -run3, ...). The rehearsal overwrites its own files. */
'use strict';
const fs = require('fs');
const util = require('util');
const path = require('path');
const { execFileSync } = require('child_process');
const C = require('./calibrate.js');
const M7 = require('./m7.js');
const S7 = require('./split-m7.js');
const CONFIG = require('./config.js');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, 'replays', 'm7-tests.json');
const FROZEN_FILES = ['evaluator/eval.js', 'evaluator/config.js', 'evaluator/m7.js', 'evaluator/split-m7.js', 'evaluator/test-m7.js'];
const SIDES = ['learning', 'evaltest'];
const K = M7.K_INTERVAL;

// Where a report goes: replays/m7-test-<side>, or -run2, -run3, ... so a test report is never overwritten.
function reportBase(dir, side, rehearsal) {
  const base = path.join(dir, `m7-test-${side}`);
  if (rehearsal) return base;
  let name = base;
  for (let k = 2; fs.existsSync(name + '.json') || fs.existsSync(name + '.md'); k++) name = `${base}-run${k}`;
  return name;
}

// Uncommitted frozen files from `git status --porcelain` ("XY path" per line; X may be a space, so the output isn't
// trimmed). Untracked files count, whatever the local git config says.
const STATUS_ARGS = ['status', '--porcelain', '--untracked-files=all', '--', ...FROZEN_FILES];
const dirtyFiles = out => out.split(/\r?\n/).filter(Boolean).map(l => l.slice(3));

// Earlier test runs of this side: null (none), 'after-crash' (every one crashed before any score was shown, so the
// test may be run again) or 'repeat'.
function earlierRuns(log, side) {
  const before = log.filter(e => e.side === side);
  if (!before.length) return null;
  return before.every(e => e.verdict === 'error' && e.scoresShown === false) ? 'after-crash' : 'repeat';
}

// A test run crashed after it was logged: the last log entry and <outBase>.json record the error, whether any score
// had been shown and the verdict if it had been reached. Returns the rule that applies.
function recordCrash({ log, logFile, outBase, side, commit, error, scoresShown, verdictShown = null }) {
  const message = String((error && error.message) || error);
  Object.assign(log[log.length - 1], { verdict: 'error', error: message, scoresShown, verdictShown });
  fs.writeFileSync(logFile, JSON.stringify(log, null, 2) + '\n');
  fs.writeFileSync(outBase + '.json', JSON.stringify({ side, rehearsal: false, commit, when: new Date().toISOString(), verdict: 'error', error: message, scoresShown, verdictShown }, null, 2));
  return scoresShown
    ? 'A score was shown before the crash, so this run counts.'
    : 'No score was shown before the crash: the bug may be fixed (and committed) and the test run again with --again; that report will say it is a re-run after this crash.';
}

// Rows and every model's P(player 0) for one match file, through eval.js evaluate() on positionAtFrame.
function matchThroughEval(filePath, models) {
  const TT = require('./adapters/ttrm.js');
  const T = require('./timeline.js');
  const E = require('./eval.js');
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rounds = [], skipped = [];
  TT.readReplay(json).rounds.forEach((_, r) => {
    const tl = TT.rebuildRound(json, r).timeline;
    const why = C.usable(tl);
    if (why) { skipped.push(`round ${r + 1} (${why})`); return; }
    const len = T.endOf(tl, 1 - tl.winner).frame;
    const at = frame => {
      const pos = E.positionAtFrame(tl, frame, CONFIG);
      const p = {};
      let raw = null;
      for (const [name, w] of Object.entries(models)) {
        const e = E.evaluate(pos, { eval: w });
        p[name] = e.p[0];
        if (!raw) raw = e.players;
      }
      return { row: [frame / 60].concat(...raw.map(M7.rawOf)), p };
    };
    const moments = [];
    for (let fr = 60; fr < len; fr += 60) moments.push(at(fr));
    const cps = [Math.floor(len * 0.25), Math.floor(len * 0.5), Math.floor(len * 0.75), Math.max(0, len - 180)].map(fr => at(fr).p);
    rounds.push({ winner: tl.winner, moments: moments.map(m => m.row), p: moments.map(m => m.p), checkpoints: cps });
  });
  return { rounds, skipped };
}

function main() {
  const side = process.argv[2];
  const again = process.argv.includes('--again');
  if (!SIDES.includes(side)) { console.error('usage: node evaluator/test-m7.js learning|evaltest [--again]'); process.exit(1); }
  if (!CONFIG.evalM7 || !CONFIG.evalM7Net) { console.error('config.js has no evalM7 / evalM7Net block: run node evaluator/fit-m7.js and freeze the model first'); process.exit(1); }
  const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const dirty = dirtyFiles(git(STATUS_ARGS));
  const commit = git(['rev-parse', 'HEAD']).trim();
  const log = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
  const guard = C.guardRun({ side, again, dirty, log });
  if (!guard.ok) { console.error(`Refused: ${guard.reason}.`); process.exit(1); }
  const earlier = guard.rehearsal ? null : earlierRuns(log, side);

  const OUT_BASE = reportBase(path.join(ROOT, 'replays'), side, guard.rehearsal);
  const printed = [];
  const consoleLog = console.log;
  console.log = (...args) => { printed.push(util.format(...args)); consoleLog(...args); };
  process.on('exit', () => fs.writeFileSync(OUT_BASE + '.md', printed.join('\n') + '\n'));

  if (guard.rehearsal) console.log('# REHEARSAL on the learning side: in-sample (the model was fitted on these rounds). Not a test.\n');
  else {
    const note = earlier === 'after-crash' ? ' — RE-RUN after a crash before any score was shown (see replays/m7-tests.json)'
      : earlier === 'repeat' ? ' — REPEAT RUN (this set was tested before; see replays/m7-tests.json)' : '';
    console.log(`# EVAL TEST${note}\n`);
    console.log(`Frozen model from commit ${commit}.\n`);
    log.push({ side, when: new Date().toISOString(), commit, repeat: guard.repeat, rerunAfterCrash: earlier === 'after-crash', verdict: null });
    fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n'); // logged before scoring, so a crash still counts as a run
  }

  // A crash in a test run is written into the report and the log, with whether any score had been shown.
  const state = { scoresShown: false, verdict: null };
  try {
    scoreSide(side, guard, commit, OUT_BASE, log, state);
  } catch (e) {
    if (guard.rehearsal) throw e;
    console.log(`\n**CRASHED${state.scoresShown ? '' : ' before any score was shown'}:**\n\n${e.stack || e}\n`);
    console.log(recordCrash({ log, logFile: LOG, outBase: OUT_BASE, side, commit, error: e, scoresShown: state.scoresShown, verdictShown: state.verdict }));
    process.exitCode = 1;
  }
}

// Rebuilds and scores one side, prints the report and saves it. state.scoresShown and state.verdict say how far it
// got, for the crash record.
function scoreSide(side, guard, commit, OUT_BASE, log, state) {
  const f3 = x => (x === null || x === undefined ? '–' : x.toFixed(3));
  const f4 = x => (x === null || x === undefined ? '–' : x.toFixed(4));
  const pc = x => (x === null ? '–' : `${(100 * x).toFixed(1)}%`);
  const split = S7.readSplitM7();
  const files = side === 'learning' ? S7.m7Files(split, 'learning') : S7.m7Files(split, 'evaltest', { evalTest: true });
  const models = { m7: CONFIG.evalM7, fitted: CONFIG.evalFitted, m3: CONFIG.eval, net: CONFIG.evalM7Net };
  const t0 = Date.now();
  const rounds = [], players = [], skipped = [];
  files.forEach((f, k) => {
    console.log(`  opened ${f.folder === 'older' ? 'an older' : 'a ' + f.folder} file, ${side} match ${k + 1} of ${files.length}`);
    const r = matchThroughEval(f.path, models);
    players.push(f.players);
    r.skipped.forEach(s => skipped.push(`${side} match ${k + 1} ${s}`));
    r.rounds.forEach(x => rounds.push(Object.assign({ mi: k, bucket: f.bucket }, x)));
  });
  const nR = rounds.length;
  console.log(`\n${nR} rounds, ${files.length} matches, ${new Set(players.flat()).size} players, ${rounds.reduce((s, r) => s + r.moments.length, 0)} moments (${((Date.now() - t0) / 1000).toFixed(0)} s).` +
    (skipped.length ? ` Left out: ${skipped.join(', ')}.` : '') + '\n');

  const names = [['M7 (frozen)', 'm7'], ['evalFitted', 'fitted'], ['M3', 'm3'], ['net garbage (evalM7Net)', 'net'], ['always 50%', null]];
  const scores = names.map(([, key]) => rounds.map(r => M7.roundScore(r, r.p.map(p => (key ? p[key] : 0.5)), key ? r.checkpoints[3][key] : 0.5)));
  const [S, FIT, M3S, NET, HALF] = scores;
  const match = rounds.map(r => r.mi);
  const dy = vals => M7.dyadic(vals, match, players);
  const ci = d => (d.mean === null ? '–' : `${f3(d.mean)} [${f3(d.mean - K * d.se)}, ${f3(d.mean + K * d.se)}]`);
  const pair = (a, b, key) => dy(a.map((x, i) => (x[key] === null || b[i][key] === null ? null : x[key] - b[i][key])));
  const iv = d => Object.assign({}, d, { lo: d.mean - K * d.se, hi: d.mean + K * d.se });

  state.scoresShown = true;
  console.log(`## Scores (mean [${K} x dyadic SE interval])\n`);
  console.log('| Predictor | Main | Early (t < 20 s) | Danger (≤ 6 safe rows) | Brier | Leader won |\n|---|---|---|---|---|---|');
  names.forEach(([name], k) => console.log(`| ${name} | ${ci(dy(scores[k].map(x => x.main)))} | ${ci(dy(scores[k].map(x => x.early)))} | ${ci(dy(scores[k].map(x => x.danger)))} | ${ci(dy(scores[k].map(x => x.brier)))} | ${ci(dy(scores[k].map(x => x.leader)))} |`));
  console.log(`\nRounds with an early moment: ${S.filter(x => x.early !== null).length}; with a danger moment: ${S.filter(x => x.danger !== null).length}.`);

  const diffs = { fitted: iv(pair(S, FIT, 'main')), m3: iv(pair(S, M3S, 'main')), net: iv(pair(S, NET, 'main')), half: iv(pair(S, HALF, 'main')) };
  const early = iv(pair(S, HALF, 'early')), danger = iv(pair(S, FIT, 'danger'));
  const v = M7.verdictM7({ diffs, early, danger });
  state.verdict = v.verdict;
  const civ = d => `${f4(d.mean)} [${f4(d.lo)}, ${f4(d.hi)}]`;
  console.log('\n## Checks (paired differences, M7 − other; below 0 = M7 is better)\n');
  console.log('| Check | Difference [interval] |\n|---|---|');
  console.log(`| main score vs evalFitted | ${civ(diffs.fitted)} |\n| main score vs M3 | ${civ(diffs.m3)} |\n| main score vs net garbage | ${civ(diffs.net)} |\n| main score vs always 50% | ${civ(diffs.half)} |`);
  console.log(`| early guard: early log loss vs always 50% (top must be < +${M7.EARLY_MARGIN}) | ${civ(early)} |`);
  console.log(`| danger check: danger log loss vs evalFitted (top must be < +${M7.DANGER_MARGIN}) | ${civ(danger)} |`);
  console.log(`\n**Verdict: ${v.verdict.toUpperCase()}**: ${v.reason}.${guard.rehearsal ? ' (Rehearsal: in-sample, so this verdict means nothing.)' : ''}`);

  console.log('\n## Reported, not part of the verdict\n');
  console.log(`3 s before the end (picks moments with hindsight): ${names.map(([name], k) => `${name} ${ci(dy(scores[k].map(x => x.late)))}`).join('; ')}.`);
  console.log(`\nBy rank (main; M7 − evalFitted main, early − 50%, danger − evalFitted):\n`);
  console.log('| Bucket | Rounds | M7 main | M7 − evalFitted | early − 50% | danger − evalFitted |\n|---|---|---|---|---|---|');
  for (const b of M7.GROUP_ORDER) {
    const keep = rounds.map(r => r.bucket === b);
    if (!keep.some(Boolean)) continue;
    const sub = (a, key) => a.map((x, i) => (keep[i] ? x[key] : null));
    const pd = (a, bb, key) => dy(a.map((x, i) => (keep[i] && x[key] !== null && bb[i][key] !== null ? x[key] - bb[i][key] : null)));
    console.log(`| ${b} | ${keep.filter(Boolean).length} | ${ci(dy(sub(S, 'main')))} | ${ci(pd(S, FIT, 'main'))} | ${ci(pd(S, HALF, 'early'))} | ${ci(pd(S, FIT, 'danger'))} |`);
  }
  console.log(`\nLog loss by time since the round started:\n\n| Predictor | ${M7.BINS.map(b => b[0]).join(' | ')} |\n|---|${M7.BINS.map(() => '---|').join('')}`);
  names.forEach(([name], k) => console.log(`| ${name} | ${M7.BINS.map((_, b) => ci(dy(scores[k].map(x => x.bins[b])))).join(' | ')} |`));
  console.log(`| rounds | ${M7.BINS.map((_, b) => S.filter(x => x.bins[b] !== null).length).join(' | ')} |`);
  const calS = M7.calibration(rounds, rounds.map(r => r.p.map(p => p.m7))), calF = M7.calibration(rounds, rounds.map(r => r.p.map(p => p.fitted)));
  console.log('\nCalibration (P of the favoured player against how often they won; rounds weighted equally):\n\n| Favoured at | M7: moments | predicted | won | evalFitted: moments | predicted | won |\n|---|---|---|---|---|---|---|');
  calS.forEach((b, k) => console.log(`| ${b.from}–${b.to}% | ${b.moments} | ${pc(b.predicted)} | ${pc(b.actual)} | ${calF[k].moments} | ${pc(calF[k].predicted)} | ${pc(calF[k].actual)} |`));
  console.log("\nM3's checkpoints (log loss; they pick moments by the round's length):\n\n| Checkpoint | " + names.map(n => n[0]).join(' | ') + ' |\n|---|' + names.map(() => '---|').join(''));
  ['25%', '50%', '75%', '3 s before'].forEach((cp, c) => console.log(`| ${cp} | ${names.map(([, key]) => ci(dy(rounds.map(r => M7.llOf(r.winner === 0 ? (key ? r.checkpoints[c][key] : 0.5) : 1 - (key ? r.checkpoints[c][key] : 0.5)))))).join(' | ')} |`));
  console.log('\nInformation only, main-score differences: product-weight player resampling and match-level resampling intervals:\n');
  for (const [name, o] of [['evalFitted', FIT], ['M3', M3S], ['net garbage', NET], ['always 50%', HALF]]) {
    const vals = S.map((x, i) => x.main - o[i].main);
    const pb = M7.productBootstrap(vals, match, players), mb = M7.matchBootstrap(vals, match);
    console.log(`- vs ${name}: product-weight [${f4(pb.lo)}, ${f4(pb.hi)}], match-level [${f4(mb.lo)}, ${f4(mb.hi)}]`);
  }

  const mainM7 = S.reduce((t, x) => t + x.main, 0) / nR;
  if (guard.rehearsal) {
    const fitFile = path.join(ROOT, 'replays', 'm7-fit.json');
    if (fs.existsSync(fitFile)) {
      const fit = JSON.parse(fs.readFileSync(fitFile, 'utf8'));
      const ok = fit.rounds === nR && Math.abs(fit.frozenInSample - mainM7) < 1e-9;
      console.log(`\nRehearsal consistency: main score through eval.js ${mainM7.toFixed(9)} over ${nR} rounds; fit-m7.js's in-sample score ${Number(fit.frozenInSample).toFixed(9)} over ${fit.rounds} rounds: ${ok ? 'match' : 'MISMATCH'}.`);
      if (!ok) process.exitCode = 1;
    }
  }
  fs.writeFileSync(OUT_BASE + '.json', JSON.stringify({ side, rehearsal: guard.rehearsal, repeat: guard.repeat, commit, when: new Date().toISOString(), k: K, rounds: nR, diffs, early, danger, verdict: v, mainM7 }, null, 2));
  if (!guard.rehearsal) { log[log.length - 1].verdict = v.verdict; fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n'); }
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
}

if (require.main === module) main();
module.exports = { reportBase, matchThroughEval, FROZEN_FILES, STATUS_ARGS, dirtyFiles, earlierRuns, recordCrash };
