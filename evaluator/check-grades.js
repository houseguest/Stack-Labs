/* Grading runs. Node only. These take a long time to run.
   Usage:
     node evaluator/check-grades.js learning   [--workers N]   6 learning matches (seeded, at most 2 with me)
     node evaluator/check-grades.js prediction [--workers N] [--again]   the one-time prediction run on final + top
     node evaluator/check-grades.js blind2     [--workers N]   the second blind review's sample: a seeded half of each
       player's placements after 20 s, per round, in the 18 learning matches outside the learning run; then
       node evaluator/blind-review.js make2
     node evaluator/check-grades.js report learning|prediction|blind2   reprint the report from saved results only

   - Results are saved after each match in replays/m4-runs/ (gitignored). A stopped run picks up where it left off:
     finished matches are never graded again. Progress and time left are printed as it goes.
   - learning: every placement after 20 s of the 6 picked matches. Saved results must come from the same code
     (a hash of the grading files) and settings; otherwise it refuses, and you delete replays/m4-runs/learning/.
   - prediction: a seeded random third of each player's placements after 20 s, per round, in every final and top
     match. Refused while any grading file has uncommitted changes, and refused after a finished run (logged in
     replays/m4-tests.json) unless --again, which is then reported as a repeat. Resuming an unfinished run is the
     same run, but only at the same commit.
   - Reports name matches and players by side and number ("top match 2 player 1"), never by name or ID. */
'use strict';
const fs = require('fs');
const path = require('path');
const util = require('util');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const SP = require('./split.js');
const TT = require('./adapters/ttrm.js');
const P = require('./grade-pool.js');
const G = require('./grade.js');
const C = require('./calibrate.js');
const CONFIG = require('./config.js');

const ROOT = path.join(__dirname, '..');
const RUNS = path.join(ROOT, 'replays', 'm4-runs');
const LOG = path.join(ROOT, 'replays', 'm4-tests.json');
// Everything that can change a grade. The prediction run refuses while any of these has uncommitted changes.
const CODE_FILES = ['evaluator/grade.js', 'evaluator/grade-pool.js', 'evaluator/check-grades.js', 'evaluator/config.js', 'evaluator/eval.js',
  'evaluator/moves.js', 'evaluator/adapters/ttrm.js', 'evaluator/timeline.js', 'evaluator/stats.js', 'evaluator/policy.js', 'package.json', 'package-lock.json'];
