/* M7 ceiling model: gradient-boosted trees in plain JS, report only. Never frozen,
   never shipped, and run after the choice and the freeze, so it can't affect them.
   Usage: node evaluator/gbt.js   (learning side only; same folds and scored rounds as fit-m7.js)
   Fixed settings, no tuning: SETTINGS below. Inputs per moment: both players' raw measurements, recent pieces and
   pieces per second (m7.js RAW minus the piece count), t and d (how far the player in more danger is into the last 6
   rows). Trained on every row and its swapped copy (label flipped); scored as (F(x) - F(swapped x)) / 2, so swapping
   the players gives exactly 1 - P. Rows are weighted so each round counts equally. */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const M7 = require('./m7.js');
const S7 = require('./split-m7.js');

const SETTINGS = { trees: 400, depth: 3, learningRate: 0.05, minLeafWeight: 1, bins: 64 };
const PLAYER_KEYS = M7.RAW.filter(k => k !== 'pieces');
const NF = 2 * PLAYER_KEYS.length + 2;

// Inputs of one stored moment, and of the same moment with the players swapped.
function inputs(row) {
  const pick = p => PLAYER_KEYS.map(k => row[1 + p * M7.NR + M7.RAW.indexOf(k)]);
  const d = Math.max(...[0, 1].map(p => Math.min(1, Math.max(0, (M7.DANGER_ROWS - row[1 + p * M7.NR]) / M7.DANGER_ROWS))));
  const a = pick(0), b = pick(1);
  return [a.concat(b, [row[0], d]), b.concat(a, [row[0], d])];
}

// Bin edges per input from training values (quantiles), at most `bins` bins.
function binEdges(X, n, bins) {
  const edges = [];
  for (let f = 0; f < NF; f++) {
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = X[i * NF + f];
    v.sort();
    const e = [];
    for (let q = 1; q < bins; q++) { const x = v[Math.floor(q * n / bins)]; if (!e.length || x > e[e.length - 1]) e.push(x); }
    edges.push(e);
  }
  return edges;
}
const binOf = (e, x) => { let lo = 0, hi = e.length; while (lo < hi) { const m = (lo + hi) >> 1; if (x > e[m]) lo = m + 1; else hi = m; } return lo; };

// Trains one booster. X: n x NF inputs, y, w. Returns { trees, edges }.
function train(X, y, w, n, S = SETTINGS) {
  const edges = binEdges(X, n, S.bins);
  const B = new Uint8Array(n * NF);
  for (let i = 0; i < n; i++) for (let f = 0; f < NF; f++) B[i * NF + f] = binOf(edges[f], X[i * NF + f]);
  const F = new Float64Array(n), g = new Float64Array(n), h = new Float64Array(n), node = new Int32Array(n);
  const trees = [];
  const nb = S.bins;
  for (let t = 0; t < S.trees; t++) {
    for (let i = 0; i < n; i++) { const p = 1 / (1 + Math.exp(-F[i])); g[i] = w[i] * (p - y[i]); h[i] = w[i] * p * (1 - p); }
    node.fill(0);
    const tree = [];   // per depth: per node { f, bin } or null (leaf from here)
    let nodes = 1;
    for (let depth = 0; depth < S.depth; depth++) {
      const G = new Float64Array(nodes * NF * nb), H = new Float64Array(nodes * NF * nb), W = new Float64Array(nodes * NF * nb);
      for (let i = 0; i < n; i++) {
        const base = node[i] * NF * nb;
        for (let f = 0; f < NF; f++) { const k = base + f * nb + B[i * NF + f]; G[k] += g[i]; H[k] += h[i]; W[k] += w[i]; }
      }
      const splits = [];
      for (let nd = 0; nd < nodes; nd++) {
        let best = null;
        for (let f = 0; f < NF; f++) {
          const o = (nd * NF + f) * nb;
          let gt = 0, ht = 0, wt = 0;
          for (let b = 0; b < nb; b++) { gt += G[o + b]; ht += H[o + b]; wt += W[o + b]; }
          let gl = 0, hl = 0, wl = 0;
          for (let b = 0; b < nb - 1; b++) {
            gl += G[o + b]; hl += H[o + b]; wl += W[o + b];
            const gr = gt - gl, hr = ht - hl, wr = wt - wl;
            if (wl < S.minLeafWeight || wr < S.minLeafWeight || hl <= 0 || hr <= 0) continue;
            const gain = gl * gl / hl + gr * gr / hr - gt * gt / ht;
            if (!best || gain > best.gain) best = { f, bin: b, gain };
          }
        }
        splits.push(best);
      }
      tree.push(splits);
      for (let i = 0; i < n; i++) { const s = splits[node[i]]; node[i] = 2 * node[i] + (s && B[i * NF + s.f] > s.bin ? 1 : 0); }
      nodes *= 2;
    }
    const lg = new Float64Array(nodes), lh = new Float64Array(nodes);
    for (let i = 0; i < n; i++) { lg[node[i]] += g[i]; lh[node[i]] += h[i]; }
    const leaf = Array.from(lg, (x, k) => (lh[k] > 0 ? -S.learningRate * x / (lh[k] + 1e-12) : 0));
    for (let i = 0; i < n; i++) F[i] += leaf[node[i]];
    trees.push({ tree, leaf });
  }
  return { trees, edges };
}

