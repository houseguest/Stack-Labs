/* Fits the strong-player move model on the fitting side of the strong split
   only. Node only. Usage:
     node evaluator/fit-policy.js [extract] [fit] [--workers N]   (default: both; 8 workers)
   - extract: for a seeded half of each player's placements after 20 s per round (not forced, not lost, not a
     topped-out player's last placement), every live listed move's features (policy.js) and which one was played.
     Saved in replays/m4-policy/ (gitignored): fit-features.bin (Float32 rows) and fit-features.json (index).
   - fit: penalised conditional logit; the penalty by leave-one-group-out cross-validation (groups of the strong
     split); the full model (with the 2-piece score) and the oneply model (without it). Prints the cross-validation
     report and the weights in plain words, saves replays/m4-policy/policy.json (frozen block, fold models) and
     replays/m4-policy/report.md, and prints the block for config.js.
   Never opens the strong test side. Reports name matches by side and number, never by name or ID. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort } = require('worker_threads');
const PO = require('./policy.js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'replays', 'm4-policy');
const SALT = 'stack-lab-m4-policy-sample-1';
const SHARE = 0.5;
const LAMBDAS = [1e-4, 1e-3, 1e-2, 1e-1];
const D = PO.FEATURES.length;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---- Worker: features of the sampled placements of one round ----
if (!isMainThread) {
  const G = require('./grade.js');
  let file = null, json = null;
  parentPort.on('message', task => {
    try {
      if (task.file !== file) { file = task.file; json = JSON.parse(fs.readFileSync(file, 'utf8')); }
      const prep = G.prepareRound(json, task.round);
      const out = [];
      for (const i of task.indices) {
        const ctx = G.contextAt(prep, i);
        const R = G.rootOf(ctx, { features: true, grading: require('./config.js').gradingOld });   // as when the model was fitted
        if (R.state) { out.push({ i, skip: R.state }); continue; }
        if (R.played.dead) { out.push({ i, skip: 'played tops out' }); continue; }
        const rows = R.alive.map(k => k.feat.concat([PO.logit(k.v2)]));
        out.push({ i, n: rows.length, y: R.alive.indexOf(R.played), x: [].concat(...rows) });
      }
      parentPort.postMessage({ id: task.id, out });
    } catch (e) { parentPort.postMessage({ id: task.id, error: e.stack || String(e) }); }
  });
  return;
}

const SS = require('./split-strong.js');
const TT = require('./adapters/ttrm.js');
const M = require('./moves.js');
const CONFIG = require('./config.js');

function fitFiles() { return SS.strongFiles(SS.readStrongSplit(), 'fit'); }

// Seeded half of each player's placements after 20 s, per round; a topped-out player's last placement is left out.
function sampleRound(f, r, tl) {
  const early = CONFIG.grading.earlySeconds * 1000, out = [];
  for (const p of [0, 1]) {
    const mine = tl.placements.map((rec, i) => [rec, i]).filter(([rec]) => rec.player === p);
    const end = tl.players[p].end;
    const last = mine.length ? mine[mine.length - 1][1] : -1;
    const pool = mine.filter(([rec, i]) => rec.t >= early && !(i === last && end && (end.reason === 'topout' || end.reason === 'garbage'))).map(([, i]) => i);
    const n = Math.round(pool.length * SHARE);
    out.push(...pool.slice().sort((a, b) => (sha(`${SALT}|${f.file}|${r}|${p}|${a}`) < sha(`${SALT}|${f.file}|${r}|${p}|${b}`) ? -1 : 1)).slice(0, n));
  }
  return out.sort((a, b) => a - b);
}

async function extract(workers) {
  const files = fitFiles();
  fs.mkdirSync(OUT, { recursive: true });
  const tasks = [];
  files.forEach((f, fi) => {
    const json = JSON.parse(fs.readFileSync(f.path, 'utf8'));
    json.replay.rounds.forEach((_, r) => {
      const tl = TT.rebuildRound(json, r).timeline;
      const indices = sampleRound(f, r, tl);
      // Guard: every sampled placement's played move must be in the move list (check-moves.js).
      if (indices.length) tasks.push({ file: f.path, fi, group: f.group, round: r, indices, meta: indices.map(i => ({ player: tl.placements[i].player, n: tl.placements[i].n })) });
    });
  });
  const total = tasks.reduce((s, t) => s + t.indices.length, 0);
  console.log(`[extract] ${files.length} fitting matches, ${total} sampled placements, ${workers} workers.`);
  tasks.forEach((t, id) => { t.id = id; });
  const results = new Array(tasks.length);
  const t0 = Date.now();
  let done = 0, next = 0, last = 0;
  await new Promise((resolve, reject) => {
    const pool = [];
    const feed = w => { if (next < tasks.length) { const t = tasks[next++]; w.postMessage({ id: t.id, file: t.file, round: t.round, indices: t.indices }); } };
    for (let k = 0; k < Math.min(workers, tasks.length); k++) {
      const w = new Worker(__filename);
      w.on('message', msg => {
        if (msg.error) { pool.forEach(x => x.terminate()); return reject(new Error(msg.error)); }
        results[msg.id] = msg.out;
        done += msg.out.length;
        if (Date.now() - last > 20000) { last = Date.now(); const el = (Date.now() - t0) / 1000; console.log(`[extract] ${done}/${total} placements, ${el.toFixed(0)} s, about ${(el * (total - done) / Math.max(1, done)).toFixed(0)} s left`); }
        if (results.filter(Boolean).length === tasks.length) { pool.forEach(x => x.terminate()); return resolve(); }
        feed(w);
      });
      w.on('error', reject);
      pool.push(w);
      feed(w);
    }
  });
  const index = [], chunks = [];
  const skips = {};
  let rows = 0;
  tasks.forEach((t, k) => results[k].forEach((res, j) => {
    if (res.skip) { skips[res.skip] = (skips[res.skip] || 0) + 1; return; }
    index.push({ fi: t.fi, group: t.group, round: t.round, i: res.i, player: t.meta[j].player, piece: t.meta[j].n, n: res.n, y: res.y, offset: rows });
    chunks.push(Float32Array.from(res.x));
    rows += res.n;
  }));
  const all = new Float32Array(rows * D);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  fs.writeFileSync(path.join(OUT, 'fit-features.bin'), Buffer.from(all.buffer));
  fs.writeFileSync(path.join(OUT, 'fit-features.json'), JSON.stringify({ features: PO.FEATURES, share: SHARE, salt: SALT, matches: files.length,
    files: files.map(f => f.file), skips, placements: index.length, rows, index }));
  console.log(`[extract] done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${index.length} placements, ${rows} moves (${(rows / index.length).toFixed(1)} per placement); skipped ${JSON.stringify(skips)}.`);
}

// ---- Fitting ----

function loadData() {
  const meta = JSON.parse(fs.readFileSync(path.join(OUT, 'fit-features.json'), 'utf8'));
  const buf = fs.readFileSync(path.join(OUT, 'fit-features.bin'));
  const X = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  return { meta, X };
}

// Mean and sd of every feature over all listed moves.
function standardiser(X, d) {
  const n = X.length / d, mean = new Float64Array(d), sq = new Float64Array(d);
  for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) { const v = X[i * d + j]; mean[j] += v; sq[j] += v * v; }
  const sd = [];
  for (let j = 0; j < d; j++) { mean[j] /= n; const v = sq[j] / n - mean[j] * mean[j]; sd.push(v > 1e-12 ? Math.sqrt(v) : 1); }
  return { mean: Array.from(mean), sd };
}

// Choices with the chosen feature columns, standardised. Each match counts equally.
function choices(meta, X, cols, st) {
  const perMatch = {};
  for (const c of meta.index) perMatch[c.fi] = (perMatch[c.fi] || 0) + 1;
  const nm = Object.keys(perMatch).length, N = meta.index.length;
  const d = cols.length;
  return meta.index.map(c => {
    const Z = new Float64Array(c.n * d);
    for (let r = 0; r < c.n; r++) for (let k = 0; k < d; k++) { const j = cols[k]; Z[r * d + k] = (X[(c.offset + r) * D + j] - st.mean[j]) / st.sd[j]; }
    return { X: Z, n: c.n, y: c.y, w: N / nm / perMatch[c.fi], group: c.group, fi: c.fi };
  });
}

// Out-of-sample measures of a weight vector on a set of choices.
function measure(data, beta, d) {
  let ll = 0, W = 0, top = [0, 0, 0], cover = 0, size = 0;
  for (const c of data) {
    const s = [];
    for (let i = 0; i < c.n; i++) { let v = 0; for (let k = 0; k < d; k++) v += beta[k] * c.X[i * d + k]; s.push(v); }
    const p = PO.softmax(s);
    ll += c.w * Math.log(Math.max(1e-300, p[c.y]));
    // Ties broken at random: a k-way tie for the last place in the top counts its share.
    const ahead = s.filter(v => v > s[c.y] + 1e-12).length, ties = s.filter((v, i) => i !== c.y && Math.abs(v - s[c.y]) <= 1e-12).length;
    [1, 3, 5].forEach((k, t) => { top[t] += c.w * Math.max(0, Math.min(1, (k - ahead) / (ties + 1))); });
    const pl = PO.plausible(s, 0.9);
    if (pl.includes(c.y)) cover += c.w;
    size += c.w * pl.length;
    W += c.w;
  }
  return { ll: ll / W, top1: top[0] / W, top3: top[1] / W, top5: top[2] / W, cover90: cover / W, size90: size / W, W };
}

function crossValidate(data, d, groups, lambdas) {
  const res = [];
  for (const lam of lambdas) {
    let agg = { ll: 0, top1: 0, top3: 0, top5: 0, cover90: 0, size90: 0, W: 0 };
    const folds = {};
    let start = null;
    for (const g of groups) {
      const train = data.filter(c => c.group !== g), test = data.filter(c => c.group === g);
      const beta = PO.fit(train, d, lam, { start });
      start = beta;
      folds[g] = beta;
      const m = measure(test, beta, d);
      for (const k of ['ll', 'top1', 'top3', 'top5', 'cover90', 'size90']) agg[k] += m[k] * m.W;
      agg.W += m.W;
    }
    for (const k of ['ll', 'top1', 'top3', 'top5', 'cover90', 'size90']) agg[k] /= agg.W;
    res.push(Object.assign({ lambda: lam, folds }, agg));
    console.log(`[fit]   lambda ${lam}: CV log-lik ${agg.ll.toFixed(4)}, top 1 ${(100 * agg.top1).toFixed(1)}%`);
  }
  return res;
}

const pct = x => (100 * x).toFixed(1) + '%';

function fitAll() {
  const { meta, X } = loadData();
  const st = standardiser(X, D);
  const groups = [...new Set(meta.index.map(c => c.group))].sort((a, b) => a - b);
  const lines = [];
  const log = s => { lines.push(s); console.log(s); };
  const models = {};
  const all = PO.FEATURES.map((_, j) => j);
  const specs = { full: all, oneply: all.slice(0, -1), v2only: [D - 1], p1only: [D - 2] };
  const cv = {};
  for (const [name, cols] of Object.entries(specs)) {
    console.log(`[fit] ${name}: ${cols.length} feature(s), ${groups.length} groups`);
    const data = choices(meta, X, cols, st);
    const lams = name === 'full' || name === 'oneply' ? LAMBDAS : [1e-4];
    const res = crossValidate(data, cols.length, groups, lams);
    const best = res.reduce((a, b) => (b.ll > a.ll ? b : a));
    const beta = PO.fit(data, cols.length, best.lambda, { start: best.folds[groups[0]] });
    cv[name] = best;
    models[name] = { cols, lambda: best.lambda, beta, folds: best.folds, inSample: measure(data, beta, cols.length), grid: res.map(r => ({ lambda: r.lambda, ll: r.ll, top1: r.top1 })) };
  }
  const uniform = meta.index.reduce((s, c) => s + Math.log(1 / c.n), 0) / meta.index.length;

  log(`# Strong-player move model: fit report\n`);
  log(`Fitting side: ${meta.matches} matches, ${groups.length} groups; a seeded half of the placements after 20 s: ${meta.placements} placements, ${(meta.rows / meta.placements).toFixed(1)} live moves each. Skipped: ${JSON.stringify(meta.skips)}.\n`);
  log('## Cross-validation (leave one group out; each match counts equally)\n');
  log('| Model | Penalty | Log-likelihood per choice | Top 1 | Top 3 | Top 5 | Played move among the 90% plausible | Plausible moves (mean) |');
  log('|---|---|---|---|---|---|---|---|');
  log(`| uniform (every move equal) | – | ${uniform.toFixed(3)} | | | | | |`);
  for (const [name, label] of [['p1only', 'eval after the move only (1 placement)'], ['v2only', 'the current 2-piece score only'], ['oneply', 'oneply (no 2-piece score)'], ['full', '**full**']]) {
    const c = cv[name];
    log(`| ${label} | ${c.lambda} | ${c.ll.toFixed(3)} | ${pct(c.top1)} | ${pct(c.top3)} | ${pct(c.top5)} | ${pct(c.cover90)} | ${c.size90.toFixed(1)} |`);
  }
  for (const name of ['full', 'oneply']) log(`\n${name} penalty grid: ${models[name].grid.map(g => `${g.lambda}: ${g.ll.toFixed(4)} (top 1 ${pct(g.top1)})`).join('; ')}`);

  log('\n## The full model\'s weights in plain words\n');
  log('Each row: how much more (or less) likely a strong player is to pick a move when this feature is one unit higher, all the other features equal. Sorted by size on the standardised scale (the effect of one typical spread of the feature).\n');
  log('| Feature | Per unit: odds × | Standardised weight | Meaning |\n|---|---|---|---|');
  const full = models.full;
  const order = full.cols.map((j, k) => k).sort((a, b) => Math.abs(full.beta[b]) - Math.abs(full.beta[a]));
  for (const k of order) {
    const j = full.cols[k], raw = full.beta[k] / st.sd[j];
    log(`| ${PO.FEATURES[j]} | ${Math.exp(raw) >= 100 || Math.exp(raw) < 0.01 ? Math.exp(raw).toExponential(1) : Math.exp(raw).toFixed(2)} | ${full.beta[k].toFixed(3)} | ${PO.MEANING[PO.FEATURES[j]]} |`);
  }
  const block = {
    features: PO.FEATURES, fittedOn: `strong split fitting side: ${meta.matches} matches, ${meta.placements} placements`,
    full: { mean: st.mean, sd: st.sd, w: full.beta },
    oneply: { mean: st.mean.slice(0, -1), sd: st.sd.slice(0, -1), w: models.oneply.beta },
    lambda: { full: full.lambda, oneply: models.oneply.lambda }
  };
  const folds = {};
  for (const g of groups) folds[g] = { full: { mean: st.mean, sd: st.sd, w: full.folds[g] }, oneply: { mean: block.oneply.mean, sd: block.oneply.sd, w: models.oneply.folds[g] } };
  const round6 = a => a.map(v => +v.toPrecision(6));
  const frozen = Object.assign({}, block, { full: { mean: round6(block.full.mean), sd: round6(block.full.sd), w: round6(block.full.w) },
    oneply: { mean: round6(block.oneply.mean), sd: round6(block.oneply.sd), w: round6(block.oneply.w) } });
  fs.writeFileSync(path.join(OUT, 'policy.json'), JSON.stringify({ frozen, folds, groupsOf: Object.fromEntries(meta.files.map((f, fi) => [f, meta.index.find(c => c.fi === fi).group])), cv }, null, 1));
  fs.writeFileSync(path.join(OUT, 'report.md'), lines.join('\n') + '\n');
  console.log('\nFrozen block for config.js (policy):\n' + JSON.stringify(frozen));
}

async function main(argv) {
  const k = argv.indexOf('--workers');
  const workers = k >= 0 ? Number(argv[k + 1]) : 8;
  const steps = argv.filter(a => a === 'extract' || a === 'fit');
  if (!steps.length || steps.includes('extract')) await extract(workers);
  if (!steps.length || steps.includes('fit')) fitAll();
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { sampleRound, standardiser, choices, measure, crossValidate };
