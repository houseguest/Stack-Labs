/* M6: fitting the eval on real outcomes. Node only, no dependencies.
   - Moments: every whole second of a round (positionAtFrame) until the loser's last piece. Each round's moments
     share a total weight of 1, so every round counts the same.
   - Features: M3's raw measurements (eval.js features().raw), player 0's value minus player 1's, each oriented so its
     M3 weight is positive. m[k] = M3's weight in lines per unit. A model's logit is sum(beta[k] * x[k]) (times the
     early factor in candidate E); M3 itself is beta = m * ln(3) / 10.
   - Fit: weighted logistic regression, no constant term (so swapping the players negates the logit exactly), with the
     penalty lambda * sum((spread[k] * (beta[k] - c * m[k] * ln3/10))^2) added to the mean log loss per round.
     spread[k] = root mean square of feature k on the training rows (round-weighted), so rescaling a feature changes
     nothing. c (the shared scale) is fitted too. lambda = Infinity is the scale-only model (beta = c * M3).
   - Signs: no beta may be negative (the opposite way from M3). One that wants to be is set to 0 and the rest refitted.
   - Scores: time-averaged log loss per round (the main score), early (t < 20 s) log loss, Brier, leader won, time
     bins; means over rounds; 95% intervals by resampling whole groups (seeded). */
'use strict';
const fs = require('fs');
const TT = require('./adapters/ttrm.js');
const T = require('./timeline.js');
const E = require('./eval.js');
const CONFIG = require('./config.js');
const SP = require('./split.js');

const LN3_10 = Math.log(3) / 10;   // logit per line in M3's scale (10 lines = 3:1)
const GRID_FRAMES = 60;            // one moment per second
const EARLY_SECONDS = 20;
const CLIP = 1e-6;
const BINS = [['0-10 s', 0, 10], ['10-20 s', 10, 20], ['20-40 s', 20, 40], ['40-80 s', 40, 80], ['80+ s', 80, Infinity]];
const LAMBDAS = [0, 0.001, 0.003, 0.01, 0.03, 0.1, 0.3, 1, 3, Infinity];
const KNEES = [6, 8, 10];
const EARLY_T = [20, 40];
const E_GRID = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
const RAW_KEYS = ['safeRows', 'dirtyRows', 'bumpiness', 'surge', 'b2b', 'combo', 'wellRows', 'ready', 'recentOutput', 'attack'];

// ---- Moments ----

const pick = raw => RAW_KEYS.map(k => (k === 'ready' ? (raw.ready ? 1 : 0) : k === 'surge' ? (raw.surge || 0) : raw[k]));

// One moment: both players' raw features and each model's P(player 0). models = { name: cfg }.
function momentAt(tl, frame, models = {}) {
  const pos = E.positionAtFrame(tl, frame, CONFIG);
  const raw = pos.players.map(ps => pick(E.features(ps, frame, CONFIG.eval).raw));
  const p = {};
  for (const [name, cfg] of Object.entries(models)) p[name] = E.evaluate(pos, cfg).p[0];
  p.net = E.winChance(pos.players[0].attack - pos.players[1].attack, CONFIG.eval.linesFor3to1)[0];
  return { frame, t: frame / 60, raw, p };
}

// Skip rule (as check-eval.js): rounds with a disconnect or without a winner.
function usable(tl) {
  if (tl.players.some(p => p.end && p.end.reason === 'disconnect')) return 'disconnect';
  if (tl.winner === null) return 'no winner';
  return null;
}

// Every moment of a round: t = 1 s, 2 s, ... before the loser's end. Checkpoints (M3's report): 25/50/75% and 3 s
// before the end, only for comparison with M3.
function roundMoments(tl, models = {}, withCheckpoints = false) {
  const len = T.endOf(tl, 1 - tl.winner).frame;
  const moments = [];
  for (let f = GRID_FRAMES; f < len; f += GRID_FRAMES) moments.push(momentAt(tl, f, models));
  const out = { winner: tl.winner, len, moments };
  if (withCheckpoints) {
    out.checkpoints = [Math.floor(len * 0.25), Math.floor(len * 0.5), Math.floor(len * 0.75), Math.max(0, len - 180)]
      .map(f => momentAt(tl, f, models).p);
  }
  return out;
}