function predictF(model, x) {
  const b = x.map((v, f) => binOf(model.edges[f], v));
  let F = 0;
  for (const { tree, leaf } of model.trees) {
    let nd = 0;
    for (const splits of tree) { const s = splits[nd]; nd = 2 * nd + (s && b[s.f] > s.bin ? 1 : 0); }
    F += leaf[nd];
  }
  return F;
}
// P(player 0), exactly symmetric under a swap.
function predictP(model, row) { const [x, xs] = inputs(row); return 1 / (1 + Math.exp(-(predictF(model, x) - predictF(model, xs)) / 2)); }

// One fold: train on rows with no fold-k player, predict that fold's scored rounds.
function runFold(ctx, k) {
  const idx = ctx.train[k];
  const n = 2 * idx.length;
  const X = new Float64Array(n * NF), y = new Float64Array(n), w = new Float64Array(n);
  const flat = ctx.rounds.flatMap(r => r.moments);
  idx.forEach((i, j) => {
    const [x, xs] = inputs(flat[i]);
    X.set(x, 2 * j * NF); X.set(xs, (2 * j + 1) * NF);
    y[2 * j] = ctx.rows.y[i]; y[2 * j + 1] = 1 - ctx.rows.y[i];
    w[2 * j] = w[2 * j + 1] = ctx.rows.w[i];
  });
  const model = train(X, y, w, n);
  return ctx.test[k].map(ri => ({ ri, p: ctx.rounds[ri].moments.map(row => predictP(model, row)), pLate: predictP(model, ctx.rounds[ri].late) }));
}

function loadCtx() {
  const { matches } = M7.learningRows(S7.readSplitM7());
  return M7.buildContext(matches, M7.makeFolds(matches, M7.m6LearningFiles()));
}

async function main() {
  const t0 = Date.now();
  const ctx = loadCtx();
  const nw = Math.max(1, Math.min(5, os.cpus().length - 2));
  console.log(`# M7 ceiling model (boosted trees, report only; cross-validated learning results, not a test)\n`);
  console.log(`Settings (fixed, no tuning): ${JSON.stringify(SETTINGS)}; ${NF} inputs; ${M7.FOLDS} folds on ${nw} worker threads.`);
  const folds = Array.from({ length: M7.FOLDS }, (_, k) => k);
  const chunks = Array.from({ length: nw }, (_, w) => folds.filter(k => k % nw === w)).filter(c => c.length);
  const parts = (await Promise.all(chunks.map(ks => new Promise((resolve, reject) => {
    const wk = new Worker(__filename, { workerData: { folds: ks } });
    wk.once('message', resolve); wk.once('error', reject);
    wk.once('exit', c => { if (c) reject(new Error('worker exited with ' + c)); });
  })))).flat();
  const p = ctx.rounds.map(() => null), pLate = ctx.rounds.map(() => null);
  for (const x of parts) { p[x.ri] = Float64Array.from(x.p); pLate[x.ri] = x.pLate; }
  const scores = M7.scoresOf(ctx, p, pLate);
  const fit = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'replays', 'm7-fit.json'), 'utf8'));
  const K = M7.K_INTERVAL;
  const mean = s => { const v = s.map(x => x.main).filter(x => x !== null); return v.reduce((a, b) => a + b, 0) / v.length; };
  const d = (a, b, key = 'main') => M7.pairedOf(ctx, a, b, key);
  const fmt = x => `${x.mean.toFixed(4)} ± ${x.se.toFixed(4)} (1 SE) [${(x.mean - K * x.se).toFixed(4)}, ${(x.mean + K * x.se).toFixed(4)}]`;
  console.log(`\nMain score (out of fold, ${ctx.scored.length} scored rounds): boosted trees ${mean(scores).toFixed(4)}; ${fit.chosenName} ${mean(fit.chosenScores).toFixed(4)}; evalFitted ${mean(fit.fixedScores.evalFitted).toFixed(4)}.`);
  console.log(`- boosted trees − ${fit.chosenName}: ${fmt(d(scores, fit.chosenScores))}`);
  console.log(`- boosted trees − evalFitted: ${fmt(d(scores, fit.fixedScores.evalFitted))}`);
  console.log(`- early (t < 20 s), boosted trees − 50%: ${fmt(d(scores, fit.fixedScores.half, 'early'))}`);
  console.log(`- danger, boosted trees − ${fit.chosenName}: ${fmt(d(scores, fit.chosenScores, 'danger'))}`);
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);
  fs.writeFileSync(path.join(__dirname, '..', 'replays', 'm7-ceiling.json'), JSON.stringify({ settings: SETTINGS, main: mean(scores), scores }));
}

if (isMainThread && require.main === module) main().catch(e => { console.error(e.stack || e); process.exit(1); });
else if (!isMainThread) { const ctx = loadCtx(); parentPort.postMessage(workerData.folds.flatMap(k => runFold(ctx, k).map(x => ({ ri: x.ri, p: Array.from(x.p), pLate: x.pLate })))); }
module.exports = { SETTINGS, inputs, train, predictF, predictP, NF };