const LEARNING = { salt: 'stack-lab-m4-learning-1', matches: 6, maxWithYou: 2 };
const PREDICTION = { salt: 'stack-lab-m4-prediction-1', share: 1 / 3 };
const BLIND2 = { salt: 'stack-lab-m4-blind2-sample-1', share: 1 / 2 };
const BLOCK = 10;                 // placements per worker task
const SAMPLE_FLAGGED = 0.206;     // share of Inaccuracy or worse in the first sample
const STOP_POINTS = 5;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const codeHash = () => sha(CODE_FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\0'));
const sum = a => a.reduce((x, y) => x + y, 0);
const mean = a => (a.length ? sum(a) / a.length : null);
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const hms = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s % 60).padStart(2, '0')}s`; };
const f3 = x => (x === null || x === undefined ? '–' : x.toFixed(3));
const pc = (n, d) => (d ? `${(100 * n / d).toFixed(1)}%` : '–');

// ---- Which matches and placements ----

// The player in every old match (you). Throws unless there's exactly one.
function youOf(files) {
  const old = files.filter(f => f.folder === 'old').map(f => TT.readReplay(readJson(f.path)).players.map(p => p.id));
  const you = old.length ? old[0].filter(id => old.every(ps => ps.includes(id))) : [];
  if (you.length !== 1) throw new Error('could not tell which player is you (the one player in every old match)');
  return you[0];
}

// 6 learning matches, ordered by SHA-256 of a fixed salt + file path (never by contents), at most 2 with me.
function pickLearning(split) {
  const files = SP.filesFor(split, 'learning');
  const you = youOf(files);
  const order = files.slice().sort((a, b) => (sha(LEARNING.salt + a.file) < sha(LEARNING.salt + b.file) ? -1 : 1));
  const picks = [];
  let withYou = 0;
  for (const f of order) {
    if (picks.length >= LEARNING.matches) break;
    const ids = TT.readReplay(readJson(f.path)).players.map(p => p.id);
    const youAt = ids.indexOf(you);
    if (youAt >= 0 && withYou >= LEARNING.maxWithYou) continue;
    if (youAt >= 0) withYou++;
    picks.push(Object.assign({}, f, { label: `learning match ${picks.length + 1}`, youAt }));
  }
  return picks;
}

// A seeded random share of each player's placements after 20 s, per round (indices into tl.placements).
const sampleShare = ({ salt, share }) => (entry, r, tl) => {
  const early = CONFIG.grading.earlySeconds * 1000;
  const out = [];
  for (const p of [0, 1]) {
    const mine = tl.placements.map((rec, i) => [rec, i]).filter(([rec]) => rec.player === p && rec.t >= early).map(([, i]) => i);
    const n = Math.round(mine.length * share);
    const order = mine.slice().sort((a, b) => {
      const ha = sha(`${salt}|${entry.file}|${r}|${p}|${a}`), hb = sha(`${salt}|${entry.file}|${r}|${p}|${b}`);
      return ha < hb ? -1 : ha > hb ? 1 : 0;
    });
    out.push(...order.slice(0, n));
  }
  return out.sort((a, b) => a - b);
};
const sampleThird = sampleShare(PREDICTION);

// One match's job: which placements of which rounds to grade. sample(entry, r, tl) -> indices, or null for all after 20 s.
function jobFor(entry, outFile, sample) {
  const json = readJson(entry.path);
  const early = CONFIG.grading.earlySeconds * 1000;
  const rounds = json.replay.rounds.map((_, r) => {
    const tl = TT.rebuildRound(json, r).timeline;
    const indices = sample ? sample(entry, r, tl) : tl.placements.map((rec, i) => i).filter(i => tl.placements[i].t >= early);
    return { r, tl, indices, meta: tl.placements.map(rec => ({ player: rec.player, n: rec.n, t: rec.t })) };
  });
  return { entry, outFile, rounds, total: sum(rounds.map(x => x.indices.length)) };
}

// ---- Running, saving, resuming ----

async function runJobs(jobs, { workers, tag, saveExtra }) {
  const todo = jobs.filter(j => !j.done);
  const total = sum(todo.map(j => j.total));
  console.log(`[${tag}] ${jobs.length} matches, ${jobs.length - todo.length} already saved; ${total} placements to grade with ${workers} workers.`);
  if (!todo.length) return;
  if (total) console.log(`[${tag}] rough estimate before starting: ${hms(total * 0.77 * 16 / Math.max(1, Math.min(16, workers)))} (0.77 s per placement with 16 workers, measured in planning).`);
  const t0 = Date.now();
  let doneN = 0, lastPrint = 0, saved = 0;
  const progress = force => {
    const now = Date.now();
    if (!force && now - lastPrint < 15000) return;
    lastPrint = now;
    const el = (now - t0) / 1000;
    const left = doneN ? el * (total - doneN) / doneN : null;
    console.log(`[${tag}] ${doneN} / ${total} placements (${total ? (100 * doneN / total).toFixed(1) : '100.0'}%), ${saved} of ${todo.length} matches saved, ` +
      `${hms(el)} elapsed, ${left === null ? 'time left: estimating' : `about ${hms(left)} left`}`);
  };
  const save = job => {
    const rounds = job.rounds.map((x, k) => ({ round: x.r + 1, placements: job.results[k], players: G.summarize(x.tl, job.results[k]) }));
    const out = Object.assign({ version: G.VERSION, label: job.entry.label, side: job.entry.side, folder: job.entry.folder, file: job.entry.file,
      group: job.entry.group, youAt: job.entry.youAt === undefined ? -1 : job.entry.youAt, codeHash: job.codeHash, settings: CONFIG.grading,
      cpuSeconds: job.cpuMs / 1000, savedAt: new Date().toISOString(), rounds }, saveExtra || {});
    fs.mkdirSync(path.dirname(job.outFile), { recursive: true });
    fs.writeFileSync(job.outFile, JSON.stringify(out));
    saved++;
    console.log(`[${tag}] saved ${job.entry.label} (${job.total} placements graded).`);
    progress(true);
  };
  const tasks = [];
  todo.forEach((job, ji) => {
    job.results = job.rounds.map(rd => rd.meta.map((m, i) => Object.assign({ i }, m, { state: rd.indices.includes(i) ? null : (m.t < CONFIG.grading.earlySeconds * 1000 ? 'early' : 'skipped') })));
    job.left = 0;
    job.cpuMs = 0;
    for (const rd of job.rounds) {
      for (const t of P.blocks(job.entry.path, rd.r, rd.indices, BLOCK)) { t.job = ji; tasks.push(t); job.left++; }
    }
  });
  for (const job of todo) if (job.left === 0) save(job);   // nothing to grade in it (all rounds under 20 s)
  await P.runPool(tasks, {
    workers,
    onResult: ({ task, results, ms }) => {
      const job = todo[task.job];
      const rd = job.rounds.findIndex(x => x.r === task.round);
      for (const res of results) job.results[rd][res.i] = res;
      doneN += results.length;
      job.cpuMs += ms;
      if (--job.left === 0) save(job);
      else progress(false);
    }
  });
  console.log(`[${tag}] grading done in ${hms((Date.now() - t0) / 1000)}.`);
}

// A saved match file is usable if it comes from the same code and settings (and run, for the prediction).
function checkSaved(file, hash, runId) {
  if (!fs.existsSync(file)) return false;
  const s = readJson(file);
  if (s.codeHash !== hash || JSON.stringify(s.settings) !== JSON.stringify(CONFIG.grading) || (runId && s.runId !== runId)) return 'stale';
  return true;
}

// ---- Reports ----

// Prints and keeps lines, so the report can be saved.
function reporter() {
  const lines = [];
  return { log: (...a) => { const s = util.format(...a); lines.push(s); console.log(s); }, text: () => lines.join('\n') + '\n' };
}

const allPlacements = files => files.flatMap(s => s.rounds.flatMap(rd => rd.placements.map(p => Object.assign({ match: s.label }, p))));

// opts.title replaces the heading; opts.noSampleCheck leaves out the comparison with the planning sample (old grader).
function learningReport(saved, opts = {}) {
  const R = reporter(), log = R.log;
  const ps = allPlacements(saved);
  const graded = ps.filter(p => p.state === 'graded');
  const states = {};
  for (const p of ps) states[p.state] = (states[p.state] || 0) + 1;
  log(`# ${opts.title || `M4 learning run: ${saved.length} learning matches`}\n`);
  log(`Placements: ${ps.length}. ${Object.entries(states).map(([k, n]) => `${k} ${n}`).join(', ')}.\n`);
  const losses = graded.map(p => p.loss).sort((a, b) => a - b);
  const q = x => losses[Math.min(losses.length - 1, Math.floor(x * losses.length))];
  log('## Loss spread (graded placements)\n');
  log('| Mean | Median | 75% | 90% | 95% | 99% | Max |\n|---|---|---|---|---|---|---|');
  log(`| ${f3(mean(losses))} | ${f3(q(0.5))} | ${f3(q(0.75))} | ${f3(q(0.9))} | ${f3(q(0.95))} | ${f3(q(0.99))} | ${f3(losses[losses.length - 1])} |\n`);
  log('## Grades\n');
  log(`| ${G.GRADES.join(' | ')} |\n|${G.GRADES.map(() => '---|').join('')}`);
  log(`| ${G.GRADES.map(g => { const n = graded.filter(p => p.grade === g).length; return `${pc(n, graded.length)} (${n})`; }).join(' | ')} |\n`);
  const flagged = graded.filter(p => ['Inaccuracy', 'Mistake', 'Blunder'].includes(p.grade)).length;
  const share = flagged / Math.max(1, graded.length);
  const off = 100 * (share - SAMPLE_FLAGGED);
  if (opts.noSampleCheck) log(`Inaccuracy or worse: ${pc(flagged, graded.length)} (${flagged} of ${graded.length}).\n`);
  else {
    log(`Inaccuracy or worse: ${pc(flagged, graded.length)} (${flagged} of ${graded.length}); planning sample ${(100 * SAMPLE_FLAGGED).toFixed(1)}%, difference ${off >= 0 ? '+' : ''}${off.toFixed(1)} points.`);
    log(Math.abs(off) > STOP_POINTS
      ? `**More than ${STOP_POINTS} points from the sample: recheck the cutoffs.**\n`
      : `Within ${STOP_POINTS} points of the sample: go on.\n`);
  }
  log('## Second pass (width 32 for every placement width 16 graded Inaccuracy or worse)\n');
  const second = graded.filter(p => p.firstPass);
  const idx = g => G.GRADES.indexOf(g);
  const changed = second.filter(p => p.firstPass.grade !== p.grade);
  log(`Searched again: ${second.length}. Grade changed: ${changed.length} (${pc(changed.length, second.length)}): ` +
    `${changed.filter(p => idx(p.grade) < idx(p.firstPass.grade)).length} to a better grade, ${changed.filter(p => idx(p.grade) > idx(p.firstPass.grade)).length} to a worse one; ` +
    `${second.filter(p => idx(p.grade) <= idx('Good')).length} to Good or better.\n`);
  log('## Labels\n');
  const labels = {};
  for (const p of graded) for (const l of p.labels) labels[l.kind] = (labels[l.kind] || 0) + 1;
  log(Object.keys(labels).length ? Object.entries(labels).map(([k, n]) => `- ${k}: ${n}`).join('\n') : '- none');
  log('\n## Moves that added a dirty row\n');
  const dirty = graded.filter(p => p.playedDirtyAdded > 0);
  const okDirty = dirty.filter(p => idx(p.grade) <= idx('Good'));
  log(`Played moves that added at least one dirty row: ${dirty.length} (${pc(dirty.length, graded.length)} of graded). ` +
    `Still graded Good or better: ${okDirty.length} (${pc(okDirty.length, dirty.length)}): ${['Best', 'Excellent', 'Good'].map(g => `${g} ${okDirty.filter(p => p.grade === g).length}`).join(', ')}.\n`);
  log('## Accuracy per player\n');
  log('| Match | Player | Graded | Accuracy | Mean loss | Inaccuracy or worse |\n|---|---|---|---|---|---|');
  for (const s of saved) {
    for (const p of [0, 1]) {
      const g = s.rounds.flatMap(rd => rd.placements).filter(x => x.player === p && x.state === 'graded');
      const fl = g.filter(x => ['Inaccuracy', 'Mistake', 'Blunder'].includes(x.grade)).length;
      log(`| ${s.label} | ${p}${s.youAt === p ? ' (you)' : ''} | ${g.length} | ${g.length ? mean(g.map(x => x.accuracy)).toFixed(1) : '–'} | ${f3(mean(g.map(x => x.loss)))} | ${fl} |`);
    }
  }
  const cpu = sum(saved.map(s => s.cpuSeconds));
  const searched = ps.filter(p => p.state !== 'early' && p.state !== 'skipped').length;
  log(`\n## Time\n\nCPU time ${hms(cpu)} over ${searched} searched placements: ${(cpu / Math.max(1, searched)).toFixed(2)} s each in a worker` +
    ` (divide by the number of workers for wall time).`);
  if (opts.wallSeconds) log(`Wall time ${hms(opts.wallSeconds)} with ${opts.workers} workers.`);
  return R.text();
}

