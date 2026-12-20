/* M7: refitting the eval on the new matches. Node only, no dependencies.
   - Folds: learning players in 10 folds (split-m7.js assignPlayers, equal shares, own salt). Fold k scores the matches
     whose two players are both in fold k, except M6's 24 learning matches (never scored: evalFitted saw them); its
     training is every learning match with no fold-k player. Other matches only train.
   - Error bars: the dyadic cluster-robust SE. Matches sharing a player are correlated, others independent. From
     per-match sums of residuals: Var = (sum over players of P_p^2 - sum over player pairs of Q_d^2) / N^2, where P_p
     (Q_d) is the sum of the residual sums of the matches with player p (between exactly the pair d). Never below the
     match-level variance. Intervals = mean +- K_INTERVAL x SE (K_INTERVAL from the coverage simulation); the
     one-SE rules use 1 x SE.
   - Rows: one per second per usable round, both players' raw measurements (RAW), learning only, cached per match in
     replays/m7-rows/learning/ with a stamp of the code that makes them. Scores use evaluate()'s exact arithmetic.
   - Usage: node evaluator/m7.js coverage   (the coverage simulation that fixes K_INTERVAL; reads player graphs only)
            node evaluator/m7.js rows       (builds the learning rows cache) */
'use strict';
const fs = require('fs');
const path = require('path');
const S7 = require('./split-m7.js');

const FOLDS = 10;
const FOLD_SALT = 'stack-lab-m7-folds-1';
const GROUP_ORDER = ['x+', 'x', 'u', 'ss', 'strongtop', 'as'];
// The interval multiplier, fixed by `node evaluator/m7.js coverage` before any fitting.
const K_INTERVAL = 2.15;
const REPLAYS = path.join(__dirname, '..', 'replays');

// ---- Folds ----

// M6's learning matches (replays/split.json), by file path relative to replays/.
function m6LearningFiles(file = path.join(REPLAYS, 'split.json')) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  return new Set(s.files.filter(f => f.side === 'learning').map(f => f.file));
}

// files: the learning side's split entries ({ file, players, bucket }). Returns per file { fold (0..9 or null), scored }.
function makeFolds(files, m6Learning, { folds = FOLDS, salt = FOLD_SALT } = {}) {
  const matches = files.map(f => ({ players: f.players, group: f.bucket }));
  const side = S7.assignPlayers(matches, GROUP_ORDER.filter(g => matches.some(m => m.group === g)), Array(folds).fill(1 / folds), salt);
  return files.map(f => {
    const [a, b] = f.players.map(p => side.get(p));
    const fold = a === b ? a : null;
    return { file: f.file, fold, scored: fold !== null && !m6Learning.has(f.file), playerFolds: [a, b] };
  });
}

// ---- Dyadic cluster-robust SE ----

// values[i]: per-round value (null = left out); match[i]: match index of round i; players[m]: [a, b] of match m.
// Returns { mean, se, seMatch, rounds, matches }. Matches with different numbers of rounds are handled by the sums.
function dyadic(values, match, players) {
  let N = 0, sum = 0;
  for (let i = 0; i < values.length; i++) if (values[i] !== null && values[i] !== undefined) { N++; sum += values[i]; }
  if (!N) return { mean: null, se: null, seMatch: null, rounds: 0, matches: 0 };
  const mean = sum / N;
  const S = new Map();
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null || values[i] === undefined) continue;
    S.set(match[i], (S.get(match[i]) || 0) + values[i] - mean);
  }
  return Object.assign({ mean, rounds: N, matches: S.size }, dyadicVar(S, players, N));
}

// S: Map match -> residual sum. Var as in the header, floored at the match-level variance.
function dyadicVar(S, players, N) {
  const P = new Map(), Q = new Map();
  let match = 0;
  for (const [m, s] of S) {
    const [a, b] = players[m];
    P.set(a, (P.get(a) || 0) + s);
    P.set(b, (P.get(b) || 0) + s);
    const d = a < b ? a + '|' + b : b + '|' + a;
    Q.set(d, (Q.get(d) || 0) + s);
    match += s * s;
  }
  let v = 0;
  for (const x of P.values()) v += x * x;
  for (const x of Q.values()) v -= x * x;
  const seMatch = Math.sqrt(match) / N;
  return { se: Math.max(Math.sqrt(Math.max(0, v)) / N, seMatch), seMatch };
}

