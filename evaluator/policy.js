/* The strong-player move model. Node or browser; no engine code.

   For one placement, every listed move gets a score = sum of w_j * (feature_j - mean_j) / sd_j, and
   P(move) = e^score / (sum of e^score over the listed moves): a conditional logit, fitted on what strong players
   picked (fit-policy.js). Two models with the same features:
   - full: every feature, including the 2-piece score (v2); used for the moves of the piece in play;
   - oneply: without v2; used inside the look-ahead, where a 2-piece score for every child would cost one more
     expansion per child.
   Features come only from the mover's side right after the move (no peeking). Topping-out moves aren't scored.

   measures(rows, b2b) -> the board numbers a move's features compare against.
   featuresOf(before, k) -> one move's features (FEATURES order, without v2), k = { board, meas, incoming, attack,
     sent, lines, piece, spin, fromHold, cells, combo, p }.
   score(model, x), plausible(scores, p), fit(...): see below. */
(function (root) {
  'use strict';
  const E = root.StackEval || require('./eval.js');
  const T = root.StackTimeline || require('./timeline.js');

  const FEATURES = ['safeRows', 'dirtyAdded', 'coveredAdded', 'bumpDelta', 'wellRows', 'wellCovered', 'tsdSlot', 'quadWell',
    'maxHeight', 'landing', 'clear1', 'clear2', 'clear3', 'clear4', 'tspinFull', 'tspinMini', 'nonTSpin', 'allClear',
    'b2bBroken', 'b2bUp', 'combo', 'attack', 'cancelled', 'hold', 'p1', 'v2'];
  const ONEPLY = FEATURES.slice(0, -1);
  // Plain words for each feature (fit-policy.js's report).
  const MEANING = {
    safeRows: 'one more safe row after the move (20 - height - incoming)', dirtyAdded: 'one more dirty row (row with a covered hole)',
    coveredAdded: 'one more covered empty cell', bumpDelta: 'one more row of bumpiness', wellRows: 'one more well row',
    wellCovered: 'covering a well of 2+ rows without clearing', tsdSlot: 'a TSD slot on the board', quadWell: 'a quad well on the board',
    maxHeight: 'one row higher stack', landing: 'the piece landing one row higher', clear1: 'clearing a single', clear2: 'clearing a double',
    clear3: 'clearing a triple', clear4: 'clearing a quad', tspinFull: 'a T-spin clear', tspinMini: 'a T-spin mini clear',
    nonTSpin: 'a non-T spin clear', allClear: 'an all clear', b2bBroken: 'breaking B2B', b2bUp: 'raising B2B', combo: 'one more combo level',
    attack: 'one more line of attack', cancelled: 'one more line of own garbage cancelled', hold: 'using hold',
    p1: 'one more unit of eval log-odds after the move (about 9 lines of eval)', v2: 'one more unit of log-odds in the 2-piece score'
  };

  const WIDTH = 10;
  function coveredCells(rows) {
    const covered = Array(WIDTH).fill(false);
    let n = 0;
    for (const r of rows) for (let x = 0; x < WIDTH; x++) { if (r[x] !== '.') covered[x] = true; else if (covered[x]) n++; }
    return n;
  }

  function measures(rows, b2b) {
    return { covered: coveredCells(rows), dirty: E.dirtyRows(rows), bump: E.bumpiness(rows), well: E.wellRows(rows), height: T.stackHeight(rows), b2b };
  }

  const logit = p => { const q = Math.min(1 - 1e-4, Math.max(1e-4, p)); return Math.log(q / (1 - q)); };

  function featuresOf(before, k) {
    const m = k.meas, n = k.lines || 0, sp = n > 0 ? k.spin : null;
    const landing = k.cells.reduce((s, c) => s + (k.board.length - c[1]), 0) / k.cells.length;
    return [
      20 - m.height - k.incoming,
      m.dirty - before.dirty,
      m.covered - before.covered,
      m.bump - before.bump,
      m.well,
      before.well >= 2 && m.well < before.well && n === 0 ? 1 : 0,
      E.tsdSlot(k.board) ? 1 : 0,
      E.quadWell(k.board) ? 1 : 0,
      m.height,
      landing,
      n === 1 ? 1 : 0, n === 2 ? 1 : 0, n === 3 ? 1 : 0, n >= 4 ? 1 : 0,
      k.piece === 'T' && sp === 'full' ? 1 : 0,
      k.piece === 'T' && sp === 'mini' ? 1 : 0,
      k.piece !== 'T' && sp ? 1 : 0,
      n > 0 && m.height === 0 ? 1 : 0,
      before.b2b >= 0 && m.b2b < 0 ? 1 : 0,
      m.b2b > before.b2b ? 1 : 0,
      Math.max(0, k.combo),
      k.attack,
      k.attack - k.sent,
      k.fromHold ? 1 : 0,
      logit(k.p)
    ];
  }

  // model = { mean, sd, w } (standardised weights). x = raw features, same length as w.
  function score(model, x) {
    let s = 0;
    for (let j = 0; j < model.w.length; j++) s += model.w[j] * (x[j] - model.mean[j]) / model.sd[j];
    return s;
  }

  function softmax(scores) {
    const m = Math.max(...scores);
    const e = scores.map(s => Math.exp(s - m));
    const z = e.reduce((a, b) => a + b, 0);
    return e.map(v => v / z);
  }

  // Indices of the fewest moves, best first by score, whose probabilities add up to at least p.
  function plausible(scores, p) {
    const prob = softmax(scores);
    const order = scores.map((_, i) => i).sort((a, b) => prob[b] - prob[a] || a - b);
    const out = [];
    let cum = 0;
    for (const i of order) { out.push(i); cum += prob[i]; if (cum >= p - 1e-12) break; }
    return out;
  }

  // ---- Fitting: penalised conditional logit by Newton's method (no dependencies) ----
  // data: [{ X: Float64Array or Float32Array (n * d, row-major, standardised), n, y (index picked), w (weight) }].
  // Maximises sum_i w_i * log P_i(y_i) / sum_i w_i - lambda / 2 * |beta|^2. Returns beta.
  function fit(data, d, lambda, { start = null, maxIter = 50, tol = 1e-9 } = {}) {
    let beta = start ? Float64Array.from(start) : new Float64Array(d);
    const W = data.reduce((s, c) => s + c.w, 0);
    const objective = b => {
      let ll = 0;
      for (const c of data) {
        let m = -Infinity;
        const s = new Float64Array(c.n);
        for (let i = 0; i < c.n; i++) { let v = 0; for (let j = 0; j < d; j++) v += b[j] * c.X[i * d + j]; s[i] = v; if (v > m) m = v; }
        let z = 0;
        for (let i = 0; i < c.n; i++) z += Math.exp(s[i] - m);
        ll += c.w * (s[c.y] - m - Math.log(z));
      }
      let pen = 0;
      for (let j = 0; j < d; j++) pen += b[j] * b[j];
      return ll / W - lambda / 2 * pen;
    };
    let f = objective(beta);
    for (let it = 0; it < maxIter; it++) {
      const g = new Float64Array(d), H = new Float64Array(d * d);
      for (const c of data) {
        const s = new Float64Array(c.n);
        let m = -Infinity;
        for (let i = 0; i < c.n; i++) { let v = 0; for (let j = 0; j < d; j++) v += beta[j] * c.X[i * d + j]; s[i] = v; if (v > m) m = v; }
        let z = 0;
        for (let i = 0; i < c.n; i++) { s[i] = Math.exp(s[i] - m); z += s[i]; }
        const mean = new Float64Array(d);
        for (let i = 0; i < c.n; i++) { const p = s[i] / z; s[i] = p; for (let j = 0; j < d; j++) mean[j] += p * c.X[i * d + j]; }
        const wn = c.w / W;
        for (let j = 0; j < d; j++) g[j] += wn * (c.X[c.y * d + j] - mean[j]);
        for (let i = 0; i < c.n; i++) {
          const p = s[i] * wn;
          if (p < 1e-12) continue;
          for (let j = 0; j < d; j++) {
            const dj = c.X[i * d + j] - mean[j];
            if (dj === 0) continue;
            const pdj = p * dj;
            for (let k = j; k < d; k++) H[j * d + k] += pdj * (c.X[i * d + k] - mean[k]);
          }
        }
      }
      for (let j = 0; j < d; j++) { g[j] -= lambda * beta[j]; H[j * d + j] += lambda; for (let k = 0; k < j; k++) H[j * d + k] = H[k * d + j]; }
      const step = solve(H, g, d);   // H is the negative Hessian (positive definite with lambda > 0)
      let t = 1, next, fn;
      for (let ls = 0; ls < 30; ls++) {
        next = beta.map((b, j) => b + t * step[j]);
        fn = objective(next);
        if (fn >= f - 1e-15) break;
        t /= 2;
      }
      const gain = fn - f;
      beta = next; f = fn;
      if (gain < tol) break;
    }
    return Array.from(beta);
  }

  // Solves A x = b (A symmetric positive definite, d x d) by Cholesky.
  function solve(A, b, d) {
    const L = new Float64Array(d * d);
    for (let i = 0; i < d; i++) {
      for (let j = 0; j <= i; j++) {
        let s = A[i * d + j];
        for (let k = 0; k < j; k++) s -= L[i * d + k] * L[j * d + k];
        L[i * d + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j * d + j];
      }
    }
    const y = new Float64Array(d), x = new Float64Array(d);
    for (let i = 0; i < d; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * d + k] * y[k]; y[i] = s / L[i * d + i]; }
    for (let i = d - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < d; k++) s -= L[k * d + i] * x[k]; x[i] = s / L[i * d + i]; }
    return x;
  }

  const api = { FEATURES, ONEPLY, MEANING, coveredCells, measures, featuresOf, logit, score, softmax, plausible, fit };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackPolicy = api;
})(typeof window !== 'undefined' ? window : globalThis);
