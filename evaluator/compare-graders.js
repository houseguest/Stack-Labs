/* Compares the grader fixes. Node only.
   Usage:
     node evaluator/compare-graders.js dev  [--workers N] [--methods a,b,...]   development numbers (repeatable)
     node evaluator/compare-graders.js test [--workers N] [--again]             the one-time test on the strong test side
     node evaluator/compare-graders.js report dev|test                          reprint from saved results

   Methods in the test: the current grader, S3, L-short and Two judges;
   dev runs the S3, L-short and Two judges at depth 1 and 2 and picks the depth. The other fixes were dropped
   after development (they missed the loss-size limit).
   dev: a seeded sample of 240 placements after 20 s from the fitting side of the strong split and 240 from the 6
   matches of the M4 learning run. The model (L) uses, on a fitting-side placement, the cross-validation model that
   didn't see that placement's group; on learning placements, the frozen model. Results: replays/m4-fix-dev/.
   test: a seeded sample of 1,000 placements after 20 s from the strong test side, every method, and every listed
   move gets each method's full value (no screening). Refused while any grading file has uncommitted changes, and
   after a finished run (logged in replays/m4-fix-tests.json) unless --again (then reported as a repeat). Results:
   replays/m4-fix-test/. Prints the measures, the intervals and the decision rule.

   Measures per method (graded placements only): the played move in the method's top 1 / 3 / 5 (gradePlacement's
   playedRank); dirty suggestions (the suggestion adds a dirty row while a searched move within 0.02 adds none), next
   to the players' own rate; non-T spin clears in suggested lines, next to the players' own rate; flag rate
   (Inaccuracy or worse); time; optimism = the played move's value minus the eval (fitted) for the mover right after
   their 5th placement counting this one (left out when the round ends first); the share of losses above the win
   chance before the move. Reports name matches by side and number, never by name or ID. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const ROOT = path.join(__dirname, '..');
const METHODS = {
  current: {},
  S1: { opponentActs: true },
  S2: { noNonTSpin: true },
  'S3-1': { depth: 1 },
  'S3-2': { depth: 2 },
  S4: { opponentActs: true, noNonTSpin: true },
  L: { plausible: 0.9 },
  'L+S1': { plausible: 0.9, opponentActs: true },
  'L-short-1': { plausible: 0.9, depth: 1 },
  'L-short-2': { plausible: 0.9, depth: 2 },
  'TwoJ-1': { twoJudges: true, depth: 1 },
  'TwoJ-2': { twoJudges: true, depth: 2 }
};
// Dropped before the test: S1, S2, S4, L and L+S1 (5-placement methods that missed the loss-size limit in development).
// The test compares the current grader, S3, L-short and Two judges; their depth (1 or 2) is picked on development data.
const DEV_METHODS = ['current', 'S3-1', 'S3-2', 'L-short-1', 'L-short-2', 'TwoJ-1', 'TwoJ-2'];
const SIMPLE = ['S3-1', 'S3-2'];
const modelMethod = m => !!(METHODS[m].plausible || METHODS[m].twoJudges);
const DEV = { salt: 'stack-lab-m4-fix-dev-1', perSide: 240 };
const TEST = { salt: 'stack-lab-m4-fix-test-1', n: 1000 };
const LOG = path.join(ROOT, 'replays', 'm4-fix-tests.json');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const isNonTSpinClear = s => s.piece !== 'T' && s.spin && s.lines > 0;

// ---- Worker ----
if (!isMainThread) {
  const G = require('./grade.js');
  const CONFIG = require('./config.js');
  let fileKey = null, json = null, prepKey = null, prep = null;
  parentPort.on('message', task => {
    try {
      if (task.file !== fileKey) { fileKey = task.file; json = JSON.parse(fs.readFileSync(task.file, 'utf8')); prepKey = null; }
      if (prepKey !== task.round) { prepKey = task.round; prep = G.prepareRound(json, task.round); }
      // Every method is the old grader plus its switches, as in the one-time test (Two judges is now the default).
      const grading = Object.assign({}, CONFIG.gradingOld, task.switches);
      const t0 = Date.now();
      const r = G.gradeAt(prep, task.i, { grading, policy: task.policy || undefined });
      const ms = Date.now() - t0;
      const out = { state: r.state, ms };
      if (r.played) {
        Object.assign(out, { loss: r.loss, grade: r.grade, pBefore: r.pBefore, playedValue: r.played.value, bestValue: r.best.value,
          playedRank: r.playedRank, playedTies: r.playedTies, bothRank: r.bothRank, bothTies: r.bothTies, dirty: r.dirty, searched: r.searched, plausible: r.plausible,
          bestNonTSpin: r.best.line.some(isNonTSpinClear) });
      }
      parentPort.postMessage({ id: task.id, out });
    } catch (e) { parentPort.postMessage({ id: task.id, error: e.stack || String(e) }); }
  });
  return;
}

const G = require('./grade.js');
const E = require('./eval.js');
const TT = require('./adapters/ttrm.js');
const SS = require('./split-strong.js');
const CG = require('./check-grades.js');
const CONFIG = require('./config.js');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const sum = a => a.reduce((x, y) => x + y, 0);
const mean = a => (a.length ? sum(a) / a.length : NaN);

// Placements after 20 s that are compared (not a topped-out player's last placement), with the facts the report needs
// from the real game: the eval after the mover's 5th placement, and whether the played move was a non-T spin clear.
function eligible(file, json, r) {
  const tl = TT.rebuildRound(json, r).timeline;
  const early = CONFIG.grading.earlySeconds * 1000;
  const lastOf = [0, 1].map(p => { let l = -1; tl.placements.forEach((x, i) => { if (x.player === p) l = i; }); return l; });
  const out = [];
  tl.placements.forEach((rec, i) => {
    if (rec.t < early) return;
    const end = tl.players[rec.player].end;
    if (i === lastOf[rec.player] && end && (end.reason === 'topout' || end.reason === 'garbage')) return;
    let seen = 0, j = -1;
    for (let k = i; k < tl.placements.length; k++) if (tl.placements[k].player === rec.player && ++seen === 5) { j = k; break; }
    const pAfter5 = j >= 0 ? E.evaluate(E.positionAfter(tl, j, G.EVAL_CFG), G.EVAL_CFG).p[rec.player] : null;
    out.push({ file, round: r, i, player: rec.player, pAfter5, playedNonTSpin: !!(rec.spin && rec.piece !== 'T' && rec.lines > 0) });
  });
  return out;
}

function sampleFrom(files, salt, n, sideName) {
  const pool = [];
  files.forEach((f, fi) => {
    const json = readJson(f.path);
    json.replay.rounds.forEach((_, r) => { for (const e of eligible(f.path, json, r)) pool.push(Object.assign(e, { side: sideName, match: fi + 1, group: f.group })); });
  });
  return pool.sort((a, b) => (sha(`${salt}|${a.side}|${a.match}|${a.round}|${a.i}`) < sha(`${salt}|${b.side}|${b.match}|${b.round}|${b.i}`) ? -1 : 1)).slice(0, n);
}

async function runAll(items, methods, { workers, policyFor, switchesFor, tag }) {
  const tasks = [];
  for (const m of methods) for (const it of items) tasks.push({ file: it.file, round: it.round, i: it.i, method: m, switches: switchesFor(m), policy: modelMethod(m) ? policyFor(it) : null, item: it });
  // Same round together, so each worker rebuilds few rounds.
  tasks.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.round - b.round || a.i - b.i));
  tasks.forEach((t, id) => { t.id = id; });
  const results = new Array(tasks.length);
  const t0 = Date.now();
  let done = 0, next = 0, last = 0;
  await new Promise((resolve, reject) => {
    const pool = [];
    const feed = w => { if (next < tasks.length) { const t = tasks[next++]; w.postMessage({ id: t.id, file: t.file, round: t.round, i: t.i, switches: t.switches, policy: t.policy }); } };
    if (!tasks.length) return resolve();
    for (let k = 0; k < Math.min(workers, tasks.length); k++) {
      const w = new Worker(__filename);
      w.on('message', msg => {
        if (msg.error) { pool.forEach(x => x.terminate()); return reject(new Error(msg.error)); }
        results[msg.id] = msg.out;
        if (++done === tasks.length) { pool.forEach(x => x.terminate()); return resolve(); }
        if (Date.now() - last > 30000) { last = Date.now(); const el = (Date.now() - t0) / 1000; console.log(`[${tag}] ${done}/${tasks.length} gradings, ${el.toFixed(0)} s, about ${(el * (tasks.length - done) / done).toFixed(0)} s left`); }
        feed(w);
      });
      w.on('error', reject);
      pool.push(w);
      feed(w);
    }
  });
  const byMethod = {};
  tasks.forEach((t, k) => { (byMethod[t.method] = byMethod[t.method] || []).push(Object.assign({ side: t.item.side, match: t.item.match, round: t.round, i: t.i, player: t.item.player,
    pAfter5: t.item.pAfter5, playedNonTSpin: t.item.playedNonTSpin, group: t.item.group }, results[k])); });
  return byMethod;
}

// ---- Measures ----
// Credit for "the played move is in the top k" with ties broken at random: rank = moves strictly ahead + 1, ties =
// other moves level with it; a k-way tie for the last place counts its share.
const topCredit = (rank, ties, k) => Math.max(0, Math.min(1, (k - rank + 1) / (ties + 1)));
function measures(rows) {
  const g = rows.filter(r => r.state === 'graded');
  const frac = f => (g.length ? g.filter(f).length / g.length : NaN);
  const credit = k => (g.length ? sum(g.map(r => topCredit(r.playedRank, r.playedTies, k))) / g.length : NaN);
  const opt = g.filter(r => r.pAfter5 !== null);
  return {
    n: rows.length, graded: g.length,
    top1: credit(1), top3: credit(3), top5: credit(5),
    dirty: frac(r => r.dirty.bestCleanNear02), playersDirty: frac(r => r.dirty.playedCleanNear02),
    nonT: frac(r => r.bestNonTSpin), playersNonT: frac(r => r.playedNonTSpin),
    flag: frac(r => ['Inaccuracy', 'Mistake', 'Blunder'].includes(r.grade)), meanLoss: mean(g.map(r => r.loss)),
    optimism: mean(opt.map(r => r.playedValue - r.pAfter5)), optimismN: opt.length,
    lossAbove: frac(r => r.loss > r.pBefore), ms: mean(rows.map(r => r.ms)),
    noComplaint: g.length && g[0].bothRank !== undefined ? sum(g.map(r => topCredit(r.bothRank, r.bothTies, 1))) / g.length : NaN,
    inaccuracy: frac(r => r.grade === 'Inaccuracy'), mistake: frac(r => r.grade === 'Mistake'), blunder: frac(r => r.grade === 'Blunder')
  };
}
const pc = x => (Number.isNaN(x) ? '–' : (100 * x).toFixed(1) + '%');
const f3 = x => (Number.isNaN(x) ? '–' : (x >= 0 ? '+' : '') + x.toFixed(3));

// The loss-size limits: at most half the current grader's, or 0.01 / 0.5% when that is already small.
function lossSizeOk(m, cur) {
  const optLimit = Math.abs(cur.optimism) <= 0.01 ? 0.01 : 0.5 * Math.abs(cur.optimism);
  const aboveLimit = cur.lossAbove <= 0.005 ? 0.005 : 0.5 * cur.lossAbove;
  return { optimism: Math.abs(m.optimism) <= optLimit, lossAbove: m.lossAbove <= aboveLimit, optLimit, aboveLimit };
}

function table(log, title, byMethod, methods, side) {
  log(`\n### ${title}\n`);
  log('| Method | Graded | Top 1 / 3 / 5 | Dirty suggestions (players) | Non-T spin clear in suggested line (players) | Flagged | Mean loss | Optimism (n) | Loss above win chance | Time per placement |');
  log('|---|---|---|---|---|---|---|---|---|---|');
  const out = {};
  for (const m of methods) {
    if (!byMethod[m]) continue;
    const rows = side ? byMethod[m].filter(r => r.side === side) : byMethod[m];
    const x = measures(rows);
    out[m] = x;
    log(`| ${m} | ${x.graded} of ${x.n} | ${pc(x.top1)} / ${pc(x.top3)} / ${pc(x.top5)} | ${pc(x.dirty)} (${pc(x.playersDirty)}) | ${pc(x.nonT)} (${pc(x.playersNonT)}) | ${pc(x.flag)} | ${x.meanLoss.toFixed(3)} | ${f3(x.optimism)} (${x.optimismN}) | ${pc(x.lossAbove)} | ${(x.ms / 1000).toFixed(2)} s |`);
  }
  log('\n| Method | Inaccuracy | Mistake | Blunder |\n|---|---|---|---|');
  for (const m of methods) if (out[m]) log(`| ${m} | ${pc(out[m].inaccuracy)} | ${pc(out[m].mistake)} | ${pc(out[m].blunder)} |`);
  for (const m of methods) if (out[m] && !Number.isNaN(out[m].noComplaint)) log(`
${m} no complaint rate (no move beats the played move on both judges; not the top-1 measure): ${pc(out[m].noComplaint)}`);
  if (out.current) {
    log('\nLoss-size limits against the current grader on this sample (informative here, binding only on the test):');
    for (const m of methods) if (out[m] && m !== 'current') { const ok = lossSizeOk(out[m], out.current); log(`- ${m}: optimism ${ok.optimism ? 'within' : 'outside'} ±${ok.optLimit.toFixed(3)}, loss above win chance ${ok.lossAbove ? 'within' : 'outside'} ${pc(ok.aboveLimit)}`); }
  }
  return out;
}

function reporter() { const lines = []; return { log: s => { lines.push(s); console.log(s); }, text: () => lines.join('\n') + '\n' }; }

// ---- dev ----
function devItems() {
  const split = SS.readStrongSplit();
  const fit = SS.strongFiles(split, 'fit');
  const learnDir = path.join(ROOT, 'replays', 'm4-runs', 'learning');
  const learn = fs.readdirSync(learnDir).filter(f => /^match-\d+\.json$/.test(f)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)))
    .map(f => ({ path: path.join(ROOT, 'replays', readJson(path.join(learnDir, f)).file), group: null }));
  return sampleFrom(fit, DEV.salt, DEV.perSide, 'strong fit').concat(sampleFrom(learn, DEV.salt, DEV.perSide, 'learning'));
}

function policyLoader() {
  const file = path.join(ROOT, 'replays', 'm4-policy', 'policy.json');
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

async function dev(argv) {
  const k = argv.indexOf('--workers');
  const workers = k >= 0 ? Number(argv[k + 1]) : 8;
  const km = argv.indexOf('--methods');
  const methods = km >= 0 ? argv[km + 1].split(',') : DEV_METHODS;
  const pol = policyLoader();
  if (methods.some(modelMethod) && (!pol || !CONFIG.policy)) throw new Error('the model methods need the fit (fit-policy.js) and config.js policy');
  const items = devItems();
  console.log(`[dev] ${items.length} placements (${items.filter(i => i.side === 'strong fit').length} strong fit, ${items.filter(i => i.side === 'learning').length} learning), methods ${methods.join(', ')}, ${workers} workers.`);
  const dir = path.join(ROOT, 'replays', 'm4-fix-dev');
  fs.mkdirSync(dir, { recursive: true });
  const policyFor = it => (it.side === 'strong fit' ? pol.folds[it.group] : CONFIG.policy);
  for (const m of methods) {
    const t0 = Date.now();
    const res = await runAll(items, [m], { workers, policyFor, switchesFor: x => METHODS[x], tag: `dev ${m}` });
    fs.writeFileSync(path.join(dir, `${m}.json`), JSON.stringify(res[m]));
    console.log(`[dev] ${m} done in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
  }
  devReport();
}

function devReport() {
  const dir = path.join(ROOT, 'replays', 'm4-fix-dev');
  const byMethod = {};
  for (const m of Object.keys(METHODS)) if (fs.existsSync(path.join(dir, `${m}.json`))) byMethod[m] = readJson(path.join(dir, `${m}.json`));
  const R = reporter();
  R.log('# Grader fixes: development numbers\n');
  R.log('Samples: 240 placements after 20 s from the strong fitting side (the model is out-of-fold there) and 240 from the 6 M4 learning-run matches. Ranks are each method\'s own (gradePlacement playedRank).');
  R.log('Only the methods the test compares (current, S3, L-short, Two judges), the new ones at depth 1 and 2.');
  const methods = DEV_METHODS;
  table(R.log, 'Strong fitting side (U and X)', byMethod, methods, 'strong fit');
  table(R.log, 'Learning-run matches (A+ to S)', byMethod, methods, 'learning');
  const both = table(R.log, 'Both together', byMethod, methods, null);
  const pickOf = (a, b) => (both[a] && both[b] ? (both[b].top1 > both[a].top1 ? b : a) : null);
  const s3 = pickOf('S3-1', 'S3-2'), ls = pickOf('L-short-1', 'L-short-2');
  if (s3 && ls) {
    R.log(`\nFor the test (higher top 1 on both samples together; Two judges uses L-short's depth): S3 **${s3}**, L-short **${ls}**, Two judges **TwoJ-${ls.slice(-1)}**.`);
  }
  fs.writeFileSync(path.join(ROOT, 'replays', 'm4-fix-dev-report.md'), R.text());
}

// ---- test (one time) ----
function bootstrapDiff(rowsA, rowsB, stat, { reps = 2000, seed = 8 } = {}) {
  // rowsA/B: the same placements under two methods; resample whole matches.
  const C = require('./calibrate.js');
  const keyOf = r => r.match;
  const matches = [...new Set(rowsA.map(keyOf))];
  const by = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(keyOf(r))) m.set(keyOf(r), []); m.get(keyOf(r)).push(r); } return m; };
  const A = by(rowsA), B = by(rowsB);
  const est = stat(rowsB) - stat(rowsA);
  const rand = C.rng(seed), out = [];
  for (let k = 0; k < reps; k++) {
    const pick = matches.map(() => matches[Math.floor(rand() * matches.length)]);
    out.push(stat([].concat(...pick.map(m => B.get(m) || []))) - stat([].concat(...pick.map(m => A.get(m) || []))));
  }
  out.sort((x, y) => x - y);
  return { est, lo: out[Math.floor(0.025 * reps)], hi: out[Math.ceil(0.975 * reps) - 1] };
}

function guardTest(again) {
  const files = CG.CODE_FILES.concat(['evaluator/policy.js', 'evaluator/compare-graders.js', 'evaluator/split-strong.js']);
  const git = args => require('child_process').execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  const dirty = git(['status', '--porcelain', '--', ...files]).split('\n').filter(Boolean);
  if (dirty.length) throw new Error(`refused: uncommitted changes in ${dirty.map(l => l.slice(3)).join(', ')}. Commit first.`);
  const log = fs.existsSync(LOG) ? readJson(LOG) : [];
  const done = log.filter(e => e.kind === 'm4-fix-test' && e.finished);
  if (done.length && !again) throw new Error(`refused: the one-time test already ran (finished ${done[0].finished}). Pass --again to repeat it; the output will say so.`);
  const entry = { kind: 'm4-fix-test', started: new Date().toISOString(), commit: git(['rev-parse', 'HEAD']), repeat: done.length > 0, finished: null };
  log.push(entry);
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n');   // logged before grading, so a crash still counts
  return { log, entry };
}

async function test(argv) {
  if (!CONFIG.policy) throw new Error('config.js policy is empty: fit the model first');
  const devFile = path.join(ROOT, 'replays', 'm4-fix-dev-report.md');
  if (!fs.existsSync(devFile)) throw new Error('run the dev numbers first (they pick S3)');
  const pick = /For the test[^\n]*S3 \*\*(S3-[12])\*\*, L-short \*\*(L-short-[12])\*\*, Two judges \*\*(TwoJ-[12])\*\*/.exec(fs.readFileSync(devFile, 'utf8'));
  if (!pick) throw new Error('the dev report does not name the depths for the test');
  const { log, entry } = guardTest(argv.includes('--again'));
  const k = argv.indexOf('--workers');
  const workers = k >= 0 ? Number(argv[k + 1]) : 8;
  const files = SS.strongFiles(SS.readStrongSplit(), 'test', { test: true });
  const items = sampleFrom(files, TEST.salt, TEST.n, 'strong test');
  const methods = ['current', pick[1], pick[2], pick[3]];
  console.log(`[test] ${items.length} placements from ${files.length} test matches; methods ${methods.join(', ')}; every listed move fully searched.`);
  const res = await runAll(items, methods, { workers, policyFor: () => CONFIG.policy,
    switchesFor: m => Object.assign({}, METHODS[m], modelMethod(m) ? {} : { screen: 1000 }), tag: 'test' });
  const dir = path.join(ROOT, 'replays', 'm4-fix-test');
  fs.mkdirSync(dir, { recursive: true });
  for (const m of methods) fs.writeFileSync(path.join(dir, `${m}.json`), JSON.stringify(res[m]));
  const text = testReport(res, methods, entry);
  fs.writeFileSync(path.join(ROOT, 'replays', 'm4-fix-test-report.md'), text);
  entry.finished = new Date().toISOString();
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n');
}