// Rounds of one side of the split. final and top need allowTest (only test-eval.js passes it, after its guards).
function loadRounds(split, side, { models = {}, allowTest = false, checkpoints = false, log = () => {} } = {}) {
  if (side !== 'learning' && !allowTest) throw new Error(`refusing to load the ${side} side: only test-eval.js may, once`);
  const files = SP.filesFor(split, side);
  const rounds = [], skipped = [];
  files.forEach((f, k) => {
    log(`opened ${f.folder === 'old' ? 'replays' : f.file.split('/').slice(0, -1).join('/')} file, ${side} match ${k + 1} of ${files.length}`);
    const json = JSON.parse(fs.readFileSync(f.path, 'utf8'));
    TT.readReplay(json).rounds.forEach((_, r) => {
      const tl = TT.rebuildRound(json, r).timeline;
      const label = `${side} match ${k + 1} round ${r + 1}`;
      const why = usable(tl);
      if (why) { skipped.push(`${label} (${why})`); return; }
      rounds.push(Object.assign({ label, match: k, group: f.group }, roundMoments(tl, models, checkpoints)));
    });
  });
  return { rounds, skipped, files: files.length };
}

// ---- Rows and features ----

// Row-level data shared by every model: label, weight, time, round index, group.
function rowsOf(rounds) {
  const n = rounds.reduce((s, r) => s + r.moments.length, 0);
  const rows = { n, y: new Float64Array(n), w: new Float64Array(n), t: new Float64Array(n), round: new Int32Array(n), groups: rounds.map(r => r.group) };
  let i = 0;
  rounds.forEach((r, ri) => {
    for (const mo of r.moments) {
      rows.y[i] = r.winner === 0 ? 1 : 0;
      rows.w[i] = 1 / r.moments.length;
      rows.t[i] = mo.t;
      rows.round[i] = ri;
      i++;
    }
  });
  return rows;
}

// Feature definitions: per-player value from the raw array, and M3's weight (lines per unit) from config.js.
function featureDefs(spec, w = CONFIG.eval) {
  const R = Object.fromEntries(RAW_KEYS.map((k, i) => [k, i]));
  const comboCap = w.combo.max / w.combo.perLevel;
  const dangerRows = spec.knee || w.space.dangerRows;
  const space = spec.kind === 'D'
    ? [['spaceLinear', v => v[R.safeRows], 1], ['danger', v => -Math.max(0, dangerRows - v[R.safeRows]), w.space.dangerExtra]]
    : [['space', v => v[R.safeRows] - w.space.dangerExtra * Math.max(0, w.space.dangerRows - v[R.safeRows]), 1]];
  if (spec.kind === 'N') return [['netGarbage', v => v[R.attack], w.netGarbage]];
  return space.concat([
    ['dirtyRows', v => -v[R.dirtyRows], w.dirtyRow],
    ['bumpiness', v => -v[R.bumpiness], w.bumpiness],
    ['surge', v => v[R.surge], w.surge],
    ['b2b', v => (v[R.b2b] >= 0 ? 1 : 0), w.b2b],
    ['combo', v => Math.min(comboCap, Math.max(0, v[R.combo])), w.combo.perLevel],
    ['wellRows', v => Math.min(w.wellRows.maxRows, v[R.wellRows]), w.wellRows.perRow],
    ['ready', v => v[R.ready], w.ready],
    ['pace', v => v[R.recentOutput], w.pace.perLine],
    ['netGarbage', v => v[R.attack], w.netGarbage]
  ]);
}

// Design matrix for spec = { kind: 'C' | 'D' | 'N', knee }: X (n x K, row-major), names, m (lines per unit).
function matrix(rounds, spec) {
  const defs = featureDefs(spec);
  const K = defs.length;
  const n = rounds.reduce((s, r) => s + r.moments.length, 0);
  const X = new Float64Array(n * K);
  let i = 0;
  for (const r of rounds) {
    for (const mo of r.moments) {
      defs.forEach(([, f], k) => { X[i * K + k] = f(mo.raw[0]) - f(mo.raw[1]); });
      i++;
    }
  }
  return { X, K, n, names: defs.map(d => d[0]), m: defs.map(d => d[2]) };
}

// ---- Fitting ----

const sigmoid = z => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const softplus = z => (z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z)));