// Bootstrap of (mean of side B values - mean of side A values), resampling whole groups within each side.
function sideDiff(a, b, { reps = 2000, seed = 6 } = {}) {
  const byGroup = vals => { const m = new Map(); for (const v of vals) { if (!m.has(v.group)) m.set(v.group, []); m.get(v.group).push(v.x); } return [...m.values()]; };
  const ga = byGroup(a), gb = byGroup(b);
  const est = mean(b.map(v => v.x)) - mean(a.map(v => v.x));
  const rand = C.rng(seed);
  const draw = gs => { const xs = []; for (let k = 0; k < gs.length; k++) xs.push(...gs[Math.floor(rand() * gs.length)]); return mean(xs); };
  const stats = [];
  for (let r = 0; r < reps; r++) stats.push(draw(gb) - draw(ga));
  stats.sort((x, y) => x - y);
  return { mean: est, lo: stats[Math.floor(0.025 * reps)], hi: stats[Math.ceil(0.975 * reps) - 1] };
}

const toLines = p => { const q = Math.min(0.99, Math.max(0.01, p)); return 10 * Math.log(q / (1 - q)) / Math.log(3); };

function predictionReport(saved, entry) {
  const R = reporter(), log = R.log;
  log(`# M4 prediction run${entry && entry.repeat ? ' (REPEAT: this run was done before; see replays/m4-tests.json)' : ''}\n`);
  if (entry) log(`Run ${entry.runId}, started ${entry.started} at commit ${entry.commit}.\n`);
  log('Prediction (written before any grading of these matches): top players lose less per graded placement than A+ to S players.\n');
  // One value per player per match, each counting equally.
  const pm = [];
  for (const s of saved) {
    for (const p of [0, 1]) {
      const g = s.rounds.flatMap(rd => rd.placements).filter(x => x.player === p && x.state === 'graded');
      if (!g.length) continue;
      pm.push({ side: s.side, group: s.group, label: `${s.label} player ${p}`, graded: g.length,
        loss: mean(g.map(x => x.loss)), accuracy: mean(g.map(x => x.accuracy)),
        flagged: 100 * g.filter(x => ['Inaccuracy', 'Mistake', 'Blunder'].includes(x.grade)).length / g.length,
        lines: mean(g.map(x => toLines(x.best.value) - toLines(x.played.value))), close: mean(g.map(x => Math.abs(x.pBefore - 0.5))) });
    }
  }
  const of = side => pm.filter(v => v.side === side);
  log(`Player-matches: final (A+ to S) ${of('final').length}, top ${of('top').length}.\n`);
  log('| Measure | A+ to S (final) | top | top − A+ to S [95% interval] |\n|---|---|---|---|');
  let main = null;
  for (const [key, name] of [['loss', 'mean loss per graded placement (the prediction)'], ['accuracy', 'accuracy'], ['flagged', 'Inaccuracy or worse per 100 graded'],
    ['lines', 'mean loss in eval lines (P clipped to 1–99%)'], ['close', 'closeness: mean |P − 0.5| before each placement']]) {
    const d = sideDiff(of('final').map(v => ({ group: v.group, x: v[key] })), of('top').map(v => ({ group: v.group, x: v[key] })));
    if (key === 'loss') main = d;
    log(`| ${name} | ${f3(mean(of('final').map(v => v[key])))} | ${f3(mean(of('top').map(v => v[key])))} | ${f3(d.mean)} [${f3(d.lo)}, ${f3(d.hi)}] |`);
  }
  const holds = main.mean < 0, shown = main.hi < 0;
  const verdict = shown ? 'shown' : holds ? 'holds' : 'does not hold';
  log(`\n**Prediction ${verdict}**: mean difference ${f3(main.mean)} (${holds ? 'below' : 'not below'} 0); interval [${f3(main.lo)}, ${f3(main.hi)}] (${shown ? 'entirely below 0' : 'includes or is above 0'}).`);
  log(`With ${new Set(of('top').map(v => v.group)).size} top groups the interval is rough.`);
  log('\n| Player-match | Graded | Mean loss | Accuracy |\n|---|---|---|---|');
  for (const v of pm) log(`| ${v.label} | ${v.graded} | ${f3(v.loss)} | ${v.accuracy.toFixed(1)} |`);
  return { text: R.text(), verdict, main };
}