// Interval from a dyadic result: mean +- k x SE.
const interval = (d, k = K_INTERVAL) => Object.assign({}, d, { k, lo: d.mean - k * d.se, hi: d.mean + k * d.se });

// Product-weight player resampling (for information only): draw players with replacement; a round's weight is the
// product of its two players' draw counts.
function productBootstrap(values, match, players, { reps = 2000, seed = 7 } = {}) {
  const ids = [...new Set(players.flat())];
  const index = new Map(ids.map((p, i) => [p, i]));
  const rand = rng(seed);
  const keep = [];
  for (let i = 0; i < values.length; i++) if (values[i] !== null && values[i] !== undefined) keep.push(i);
  const stats = [];
  const count = new Float64Array(ids.length);
  for (let r = 0; r < reps; r++) {
    count.fill(0);
    for (let j = 0; j < ids.length; j++) count[Math.floor(rand() * ids.length)]++;
    let s = 0, w = 0;
    for (const i of keep) { const [a, b] = players[match[i]]; const wi = count[index.get(a)] * count[index.get(b)]; s += wi * values[i]; w += wi; }
    if (w > 0) stats.push(s / w);
  }
  stats.sort((a, b) => a - b);
  return { lo: stats[Math.floor(0.025 * stats.length)], hi: stats[Math.ceil(0.975 * stats.length) - 1] };
}

// Match-level resampling (for information only).
function matchBootstrap(values, match, { reps = 2000, seed = 8 } = {}) {
  const sums = new Map();
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null || values[i] === undefined) continue;
    const s = sums.get(match[i]) || [0, 0];
    s[0] += values[i]; s[1]++;
    sums.set(match[i], s);
  }
  const list = [...sums.values()];
  const rand = rng(seed);
  const stats = [];
  for (let r = 0; r < reps; r++) {
    let s = 0, n = 0;
    for (let j = 0; j < list.length; j++) { const [gs, gn] = list[Math.floor(rand() * list.length)]; s += gs; n += gn; }
    stats.push(s / n);
  }
  stats.sort((a, b) => a - b);
  return { lo: stats[Math.floor(0.025 * reps)], hi: stats[Math.ceil(0.975 * reps) - 1] };
}