// Solves A x = b (A is P x P, row-major array of arrays), Gaussian elimination with partial pivoting.
function solve(A, b) {
  const P = b.length;
  const M = A.map((row, i) => row.concat(b[i]));
  for (let c = 0; c < P; c++) {
    let p = c;
    for (let r = c + 1; r < P; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-300) throw new Error('singular system');
    for (let r = c + 1; r < P; r++) {
      const f = M[r][c] / d;
      if (f) for (let k = c; k <= P; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = Array(P).fill(0);
  for (let r = P - 1; r >= 0; r--) {
    let s = M[r][P];
    for (let k = r + 1; k < P; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

// Weighted root mean square of each column over the rows idx.
function spreads(X, K, w, idx) {
  const s = Array(K).fill(0);
  let W = 0;
  for (const i of idx) {
    W += w[i];
    for (let k = 0; k < K; k++) s[k] += w[i] * X[i * K + k] ** 2;
  }
  return s.map(v => Math.sqrt(v / W));
}

// Newton's method on the columns `cols` of X. data = { X, K, y, w, g (per-row factor or null) }.
// Penalty (lambda > 0): lambda * sum_k (s_k (beta_k - c * ref_k))^2, ref_k = m_k * LN3_10, with c fitted.
// Returns { beta (per column in cols), c, objective }.
function newton(data, idx, cols, lambda, ref, s) {
  const { X, K, y, w, g } = data;
  const withC = lambda > 0;
  const P = cols.length + (withC ? 1 : 0);
  let W = 0;
  for (const i of idx) W += w[i];
  const theta = Array(P).fill(0);
  const objective = th => {
    let loss = 0;
    for (const i of idx) {
      let z = 0;
      for (let j = 0; j < cols.length; j++) z += th[j] * X[i * K + cols[j]];
      if (g) z *= g[i];
      loss += w[i] * (softplus(z) - y[i] * z);
    }
    loss /= W;
    if (withC) {
      const c = th[P - 1];
      for (let j = 0; j < cols.length; j++) loss += lambda * (s[cols[j]] * (th[j] - c * ref[cols[j]])) ** 2;
    }
    return loss;
  };
  let obj = objective(theta);
  for (let iter = 0; iter < 100; iter++) {
    const grad = Array(P).fill(0);
    const H = Array.from({ length: P }, () => Array(P).fill(0));
    const xi = Array(cols.length);
    for (const i of idx) {
      let z = 0;
      const gi = g ? g[i] : 1;
      for (let j = 0; j < cols.length; j++) { xi[j] = X[i * K + cols[j]] * gi; z += theta[j] * xi[j]; }
      const p = sigmoid(z), wi = w[i] / W, r = wi * (p - y[i]), h = wi * p * (1 - p);
      for (let a = 0; a < cols.length; a++) {
        if (!xi[a]) continue;
        grad[a] += r * xi[a];
        for (let b = a; b < cols.length; b++) H[a][b] += h * xi[a] * xi[b];
      }
    }
    for (let a = 0; a < cols.length; a++) for (let b = 0; b < a; b++) H[a][b] = H[b][a];
    if (withC) {
      const c = theta[P - 1];
      for (let j = 0; j < cols.length; j++) {
        const k = cols[j], s2 = s[k] ** 2, d = theta[j] - c * ref[k];
        grad[j] += 2 * lambda * s2 * d;
        grad[P - 1] -= 2 * lambda * s2 * ref[k] * d;
        H[j][j] += 2 * lambda * s2;
        H[j][P - 1] -= 2 * lambda * s2 * ref[k];
        H[P - 1][j] -= 2 * lambda * s2 * ref[k];
        H[P - 1][P - 1] += 2 * lambda * s2 * ref[k] ** 2;
      }
    }
    for (let a = 0; a < P; a++) H[a][a] += 1e-12;
    const step = solve(H, grad);
    let t = 1, next, nobj;
    for (let half = 0; half < 40; half++) {
      next = theta.map((v, a) => v - t * step[a]);
      nobj = objective(next);
      if (nobj <= obj + 1e-15) break;
      t /= 2;
    }
    const moved = Math.max(...step.map(v => Math.abs(v * t)));
    for (let a = 0; a < P; a++) theta[a] = next[a];
    const done = obj - nobj < 1e-14 && moved < 1e-9;
    obj = nobj;
    if (done) break;
  }
  return { beta: theta.slice(0, cols.length), c: withC ? theta[P - 1] : null, objective: obj };
}

// One fit with the sign limit. Returns { beta (all K, logit per unit), zeroed: [column names], objective, c }.
// lambda = Infinity: the scale-only fit, beta = c * ref (one column z = sum ref_k x_k).
function fitSigned(data, idx, lambda, names, m) {
  const { X, K } = data;
  const ref = m.map(v => v * LN3_10);
  if (lambda === Infinity) {
    const z = new Float64Array(data.y.length);
    for (const i of idx) { let s = 0; for (let k = 0; k < K; k++) s += ref[k] * X[i * K + k]; z[i] = s; }
    const r = newton(Object.assign({}, data, { X: z, K: 1 }), idx, [0], 0, [1], [1]);
    const c = Math.max(0, r.beta[0]);
    return { beta: ref.map(v => c * v), c, zeroed: c > 0 ? [] : names.slice(), objective: r.objective };
  }
  const s = spreads(X, K, data.w, idx);
  let cols = names.map((_, k) => k).filter(k => s[k] > 0); // a feature that never differs can't be fitted
  const zeroed = names.filter((_, k) => !(s[k] > 0));
  for (;;) {
    const r = newton(data, idx, cols, lambda, ref, s);
    let worst = -1, worstVal = 0;
    r.beta.forEach((b, j) => { const v = b * s[cols[j]]; if (v < worstVal) { worstVal = v; worst = j; } });
    if (worst < 0) {
      const beta = Array(K).fill(0);
      cols.forEach((k, j) => { beta[k] = r.beta[j]; });
      return { beta, c: r.c, zeroed, objective: r.objective };
    }
    zeroed.push(names[cols[worst]]);
    cols = cols.filter((_, j) => j !== worst);
    if (!cols.length) return { beta: Array(K).fill(0), c: null, zeroed, objective: Math.log(2) };
  }
}

const earlyFactors = (t, e, T) => Float64Array.from(t, x => e + (1 - e) * Math.min(1, x / T));

// A full fit for one setting: { lambda, earlyT (null = no early factor) }. With earlyT, e is fitted by profiling
// over E_GRID (the lowest penalised training objective).
function fitSetting(mat, rows, idx, setting) {
  const base = { X: mat.X, K: mat.K, y: rows.y, w: rows.w, g: null };
  if (!setting.earlyT) return Object.assign(fitSigned(base, idx, setting.lambda, mat.names, mat.m), { e: null });
  let best = null;
  for (const e of E_GRID) {
    const g = earlyFactors(rows.t, e, setting.earlyT);
    const r = fitSigned(Object.assign({}, base, { g }), idx, setting.lambda, mat.names, mat.m);
    if (!best || r.objective < best.objective) best = Object.assign(r, { e });
  }
  return best;
}

// P(player 0) on rows idx from a fit.
function predictInto(out, mat, rows, idx, fit, earlyT) {
  for (const i of idx) {
    let z = 0;
    for (let k = 0; k < mat.K; k++) z += fit.beta[k] * mat.X[i * mat.K + k];
    if (earlyT) z *= fit.e + (1 - fit.e) * Math.min(1, rows.t[i] / earlyT);
    out[i] = sigmoid(z);
  }
}

// Leave-one-group-out cross-validation. Returns { p (out-of-fold P(player 0) per row), zeroCounts }.
function crossValidate(mat, rows, setting) {
  const p = new Float64Array(rows.n);
  const zeroCounts = {};
  const groups = [...new Set(rows.groups)];
  for (const g of groups) {
    const train = [], test = [];
    for (let i = 0; i < rows.n; i++) (rows.groups[rows.round[i]] === g ? test : train).push(i);
    const fit = fitSetting(mat, rows, train, setting);
    for (const z of fit.zeroed) zeroCounts[z] = (zeroCounts[z] || 0) + 1;
    predictInto(p, mat, rows, test, fit, setting.earlyT);
  }
  return { p, zeroCounts, folds: groups.length };
}

// ---- Scores ----

const clip = p => Math.min(1 - CLIP, Math.max(CLIP, p));

// Per-round scores from P(player 0) per row: main (time-averaged log loss), early (t < 20 s), brier, leader, bins.
function roundScores(rows, p0, nRounds) {
  const acc = Array.from({ length: nRounds }, () => ({ ll: 0, n: 0, ell: 0, en: 0, br: 0, ld: 0, bins: BINS.map(() => [0, 0]) }));
  for (let i = 0; i < rows.n; i++) {
    const a = acc[rows.round[i]];
    const pw = rows.y[i] ? p0[i] : 1 - p0[i];
    const ll = -Math.log(clip(pw));
    a.ll += ll; a.n++;
    a.br += (1 - pw) ** 2;
    a.ld += pw > 0.5 ? 1 : pw === 0.5 ? 0.5 : 0;
    if (rows.t[i] < EARLY_SECONDS) { a.ell += ll; a.en++; }
    BINS.forEach(([, lo, hi], b) => { if (rows.t[i] >= lo && rows.t[i] < hi) { a.bins[b][0] += ll; a.bins[b][1]++; } });
  }
  return acc.map(a => ({
    main: a.ll / a.n, early: a.en ? a.ell / a.en : null, brier: a.br / a.n, leader: a.ld / a.n,
    bins: a.bins.map(([s, n]) => (n ? s / n : null))
  }));
}

// Seeded random numbers (mulberry32), so intervals are the same on every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Mean of per-round values with a 95% interval from resampling whole groups. values[i] = null rounds are left out.
function bootstrap(values, groups, { reps = 2000, seed = 6 } = {}) {
  const keep = values.map((v, i) => [v, groups[i]]).filter(([v]) => v !== null && v !== undefined);
  const byGroup = new Map();
  for (const [v, g] of keep) { if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g).push(v); }
  const sums = [...byGroup.values()].map(vs => [vs.reduce((s, x) => s + x, 0), vs.length]);
  const mean = keep.reduce((s, [v]) => s + v, 0) / keep.length;
  const rand = rng(seed);
  const stats = [];
  for (let r = 0; r < reps; r++) {
    let s = 0, n = 0;
    for (let k = 0; k < sums.length; k++) { const [gs, gn] = sums[Math.floor(rand() * sums.length)]; s += gs; n += gn; }
    stats.push(s / n);
  }
  stats.sort((a, b) => a - b);
  const mu = stats.reduce((s, x) => s + x, 0) / reps;
  const se = Math.sqrt(stats.reduce((s, x) => s + (x - mu) ** 2, 0) / (reps - 1));
  return { mean, lo: stats[Math.floor(0.025 * reps)], hi: stats[Math.ceil(0.975 * reps) - 1], se, rounds: keep.length, groups: sums.length };
}

// Paired: the per-round difference a - b of one score, resampled together.
function pairedDiff(a, b, key, groups, opts) {
  return bootstrap(a.map((x, i) => (x[key] === null || b[i][key] === null ? null : x[key] - b[i][key])), groups, opts);
}

// Calibration: P of the favoured player in 10-point bins, against how often they won. Rows count by their round
// weight (each round totals 1). Exact 50% rows are left out.
function calibration(rows, p0) {
  const bins = Array.from({ length: 5 }, (_, b) => ({ from: 50 + 10 * b, to: 60 + 10 * b, w: 0, pred: 0, won: 0, moments: 0 }));
  for (let i = 0; i < rows.n; i++) {
    if (p0[i] === 0.5) continue;
    const fav = p0[i] > 0.5 ? p0[i] : 1 - p0[i];
    const favWon = (p0[i] > 0.5) === (rows.y[i] === 1);
    const b = bins[Math.min(4, Math.floor((fav - 0.5) * 10))];
    b.w += rows.w[i]; b.pred += rows.w[i] * fav; b.won += rows.w[i] * (favWon ? 1 : 0); b.moments++;
  }
  return bins.map(b => ({ from: b.from, to: b.to, moments: b.moments, weight: b.w, predicted: b.w ? b.pred / b.w : null, actual: b.w ? b.won / b.w : null }));
}

// ---- The frozen model ----

// Fitted beta (logit per unit) -> an eval config block in M3's format (weights in lines, 10 lines = 3:1).
function toEvalConfig(spec, names, beta, e, earlyT, digits = 4) {
  const r = v => (v === 0 ? 0 : Number(v.toPrecision(digits)));
  const w = Object.fromEntries(names.map((n, k) => [n, r(beta[k] / LN3_10)]));
  const m3 = CONFIG.eval;
  const cfg = {
    linesFor3to1: m3.linesFor3to1,
    space: spec.kind === 'D'
      ? { rows: m3.space.rows, dangerRows: spec.knee, dangerExtra: w.danger, perRow: w.spaceLinear }
      : { rows: m3.space.rows, dangerRows: m3.space.dangerRows, dangerExtra: r(w.space * m3.space.dangerExtra), perRow: w.space },
    dirtyRow: w.dirtyRows,
    bumpiness: w.bumpiness,
    surge: w.surge,
    b2b: w.b2b,
    combo: { perLevel: w.combo, max: r(w.combo * m3.combo.max / m3.combo.perLevel) },
    wellRows: { perRow: w.wellRows, maxRows: m3.wellRows.maxRows },
    ready: w.ready,
    pace: { windowFrames: m3.pace.windowFrames, perLine: w.pace },
    netGarbage: w.netGarbage
  };
  if (earlyT) cfg.early = { startFactor: e, fullAtFrames: earlyT * 60 };
  return cfg;
}

// beta (logit per unit) back from a config block, for the columns of spec. Inverse of toEvalConfig.
function betaFromConfig(spec, names, cfg) {
  const w = {
    space: cfg.space.perRow, spaceLinear: cfg.space.perRow, danger: cfg.space.dangerExtra, dirtyRows: cfg.dirtyRow,
    bumpiness: cfg.bumpiness, surge: cfg.surge, b2b: cfg.b2b, combo: cfg.combo.perLevel, wellRows: cfg.wellRows.perRow,
    ready: cfg.ready, pace: cfg.pace.perLine, netGarbage: cfg.netGarbage
  };
  return names.map(n => w[n] * LN3_10);
}

// ---- Test verdict and run guard (pure) ----

// diffs: { m3, net, half }: paired (model - other) main-score intervals; early: (model - 50%) for t < 20 s.
function verdict({ diffs, early }, guardMargin = 0.03) {
  const earlyOk = early.hi < guardMargin;
  const worse = Object.entries(diffs).filter(([, d]) => d.mean > 0).map(([k]) => k);
  if (worse.length || !earlyOk) {
    return { verdict: 'fail', reason: [worse.length ? `scored worse than ${worse.join(', ')}` : null, earlyOk ? null : `early guard broken (top of interval ${early.hi.toFixed(3)} >= +${guardMargin})`].filter(Boolean).join('; ') };
  }
  const open = Object.entries(diffs).filter(([, d]) => !(d.hi < 0)).map(([k]) => k);
  if (open.length) return { verdict: 'inconclusive', reason: `scored better on all three, but the interval vs ${open.join(', ')} includes 0` };
  return { verdict: 'pass', reason: 'better than M3, net garbage and 50% with every interval below 0, and the early guard holds' };
}

// May test-eval.js run on this side? dirty = uncommitted eval.js/config.js changes; log = earlier runs.
function guardRun({ side, again = false, dirty = [], log = [] }) {
  if (side === 'learning') return { ok: true, rehearsal: true, repeat: false };
  if (dirty.length) return { ok: false, reason: `uncommitted changes in ${dirty.join(', ')}: commit the frozen model first` };
  const before = log.filter(e => e.side === side);
  if (before.length && !again) return { ok: false, reason: `the ${side} test already ran (${before.length}x, first at ${before[0].when}); pass --again to repeat it, and the output will say so` };
  return { ok: true, rehearsal: false, repeat: before.length > 0 };
}

// Where test-eval.js saves a report: dir/m6-test-<side>, or -run2, -run3, ... if a test report already exists, so a
// test report is never overwritten. The learning rehearsal reuses its name.
function reportBase(dir, side, rehearsal) {
  const base = require('path').join(dir, `m6-test-${side}`);
  if (rehearsal) return base;
  let name = base;
  for (let k = 2; fs.existsSync(name + '.json') || fs.existsSync(name + '.md'); k++) name = `${base}-run${k}`;
  return name;
}

module.exports = {
  LN3_10, GRID_FRAMES, EARLY_SECONDS, BINS, LAMBDAS, KNEES, EARLY_T, E_GRID, RAW_KEYS,
  momentAt, roundMoments, loadRounds, usable, rowsOf, featureDefs, matrix,
  solve, spreads, newton, fitSigned, fitSetting, predictInto, crossValidate, earlyFactors, sigmoid,
  roundScores, bootstrap, pairedDiff, calibration, rng, toEvalConfig, betaFromConfig, verdict, guardRun, reportBase
};