// ---- Commands ----

function workersArg(argv) { const k = argv.indexOf('--workers'); return k >= 0 ? Number(argv[k + 1]) : P.defaultWorkers(); }
const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

async function learning(argv) {
  const split = SP.readSplit();
  const hash = codeHash();
  const dir = path.join(RUNS, 'learning');
  const picks = pickLearning(split);
  const jobs = picks.map((e, k) => {
    const outFile = path.join(dir, `match-${k + 1}.json`);
    const ok = checkSaved(outFile, hash);
    if (ok === 'stale') throw new Error(`${path.relative(ROOT, outFile)} comes from different code or settings. Delete replays/m4-runs/learning/ to start the learning run again.`);
    const job = ok ? { entry: Object.assign(e, { side: 'learning' }), outFile, done: true, total: 0 } : jobFor(Object.assign(e, { side: 'learning' }), outFile, null);
    job.codeHash = hash;
    return job;
  });
  console.log(`Learning matches (seeded, at most ${LEARNING.maxWithYou} with me): ${picks.map(p => `${p.label}${p.youAt >= 0 ? ' (you)' : ''}`).join(', ')}.`);
  await runJobs(jobs, { workers: workersArg(argv), tag: 'learning' });
  const text = learningReport(jobs.map(j => readJson(j.outFile)));
  fs.writeFileSync(path.join(ROOT, 'replays', 'm4-learning-report.md'), text);
  console.log('\nReport saved to replays/m4-learning-report.md.');
}