// ---- Random numbers ----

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
function normal(rand) {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

// ---- Coverage simulation (fixes K_INTERVAL; no outcomes, made-up values) ----

const COVERAGE = {
  playerSd: [0, 0.1, 0.25, 0.5, 1],
  variants: ['normal', 'heavy', 'antisym'],
  matchSd: 0.5,
  reps: 4000,
  target: 0.945,
  kFrom: 1.96, kStep: 0.01, kMax: 3.0
};

// graph: [{ players: [a, b], rounds }]. Returns the sorted |mean| / SE ratios of `reps` made-up datasets.
function coverageRatios(graph, playerSd, variant, { reps = COVERAGE.reps, seed = 1, matchSd = COVERAGE.matchSd } = {}) {
  const ids = [...new Set(graph.flatMap(m => m.players))];
  const index = new Map(ids.map((p, i) => [p, i]));
  const ms = graph.map(m => ({ a: index.get(m.players[0]), b: index.get(m.players[1]), n: m.rounds }));
  const players = ms.map(m => [m.a, m.b]);
  const N = ms.reduce((s, m) => s + m.n, 0);
  const rand = rng(seed);
  const u = new Float64Array(ids.length);
  const sums = new Float64Array(ms.length);
  const t3 = () => { const z = normal(rand); let c = 0; for (let j = 0; j < 3; j++) { const x = normal(rand); c += x * x; } return z / Math.sqrt(c / 3) / Math.sqrt(3); };
  const ratios = new Float64Array(reps);
  for (let r = 0; r < reps; r++) {
    for (let p = 0; p < ids.length; p++) u[p] = playerSd * normal(rand);
    let total = 0;
    ms.forEach((m, j) => {
      const base = (variant === 'antisym' ? u[m.a] - u[m.b] : u[m.a] + u[m.b]) + matchSd * normal(rand);
      let s = 0;
      for (let k = 0; k < m.n; k++) s += base + (variant === 'heavy' ? t3() : normal(rand));
      sums[j] = s;
      total += s;
    });
    const mean = total / N;
    const S = new Map();
    ms.forEach((m, j) => S.set(j, sums[j] - m.n * mean));
    const { se } = dyadicVar(S, players, N);
    ratios[r] = Math.abs(mean) / se;
  }
  return Array.from(ratios).sort((a, b) => a - b);
}

const coverageAt = (ratios, k) => { let c = 0; for (const x of ratios) if (x <= k) c++; return c / ratios.length; };

// Runs every setting on every graph and picks the smallest k >= kFrom with coverage >= target everywhere.
function runCoverage(graphs, opts = {}) {
  const C = Object.assign({}, COVERAGE, opts);
  const results = [];
  let seed = 100;
  for (const [name, graph] of Object.entries(graphs)) {
    for (const variant of C.variants) for (const sd of C.playerSd) {
      results.push({ graph: name, variant, playerSd: sd, ratios: coverageRatios(graph, sd, variant, { reps: C.reps, seed: seed++, matchSd: C.matchSd }) });
    }
  }
  let k = C.kFrom;
  while (k <= C.kMax + 1e-9 && results.some(r => coverageAt(r.ratios, k) < C.target)) k = Math.round((k + C.kStep) * 100) / 100;
  const ok = k <= C.kMax + 1e-9;
  return { k: ok ? k : null, ok, results: results.map(r => ({ graph: r.graph, variant: r.variant, playerSd: r.playerSd, at196: coverageAt(r.ratios, 1.96), atK: ok ? coverageAt(r.ratios, k) : null })) };
}

// The two real player graphs: cross-validation scored matches (M6's 24 learning matches left out) and the eval test.
// Reads only split-m7.json (who played whom, round counts) and split.json; no replay is opened.
function coverageGraphs(split = S7.readSplitM7()) {
  const learning = split.files.filter(f => f.side === 'learning');
  const folds = makeFolds(learning, m6LearningFiles());
  const cv = learning.filter((f, i) => folds[i].scored).map(f => ({ players: f.players, rounds: f.rounds }));
  const evaltest = split.files.filter(f => f.side === 'evaltest').map(f => ({ players: f.players, rounds: f.rounds }));
  return { cv, evaltest, folds };
}

function coverageMain() {
  const { cv, evaltest } = coverageGraphs();
  const t0 = Date.now();
  console.log(`Graphs: cross-validation scored ${cv.length} matches, ${cv.reduce((s, m) => s + m.rounds, 0)} rounds, ${new Set(cv.flatMap(m => m.players)).size} players; ` +
    `eval test ${evaltest.length} matches, ${evaltest.reduce((s, m) => s + m.rounds, 0)} rounds, ${new Set(evaltest.flatMap(m => m.players)).size} players.`);
  const out = runCoverage({ cv, evaltest });
  console.log(`\n| Graph | Values | Player effect SD | Coverage at 1.96 | Coverage at k |\n|---|---|---|---|---|`);
  for (const r of out.results) console.log(`| ${r.graph} | ${r.variant} | ${r.playerSd} | ${(100 * r.at196).toFixed(1)}% | ${r.atK === null ? '–' : (100 * r.atK).toFixed(1) + '%'} |`);
  console.log(out.ok ? `\nk = ${out.k.toFixed(2)} (smallest k >= ${COVERAGE.kFrom} with at least ${100 * COVERAGE.target}% coverage in every setting on both graphs).`
    : `\nCHECK FAILED: no k up to ${COVERAGE.kMax} reaches ${100 * COVERAGE.target}% coverage everywhere. Stop.`);
  console.log(`(${COVERAGE.reps} made-up datasets per setting, ${((Date.now() - t0) / 1000).toFixed(0)} s.)`);
  if (!out.ok) process.exitCode = 1;
}


// ---- Rows (per-second moments) and the learning cache ----

// Per player, in this order (the first 10 are calibrate.js RAW_KEYS, so its featureDefs apply unchanged).
const RAW = ['safeRows', 'dirtyRows', 'bumpiness', 'surge', 'b2b', 'combo', 'wellRows', 'ready', 'recentOutput', 'attack', 'recentPieces', 'pieces', 'pps'];
const NR = RAW.length;
const EARLY_SECONDS = 20;
const DANGER_ROWS = 6;              // danger check: either player at most 6 safe rows (fixed, whatever K is fitted)
const CACHE_DIR = path.join(REPLAYS, 'm7-rows');
const ROWS_VERSION = 1;

// One player's stored measurements: eval.js features().raw, ready as 0/1 and surge null as 0 (valuesFromRaw treats
// them the same), plus pieces and pieces per second.
function rawOf(r) {
  return RAW.map(k => (k === 'ready' ? (r.ready ? 1 : 0) : k === 'surge' ? (r.surge || 0) : r[k]));
}
// A moment: [t (s), player 0's RAW..., player 1's RAW...], from the no-peeking position at that frame.
function momentRow(E, CONFIG, tl, frame) {
  const pos = E.positionAtFrame(tl, frame, CONFIG);
  return [frame / 60].concat(...pos.players.map(ps => rawOf(E.features(ps, frame, CONFIG.eval).raw)));
}
// A round's rows: every whole second before the loser's end, plus M3's checkpoints (25/50/75% and 3 s before the end).
function roundRows(E, CONFIG, T, tl) {
  const len = T.endOf(tl, 1 - tl.winner).frame;
  const moments = [];
  for (let fr = 60; fr < len; fr += 60) moments.push(momentRow(E, CONFIG, tl, fr));
  const checkpoints = [Math.floor(len * 0.25), Math.floor(len * 0.5), Math.floor(len * 0.75), Math.max(0, len - 180)].map(fr => momentRow(E, CONFIG, tl, fr));
  return { winner: tl.winner, len, moments, checkpoints };
}

// Rows of one match file (rebuilt from the replay). Rounds with a disconnect or no winner are skipped (as in M6).
function matchRows(filePath) {
  const TT = require('./adapters/ttrm.js');
  const T = require('./timeline.js');
  const E = require('./eval.js');
  const CONFIG = require('./config.js');
  const C = require('./calibrate.js');
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rounds = [], skipped = [];
  TT.readReplay(json).rounds.forEach((_, r) => {
    const tl = TT.rebuildRound(json, r).timeline;
    const why = C.usable(tl);
    if (why) { skipped.push({ round: r + 1, why }); return; }
    rounds.push(Object.assign({ round: r + 1 }, roundRows(E, CONFIG, T, tl)));
  });
  return { rounds, skipped };
}

// The cache stamp: the code that makes rows (eval.js and what it reads, the replay adapter, these functions).
// config.js isn't in it: rows use only M3's pace window, which the stamp's ROWS_VERSION covers.
function cacheStamp() {
  const crypto = require('crypto');
  const h = crypto.createHash('sha256').update('rows ' + ROWS_VERSION + ' window ' + require('./config.js').eval.pace.windowFrames);
  for (const f of ['eval.js', 'timeline.js', 'stats.js', 'adapters/ttrm.js']) h.update(fs.readFileSync(path.join(__dirname, f)));
  h.update(rawOf.toString() + momentRow.toString() + roundRows.toString() + matchRows.toString());
  return h.digest('hex').slice(0, 16);
}

// Learning rows only: cached per match in replays/m7-rows/learning/, rebuilt when the stamp changes. The eval test
// side is never cached (test-m7.js builds its own rows, at test time).
function learningRows(split, { log = () => {}, cacheDir = path.join(CACHE_DIR, 'learning'), root } = {}) {
  const files = S7.m7Files(split, 'learning', root ? { root } : {});
  fs.mkdirSync(cacheDir, { recursive: true });
  const stamp = cacheStamp();
  let built = 0;
  const matches = files.map((f, k) => {
    const cacheFile = path.join(cacheDir, f.file.replace(/[\\/]/g, '__') + '.json');
    let data = null;
    if (fs.existsSync(cacheFile)) {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (c.stamp === stamp && c.file === f.file) data = c;
    }
    if (!data) {
      log(' + rows for ' + (f.folder === 'older' ? 'an older' : 'a ' + f.folder) + ' learning match (' + (k + 1) + ' of ' + files.length + ')');
      data = Object.assign({ stamp, file: f.file }, matchRows(f.path));
      fs.writeFileSync(cacheFile, JSON.stringify(data));
      built++;
    }
    return Object.assign({}, f, { rounds: data.rounds, skipped: data.skipped });
  });
  return { matches, built, stamp };
}

// ---- Predictions from stored measurements (exactly evaluate()'s arithmetic) ----

const rawObj = (row, p) => Object.fromEntries(RAW.map((k, i) => [k, row[1 + p * NR + i]]));

// P(player 0) of an eval config block (w = cfg.eval) at one stored moment.
function pFromRow(E, w, row) {
  const raws = [rawObj(row, 0), rawObj(row, 1)];
  const frame = Math.round(row[0] * 60);
  const values = raws.map(r => E.valuesFromRaw(r, frame, w));
  const g = E.confidenceFactor(raws, frame, w);
  return E.winChance(E.combine(values, g, w).lines, w.linesFor3to1)[0];
}

// ---- Scores ----

const CLIP = 1e-6;
const BINS = [['0-10 s', 0, 10], ['10-20 s', 10, 20], ['20-40 s', 20, 40], ['40-80 s', 40, 80], ['80+ s', 80, Infinity]];
const llOf = pw => -Math.log(Math.min(1 - CLIP, Math.max(CLIP, pw)));
const isDanger = row => Math.min(row[1], row[1 + NR]) <= DANGER_ROWS;

// Per-round scores from P(player 0) at each moment (p[i], the round's moments in order) and at the 3 s checkpoint.
function roundScore(round, p, pLate) {
  let ll = 0, n = 0, ell = 0, en = 0, dll = 0, dn = 0, br = 0, ld = 0;
  const bins = BINS.map(() => [0, 0]);
  round.moments.forEach((row, i) => {
    const pw = round.winner === 0 ? p[i] : 1 - p[i];
    const l = llOf(pw);
    ll += l; n++;
    br += (1 - pw) ** 2;
    ld += pw > 0.5 ? 1 : pw === 0.5 ? 0.5 : 0;
    if (row[0] < EARLY_SECONDS) { ell += l; en++; }
    if (isDanger(row)) { dll += l; dn++; }
    BINS.forEach(([, lo, hi], b) => { if (row[0] >= lo && row[0] < hi) { bins[b][0] += l; bins[b][1]++; } });
  });
  const late = pLate === undefined || pLate === null ? null : llOf(round.winner === 0 ? pLate : 1 - pLate);
  return {
    main: n ? ll / n : null, early: en ? ell / en : null, danger: dn ? dll / dn : null, brier: n ? br / n : null,
    leader: n ? ld / n : null, late, bins: bins.map(([a, c]) => (c ? a / c : null))
  };
}

// Calibration: P of the favoured player in 10-point bins against how often they won (rounds weighted equally).
function calibration(rounds, ps) {
  const bins = Array.from({ length: 5 }, (_, b) => ({ from: 50 + 10 * b, to: 60 + 10 * b, w: 0, pred: 0, won: 0, moments: 0 }));
  rounds.forEach((r, j) => {
    const w = 1 / r.moments.length;
    r.moments.forEach((_, i) => {
      const p0 = ps[j][i];
      if (p0 === 0.5) return;
      const fav = p0 > 0.5 ? p0 : 1 - p0;
      const b = bins[Math.min(4, Math.floor((fav - 0.5) * 10))];
      b.w += w; b.pred += w * fav; b.won += w * ((p0 > 0.5) === (r.winner === 0) ? 1 : 0); b.moments++;
    });
  });
  return bins.map(b => ({ from: b.from, to: b.to, moments: b.moments, predicted: b.w ? b.pred / b.w : null, actual: b.w ? b.won / b.w : null }));
}

// ---- Rules ----

// The one-SE rules (choosing lambda, K and the candidate): a paired difference to the best within 1 x SE.
// Never K_INTERVAL x SE: K_INTERVAL is for the 95% intervals only.
const withinOneSE = d => d.mean <= d.se;

// Candidate 3's edge rule: if the best a or b is the largest on its grid, that axis
// grows by 1 (4, 5, 6, ...); if the best T is the largest, T grows by 30 s. 0 is the sign limit, never extended.
// grids = { a: [...], b: [...], T: [...] } (extended in place). Returns the extensions made (empty: the best is inside).
function extendGrid(best, grids) {
  const out = [];
  const last = list => list[list.length - 1];
  if (best.a === last(grids.a)) { grids.a.push(last(grids.a) + 1); out.push('a to ' + last(grids.a)); }
  if (best.b === last(grids.b)) { grids.b.push(last(grids.b) + 1); out.push('b to ' + last(grids.b)); }
  if (best.fullAtSeconds === last(grids.T)) { grids.T.push(last(grids.T) + 30); out.push('T to ' + last(grids.T) + ' s'); }
  return out;
}

// Pass in cross-validation first: from index `from`, the first candidate whose check passes, or null (nothing frozen).
function firstPassing(list, from, check) {
  for (let i = from; i < list.length; i++) if (check(list[i], i).verdict === 'pass') return i;
  return null;
}

// The M7 verdict. diffs: { fitted, m3, net, half }, model - other on the main score;
// early: model - 50% in the first 20 s; danger: model - evalFitted at danger moments. Each an interval (k x SE).
const EARLY_MARGIN = 0.01, DANGER_MARGIN = 0.02;
function verdictM7({ diffs, early, danger }) {
  const earlyOk = early.hi < EARLY_MARGIN, dangerOk = danger.hi < DANGER_MARGIN;
  const worse = Object.entries(diffs).filter(([, d]) => d.mean > 0).map(([k]) => k);
  if (worse.length || !earlyOk || !dangerOk) {
    return {
      verdict: 'fail', reason: [worse.length ? 'scored worse than ' + worse.join(', ') : null,
        earlyOk ? null : 'early guard broken (top ' + early.hi.toFixed(4) + ' >= +' + EARLY_MARGIN + ')',
        dangerOk ? null : 'danger check broken (top ' + danger.hi.toFixed(4) + ' >= +' + DANGER_MARGIN + ')'].filter(Boolean).join('; ')
    };
  }
  const open = Object.entries(diffs).filter(([, d]) => !(d.hi < 0)).map(([k]) => k);
  if (open.length) return { verdict: 'inconclusive', reason: 'better than all four, but the interval vs ' + open.join(', ') + ' includes 0' };
  return { verdict: 'pass', reason: 'better than evalFitted, M3, net garbage and 50% with every interval below 0; early guard and danger check hold' };
}

// ---- Cross-validation core (shared by fit-m7.js and m7-worker.js) ----

const SPEED_DEFS = [['recentPieces', v => v[10], 0], ['pps', v => v[12], 0]];   // new features: reference weight 0

// The learning context: rounds in order, row arrays, and each fold's training and scored rows.
// matches: learningRows().matches; folds: makeFolds(matches, m6LearningFiles()), same order.
function buildContext(matches, folds) {
  const rounds = [];
  matches.forEach((m, mi) => m.rounds.forEach(r => rounds.push({
    mi, file: m.file, bucket: m.bucket, winner: r.winner, len: r.len, moments: r.moments, late: r.checkpoints[3],
    checkpoints: r.checkpoints, fold: folds[mi].fold, scored: folds[mi].scored, playerFolds: folds[mi].playerFolds
  })));
  const n = rounds.reduce((s, r) => s + r.moments.length, 0);
  const rows = { n, y: new Float64Array(n), w: new Float64Array(n), t: new Float64Array(n), round: new Int32Array(n), start: [] };
  let i = 0;
  rounds.forEach((r, ri) => {
    rows.start.push(i);
    for (const mo of r.moments) {
      rows.y[i] = r.winner === 0 ? 1 : 0;
      rows.w[i] = 1 / r.moments.length;
      rows.t[i] = mo[0];
      rows.round[i] = ri;
      i++;
    }
  });
  const train = [], test = [];
  for (let k = 0; k < FOLDS; k++) {
    const tr = [], te = [];
    rounds.forEach((r, ri) => {
      const idx = Array.from({ length: r.moments.length }, (_, j) => rows.start[ri] + j);
      if (r.playerFolds[0] !== k && r.playerFolds[1] !== k) tr.push(...idx);
      if (r.scored && r.fold === k) te.push(ri);
    });
    train.push(tr); test.push(te);
  }
  const scored = rounds.map((r, ri) => ri).filter(ri => rounds[ri].scored);
  const players = matches.map(m => m.players);
  return { rounds, rows, train, test, scored, players, all: Array.from({ length: n }, (_, j) => j) };
}

// Design matrix: kind 'D' (candidate 1: evalFitted's features, danger zone of `knee` rows), 'S' (D + speed) or 'N'
// (net garbage). Columns are player 0's value - player 1's; m = M3's weight in lines (0 for speed).
function matrixFor(ctx, spec) {
  const C = require('./calibrate.js');
  const defs = spec.kind === 'N' ? C.featureDefs({ kind: 'N' }) : C.featureDefs({ kind: 'D', knee: spec.knee }).concat(spec.kind === 'S' ? SPEED_DEFS : []);
  const K = defs.length;
  const fill = list => {
    const X = new Float64Array(list.length * K);
    list.forEach((row, i) => {
      const a = row.slice(1, 1 + NR), b = row.slice(1 + NR);
      defs.forEach(([, f], k) => { X[i * K + k] = f(a) - f(b); });
    });
    return X;
  };
  return {
    K, names: defs.map(d => d[0]), m: defs.map(d => d[2]),
    X: fill(ctx.rounds.flatMap(r => r.moments)), Xlate: fill(ctx.rounds.map(r => r.late))
  };
}

// Candidate 3's confidence factor per row and per late checkpoint, with exactly eval.js's arithmetic. conf = { a, b,
// fullAtSeconds, dangerRows }, or null (factor 1 everywhere).
function confidenceRows(ctx, conf) {
  if (!conf) return { g: null, gLate: null };
  const E = require('./eval.js');
  const w = { confidence: conf };
  const of = row => E.confidenceFactor([{ safeRows: row[1] }, { safeRows: row[1 + NR] }], Math.round(row[0] * 60), w);
  return { g: Float64Array.from(ctx.rounds.flatMap(r => r.moments), of), gLate: Float64Array.from(ctx.rounds.map(r => r.late), of) };
}

// Out-of-fold P(player 0) for every scored round: { p: [per round: Float64Array or null], pLate, zeroCounts }.
// setting = { lambda, conf (or null), rankScale (candidate 4: true) }.
function crossValidateM7(ctx, mat, setting) {
  const C = require('./calibrate.js');
  const { g, gLate } = confidenceRows(ctx, setting.conf || null);
  const p = ctx.rounds.map(() => null), pLate = ctx.rounds.map(() => null);
  const zeroCounts = {};
  for (let k = 0; k < FOLDS; k++) {
    const fit = fitM7(ctx, mat, ctx.train[k], setting, g);
    for (const z of fit.zeroed) zeroCounts[z] = (zeroCounts[z] || 0) + 1;
    for (const ri of ctx.test[k]) {
      const r = ctx.rounds[ri], s = ctx.rows.start[ri];
      const scale = fit.rankScale ? Math.exp(fit.rankScale[r.bucket] || 0) : 1;
      const pr = new Float64Array(r.moments.length);
      for (let j = 0; j < r.moments.length; j++) {
        let z = 0;
        for (let c = 0; c < mat.K; c++) z += fit.beta[c] * mat.X[(s + j) * mat.K + c];
        pr[j] = C.sigmoid(z * (g ? g[s + j] : 1) * scale);
      }
      p[ri] = pr;
      let zl = 0;
      for (let c = 0; c < mat.K; c++) zl += fit.beta[c] * mat.Xlate[ri * mat.K + c];
      pLate[ri] = C.sigmoid(zl * (gLate ? gLate[ri] : 1) * scale);
    }
  }
  return { p, pLate, zeroCounts };
}

// One fit on rows idx (calibrate.js fitSigned: penalty toward a scaled M3, sign limits). With rankScale (candidate 4),
// alternates the weights and one confidence scale per bucket (log scales, 1-D Newton each), 4 rounds.
function fitM7(ctx, mat, idx, setting, g) {
  const C = require('./calibrate.js');
  const base = { X: mat.X, K: mat.K, y: ctx.rows.y, w: ctx.rows.w, g };
  if (!setting.rankScale) return C.fitSigned(base, idx, setting.lambda, mat.names, mat.m);
  const buckets = [...new Set(ctx.rounds.map(r => r.bucket))];
  const scale = Object.fromEntries(buckets.map(b => [b, 0]));
  let fit = null;
  for (let it = 0; it < 4; it++) {
    const gg = Float64Array.from(idx.length ? ctx.rows.y : [], (_, i) => (g ? g[i] : 1) * Math.exp(scale[ctx.rounds[ctx.rows.round[i]].bucket]));
    fit = C.fitSigned(Object.assign({}, base, { g: gg }), idx, setting.lambda, mat.names, mat.m);
    const zb = new Float64Array(ctx.rows.n);
    for (const i of idx) { let z = 0; for (let c = 0; c < mat.K; c++) z += fit.beta[c] * mat.X[i * mat.K + c]; zb[i] = z * (g ? g[i] : 1); }
    for (const b of buckets) {
      const ib = idx.filter(i => ctx.rounds[ctx.rows.round[i]].bucket === b);
      let c = scale[b];
      for (let step = 0; step < 30; step++) {
        let gr = 0, h = 0;
        for (const i of ib) { const z = zb[i] * Math.exp(c), pp = C.sigmoid(z), wi = ctx.rows.w[i]; gr += wi * (pp - ctx.rows.y[i]) * z; h += wi * (pp * (1 - pp) * z * z + (pp - ctx.rows.y[i]) * z); }
        if (!(h > 0)) break;
        const d = gr / h;
        c -= Math.max(-1, Math.min(1, d));
        if (Math.abs(d) < 1e-9) break;
      }
      scale[b] = c;
    }
  }
  // Report the scales with their average at 0 (the weights carry the shared part).
  const mean = buckets.reduce((s, b) => s + scale[b], 0) / buckets.length;
  return Object.assign({}, fit, { beta: fit.beta.map(v => v * Math.exp(mean)), rankScale: Object.fromEntries(buckets.map(b => [b, scale[b] - mean])) });
}

// Per scored round: scores from out-of-fold predictions (p per round, pLate per round). Returns an array aligned with
// ctx.scored.
function scoresOf(ctx, p, pLate) {
  return ctx.scored.map(ri => roundScore(ctx.rounds[ri], p[ri], pLate ? pLate[ri] : null));
}

// Fixed predictions (an eval config block, or 0.5) for every scored round.
function fixedPredictions(ctx, w) {
  const E = require('./eval.js');
  const p = ctx.rounds.map(() => null), pLate = ctx.rounds.map(() => null);
  for (const ri of ctx.scored) {
    const r = ctx.rounds[ri];
    p[ri] = Float64Array.from(r.moments, row => (w ? pFromRow(E, w, row) : 0.5));
    pLate[ri] = w ? pFromRow(E, w, r.late) : 0.5;
  }
  return { p, pLate };
}

// Dyadic result of one per-round score over the scored rounds (values aligned with ctx.scored), or of a paired
// difference a - b.
function dyadicOf(ctx, values) {
  return dyadic(values, ctx.scored.map(ri => ctx.rounds[ri].mi), ctx.players);
}
function pairedOf(ctx, a, b, key) {
  return dyadicOf(ctx, a.map((x, i) => (x[key] === null || b[i][key] === null ? null : x[key] - b[i][key])));
}

module.exports = {
  SPEED_DEFS, buildContext, matrixFor, confidenceRows, crossValidateM7, fitM7, scoresOf, fixedPredictions, dyadicOf, pairedOf,
  RAW, NR, EARLY_SECONDS, DANGER_ROWS, CACHE_DIR, BINS, rawOf, momentRow, roundRows, matchRows, cacheStamp, learningRows,
  rawObj, pFromRow, llOf, isDanger, roundScore, calibration, withinOneSE, extendGrid, firstPassing, verdictM7, EARLY_MARGIN, DANGER_MARGIN,
  FOLDS, FOLD_SALT, GROUP_ORDER, K_INTERVAL, COVERAGE,
  m6LearningFiles, makeFolds, dyadic, dyadicVar, interval, productBootstrap, matchBootstrap, rng, normal,
  coverageRatios, coverageAt, runCoverage, coverageGraphs
};

if (require.main === module) {
  if (process.argv[2] === 'coverage') coverageMain();
  else if (process.argv[2] === 'rows') {
    const t0 = Date.now();
    const r = learningRows(S7.readSplitM7(), { log: x => console.log(x) });
    const rounds = r.matches.reduce((t, m) => t + m.rounds.length, 0);
    const moments = r.matches.reduce((t, m) => t + m.rounds.reduce((u, x) => u + x.moments.length, 0), 0);
    const skipped = r.matches.reduce((t, m) => t + m.skipped.length, 0);
    console.log('Learning rows: ' + r.matches.length + ' matches, ' + rounds + ' rounds (' + skipped + ' skipped), ' + moments + ' moments; ' +
      r.built + ' matches built, the rest from the cache (' + ((Date.now() - t0) / 1000).toFixed(0) + ' s).');
  } else { console.error('usage: node evaluator/m7.js coverage | rows'); process.exit(1); }
}