function testReport(res, methods, entry) {
  const R = reporter();
  R.log(`# Grader fixes: one-time test on the strong test side${entry && entry.repeat ? ' (REPEAT)' : ''}\n`);
  const m = table(R.log, 'Strong test side', res, methods, null);
  R.log('\n## Decision rule\n');
  const graded = rows => rows.filter(r => r.state === 'graded');
  const top1 = rows => { const g = graded(rows); return sum(g.map(r => topCredit(r.playedRank, r.playedTies, 1))) / Math.max(1, g.length); };
  const qualified = [];
  for (const k of methods) {
    if (k === 'current') continue;
    const d = bootstrapDiff(res.current, res[k], top1);
    const dirtyOk = m[k].dirty <= 2 * m[k].playersDirty;
    const ls = lossSizeOk(m[k], m.current);
    const ok = d.lo > 0 && dirtyOk && ls.optimism && ls.lossAbove;
    if (ok) qualified.push(k);
    R.log(`- ${k}: top 1 ${f3(d.est)} [${f3(d.lo)}, ${f3(d.hi)}] ${d.lo > 0 ? 'above 0' : 'not above 0'}; dirty ${pc(m[k].dirty)} vs 2 × players ${pc(2 * m[k].playersDirty)} ${dirtyOk ? 'ok' : 'too high'}; ` +
      `optimism ${f3(m[k].optimism)} (limit ±${ls.optLimit.toFixed(3)}) ${ls.optimism ? 'ok' : 'fails'}; loss above win chance ${pc(m[k].lossAbove)} (limit ${pc(ls.aboveLimit)}) ${ls.lossAbove ? 'ok' : 'fails'} -> **${ok ? 'qualifies' : 'does not qualify'}**`);
  }
  if (!qualified.length) R.log('\n**No method qualifies: stop and ask.**');
  else {
    const best = qualified.reduce((a, b) => (m[b].top1 > m[a].top1 ? b : a));
    const simple = qualified.filter(k => SIMPLE.includes(k) && m[best].top1 - m[k].top1 <= 0.03);
    const pick = simple.length ? simple.reduce((a, b) => (m[b].top1 > m[a].top1 ? b : a)) : best;
    R.log(`\nQualify: ${qualified.join(', ')}. Highest top 1: ${best}. **Chosen: ${pick}**${pick !== best ? ' (a simpler fix within 3 points of the best)' : ''}.`);
  }
  return R.text();
}

async function main(argv) {
  if (argv[0] === 'dev') return dev(argv);
  if (argv[0] === 'test') return test(argv);
  if (argv[0] === 'report' && argv[1] === 'dev') return devReport();
  if (argv[0] === 'report' && argv[1] === 'test') {
    const dir = path.join(ROOT, 'replays', 'm4-fix-test');
    const res = {};
    for (const f of fs.readdirSync(dir)) res[f.replace(/\.json$/, '')] = readJson(path.join(dir, f));
    const order = DEV_METHODS.filter(k => res[k]);
    return testReport(res, order, null);
  }
  console.error('usage: node evaluator/compare-graders.js dev [--workers N] [--methods a,b] | test [--workers N] [--again] | report dev|test');
  process.exit(1);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { METHODS, measures, lossSizeOk, eligible, topCredit };