// The 18 learning matches outside the learning run (the second blind review's matches), labelled in file order.
function blind2Matches(split) {
  const picked = new Set(pickLearning(split).map(p => p.file));
  const you = youOf(SP.filesFor(split, 'learning'));
  return SP.filesFor(split, 'learning').filter(f => !picked.has(f.file)).map((f, k) => {
    const youAt = TT.readReplay(readJson(f.path)).players.map(p => p.id).indexOf(you);
    return Object.assign({}, f, { side: 'blind2', label: `blind2 match ${k + 1}`, youAt });
  });
}

const BLIND2_TITLE = n => `M4 second blind review: sample graded with the default grader (Two judges), ${n} matches`;

async function blind2(argv) {
  const split = SP.readSplit();
  const hash = codeHash();
  const dir = path.join(RUNS, 'blind2');
  const matches = blind2Matches(split);
  if (matches.length !== 18) throw new Error(`expected 18 learning matches outside the learning run, found ${matches.length}`);
  const sample = sampleShare(BLIND2);
  const jobs = matches.map((e, k) => {
    const outFile = path.join(dir, `match-${k + 1}.json`);
    const ok = checkSaved(outFile, hash);
    if (ok === 'stale') throw new Error(`${path.relative(ROOT, outFile)} comes from different code or settings. Delete replays/m4-runs/blind2/ to grade the sample again.`);
    const job = ok ? { entry: e, outFile, done: true, total: 0 } : jobFor(e, outFile, sample);
    job.codeHash = hash;
    return job;
  });
  const workers = workersArg(argv);
  const t0 = Date.now();
  await runJobs(jobs, { workers, tag: 'blind2' });
  const text = learningReport(jobs.map(j => readJson(j.outFile)), { title: BLIND2_TITLE(jobs.length), noSampleCheck: true, wallSeconds: (Date.now() - t0) / 1000, workers });
  fs.writeFileSync(path.join(ROOT, 'replays', 'm4-blind2-sample-report.md'), text);
  console.log('\nReport saved to replays/m4-blind2-sample-report.md. Next: node evaluator/blind-review.js make2');
}

function guardPrediction(again) {
  const dirty = git(['status', '--porcelain', '--', ...CODE_FILES]).split('\n').filter(Boolean).map(l => l.slice(3));
  if (dirty.length) throw new Error(`refused: uncommitted changes in ${dirty.join(', ')}. Commit the grader first.`);
  const commit = git(['rev-parse', 'HEAD']);
  const log = fs.existsSync(LOG) ? readJson(LOG) : [];
  const runs = log.filter(e => e.kind === 'm4-prediction');
  const open = runs.find(e => !e.finished);
  if (open) {
    if (open.commit !== commit) throw new Error(`refused: the unfinished prediction run started at commit ${open.commit}, and HEAD is now ${commit}. Resume it only at the same commit.`);
    return { log, entry: open, resumed: true };
  }
  const done = runs.filter(e => e.finished);
  if (done.length && !again) throw new Error(`refused: the prediction run already ran (finished ${done[0].finished}). Pass --again to repeat it; the output will say so.`);
  const entry = { kind: 'm4-prediction', runId: new Date().toISOString().replace(/[:.]/g, '-'), started: new Date().toISOString(), commit, repeat: done.length > 0, finished: null, verdict: null };
  log.push(entry);
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n');   // logged before grading, so a crash still counts
  return { log, entry, resumed: false };
}

async function prediction(argv) {
  const { log, entry, resumed } = guardPrediction(argv.includes('--again'));
  console.log(`${resumed ? 'Resuming' : 'Starting'} prediction run ${entry.runId}${entry.repeat ? ' (REPEAT)' : ''} at commit ${entry.commit}.`);
  const split = SP.readSplit();
  const hash = codeHash();
  const dir = path.join(RUNS, 'prediction', entry.runId);
  const jobs = [];
  for (const side of ['final', 'top']) {
    SP.filesFor(split, side).forEach((f, k) => {
      const e = Object.assign({}, f, { side, label: `${side} match ${k + 1}` });
      const outFile = path.join(dir, `${side}-match-${k + 1}.json`);
      const ok = checkSaved(outFile, hash, entry.runId);
      if (ok === 'stale') throw new Error(`${path.relative(ROOT, outFile)} doesn't match this run's code; something changed.`);
      const job = ok ? { entry: e, outFile, done: true, total: 0 } : jobFor(e, outFile, sampleThird);
      job.codeHash = hash;
      jobs.push(job);
    });
  }
  await runJobs(jobs, { workers: workersArg(argv), tag: 'prediction', saveExtra: { runId: entry.runId } });
  const rep = predictionReport(jobs.map(j => readJson(j.outFile)), entry);
  const base = path.join(ROOT, 'replays', `m4-prediction-${entry.runId}`);
  fs.writeFileSync(base + '.md', rep.text);
  fs.writeFileSync(base + '.json', JSON.stringify({ runId: entry.runId, commit: entry.commit, repeat: entry.repeat, verdict: rep.verdict, main: rep.main }, null, 2));
  entry.finished = new Date().toISOString();
  entry.verdict = rep.verdict;
  fs.writeFileSync(LOG, JSON.stringify(log, null, 2) + '\n');
  console.log(`\nReport saved to ${path.relative(ROOT, base)}.md; run logged as finished in replays/m4-tests.json.`);
}

function report(argv) {
  const which = argv[1];
  if (which === 'learning') {
    const dir = path.join(RUNS, 'learning');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
    if (!files.length) throw new Error('no saved learning results yet');
    learningReport(files.map(f => readJson(path.join(dir, f))));
  } else if (which === 'blind2') {
    const dir = path.join(RUNS, 'blind2');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
    if (!files.length) throw new Error('no saved blind2 sample yet');
    learningReport(files.map(f => readJson(path.join(dir, f))), { title: BLIND2_TITLE(files.length), noSampleCheck: true });
  } else if (which === 'prediction') {
    const log = fs.existsSync(LOG) ? readJson(LOG) : [];
    const entry = log.filter(e => e.kind === 'm4-prediction').pop();
    if (!entry) throw new Error('no prediction run logged');
    const dir = path.join(RUNS, 'prediction', entry.runId);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
    predictionReport(files.map(f => readJson(path.join(dir, f))), entry);
  } else throw new Error('usage: node evaluator/check-grades.js report learning|prediction|blind2');
}

async function main(argv) {
  const cmd = argv[0];
  if (cmd === 'learning') return learning(argv);
  if (cmd === 'prediction') return prediction(argv);
  if (cmd === 'blind2') return blind2(argv);
  if (cmd === 'report') return report(argv);
  console.error('usage: node evaluator/check-grades.js learning|prediction|blind2 [--workers N] [--again]  |  report learning|prediction|blind2');
  process.exit(1);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { pickLearning, blind2Matches, sampleShare, BLIND2, sampleThird, jobFor, runJobs, checkSaved, codeHash, sideDiff, learningReport, predictionReport, guardPrediction, CODE_FILES, LEARNING, PREDICTION };
