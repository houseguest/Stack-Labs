// M7 tests. Run with: node tests/m7.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S7 = require('../evaluator/split-m7.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// ---- 1: the split ----

// A synthetic pool: per rank, a few dense clusters of players plus links between them; two older matches.
function synthetic() {
  const out = [];
  let k = 0;
  const m = (folder, a, b, bucket = folder) => out.push({ file: `${folder}/f${k}.ttrm`, folder, bucket, replayId: 'id' + (k++), players: [a, b], rounds: 3 + (k % 5) });
  m('older', 'o1', 'o2', 'as');
  m('older', 'o2', 'x+c0p0', 'strongtop');          // an older player who also plays in x+
  for (const r of S7.RANKS) {
    for (let c = 0; c < 6; c++) {
      for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) if ((i + j + c) % 2 === 0) m(r, `${r}c${c}p${i}`, `${r}c${c}p${j}`);
      m(r, `${r}c${c}p0`, `${r}c${(c + 1) % 6}p1`);   // links between clusters
    }
  }
  out.push(Object.assign({}, out[out.length - 1], { file: 'ss/dup.ttrm', replayId: out[0].replayId })); // same match as an older one
  return out;
}

test('split: no player on two sides, older players only in learning, duplicates unused, every rank in both test sides', () => {
  const s = S7.makeSplitM7(synthetic());
  const sideOf = new Map();
  for (const f of s.files.filter(f => S7.SIDES.includes(f.side))) {
    for (const p of f.players) { if (sideOf.has(p)) assert.strictEqual(sideOf.get(p), f.side); sideOf.set(p, f.side); }
  }
  for (const p of ['o1', 'o2']) assert.strictEqual(sideOf.get(p), 'learning');
  assert.ok(!s.files.some(f => f.folder !== 'older' && f.players.includes('o2') && f.side !== 'learning' && f.side !== 'dropped'));
  assert.strictEqual(s.files.find(f => f.file === 'ss/dup.ttrm').side, 'duplicate');
  for (const side of ['evaltest', 'bottest']) for (const r of S7.RANKS) assert.ok(s.files.some(f => f.side === side && f.rank === r), `${side} ${r}`);
  for (const f of s.files) {
    if (f.side === 'dropped') {
      const sides = f.players.map(p => sideOf.get(p) || null);
      assert.ok(/^(learning\+evaltest|learning\+bottest|evaltest\+bottest)$/.test(f.dropSides));
      for (const sd of sides) if (sd) assert.ok(f.dropSides.includes(sd));
    } else assert.strictEqual(f.dropSides, null);
  }
});

test('split: the same input gives the same split; another salt gives another', () => {
  const a = JSON.stringify(S7.makeSplitM7(synthetic()));
  assert.strictEqual(JSON.stringify(S7.makeSplitM7(synthetic())), a);
  assert.notStrictEqual(JSON.stringify(S7.makeSplitM7(synthetic(), { salt: 'other' }).files.map(f => f.side)), JSON.stringify(JSON.parse(a).files.map(f => f.side)));
});

test('split: the refinement never takes a test side below its floor, and only moves that keep more matches', () => {
  const ms = synthetic().filter(m => m.folder !== 'older').map(m => ({ players: m.players, group: m.folder }));
  const floors = [null, { 'x+': 3, x: 3, u: 3, ss: 3 }, { 'x+': 3, x: 3, u: 3, ss: 3 }];
  const before = S7.assignPlayers(ms, S7.RANKS, S7.SHARES, 'salt', new Map(), null);
  const after = S7.assignPlayers(ms, S7.RANKS, S7.SHARES, 'salt', new Map(), floors);
  const kept = side => ms.filter(m => side.get(m.players[0]) === side.get(m.players[1])).length;
  assert.ok(kept(after) >= kept(before));
  const keptIn = (side, s, r) => ms.filter(m => m.group === r && side.get(m.players[0]) === s && side.get(m.players[1]) === s).length;
  for (const s of [1, 2]) for (const r of S7.RANKS) if (keptIn(before, s, r) >= 3) assert.ok(keptIn(after, s, r) >= 3, `side ${s} ${r}`);
});

test('split: fixed players never move; a failed check throws instead of returning a split', () => {
  const fixed = new Map([['x+c0p1', 0]]);
  const ms = synthetic().filter(m => m.folder !== 'older').map(m => ({ players: m.players, group: m.folder }));
  const side = S7.assignPlayers(ms, S7.RANKS, S7.SHARES, 's', fixed, [null, {}, {}]);
  assert.strictEqual(side.get('x+c0p1'), 0);
  // A pool too small for every rank to reach both test sides.
  const tiny = [{ file: 'x+/a', folder: 'x+', bucket: 'x+', replayId: 'a', players: ['p', 'q'], rounds: 3 }];
  assert.throws(() => S7.makeSplitM7(tiny), /check failed/);
});

test('split: m7Files refuses the bot test, dropped and duplicate matches; the eval test needs { evalTest: true }', () => {
  const s = S7.makeSplitM7(synthetic());
  for (const side of ['bottest', 'dropped', 'duplicate']) assert.throws(() => S7.m7Files(s, side, { evalTest: true }), /never loads/);
  assert.throws(() => S7.m7Files(s, 'evaltest'), /one-time test/);
  assert.ok(S7.m7Files(s, 'evaltest', { evalTest: true }).length > 0);
  assert.ok(S7.m7Files(s, 'learning').every(f => f.side === 'learning'));
});

test('split: no M7 script references botTestFiles', () => {
  const dir = path.join(__dirname, '..', 'evaluator');
  for (const f of ['m7.js', 'fit-m7.js', 'test-m7.js', 'm7-worker.js', 'gbt.js']) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) assert.ok(!fs.readFileSync(p, 'utf8').includes('botTestFiles'), f);
  }
});

// ---- 2: folds ----
const M7 = require('../evaluator/m7.js');
const C = require('../evaluator/calibrate.js');
const E = require('../evaluator/eval.js');
const CONFIG = require('../evaluator/config.js');
const TT = require('../evaluator/adapters/ttrm.js');

// Synthetic learning files for the folds: the synthetic pool's matches as learning entries, a few marked as M6's.
function learningEntries() {
  return synthetic().filter(m => m.file !== 'ss/dup.ttrm').map(m => ({ file: m.file, players: m.players, bucket: m.folder === 'older' ? m.bucket : m.folder, rounds: m.rounds }));
}

test('folds: player-disjoint (no fold-k player in fold k\'s training), each scored match scored once, M6 matches never scored', () => {
  const files = learningEntries();
  const m6 = new Set([files[3].file, files[10].file, files[20].file]);
  const folds = M7.makeFolds(files, m6);
  const seenPlayerFold = new Map();
  folds.forEach((f, i) => files[i].players.forEach((p, j) => {
    if (seenPlayerFold.has(p)) assert.strictEqual(seenPlayerFold.get(p), f.playerFolds[j]);
    seenPlayerFold.set(p, f.playerFolds[j]);
  }));
  for (let k = 0; k < M7.FOLDS; k++) {
    const testPlayers = new Set(files.filter((_, i) => folds[i].scored && folds[i].fold === k).flatMap(f => f.players));
    const train = files.filter((_, i) => folds[i].playerFolds[0] !== k && folds[i].playerFolds[1] !== k);
    for (const f of train) for (const p of f.players) assert.ok(!testPlayers.has(p));
  }
  folds.forEach((f, i) => {
    if (m6.has(files[i].file)) assert.strictEqual(f.scored, false);
    if (f.scored) assert.ok(f.fold !== null && f.playerFolds[0] === f.fold && f.playerFolds[1] === f.fold);
  });
  assert.ok(folds.some(f => f.scored));
});

// ---- 3: eval.js additions ----
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8'));
const tl = TT.rebuildRound(fixture, 0).timeline;
const M7CFG = Object.assign({}, CONFIG.evalFitted, { speed: { recentPieces: 0.07, pps: 0.9 }, confidence: { a: 1.2, b: 0.8, fullAtSeconds: 40, dangerRows: 6 } });
const swap = pos => Object.assign({}, pos, { players: [pos.players[1], pos.players[0]] });

test('eval.js: with M3 and evalFitted there is no speed part and no confidence; values come from valuesFromRaw', () => {
  for (const w of [CONFIG.eval, CONFIG.evalFitted]) {
    const pos = E.positionAtFrame(tl, 1800, CONFIG);
    const e = E.evaluate(pos, { eval: w });
    assert.ok(!('speed' in e.terms.tempo) && !('confidence' in e));
    const f = E.features(pos.players[0], pos.frame, w);
    assert.deepStrictEqual(E.valuesFromRaw(f.raw, pos.frame, w), f.values);
    assert.ok(Object.keys(e.terms.tempo).length === 2);
  }
});

test('eval.js: M7-style config keeps exact swap symmetry and terms adding up, with speed and confidence', () => {
  for (let i = -1; i < tl.placements.length; i += 7) {
    const pos = E.positionAfter(tl, i, CONFIG);
    const a = E.evaluate(pos, { eval: M7CFG }), b = E.evaluate(swap(pos), { eval: M7CFG });
    assert.strictEqual(a.p[0], b.p[1]);
    assert.ok(a.lines === -b.lines);
    let sum = 0;
    for (const [term, t] of Object.entries(a.terms)) {
      const parts = Object.keys(t).filter(k => k !== 'total');
      assert.ok(Math.abs(parts.reduce((s, k) => s + t[k], 0) - t.total) < 1e-9, term);
      sum += t.total;
    }
    assert.ok(Math.abs(sum - a.lines) < 1e-9);
    assert.ok('speed' in a.terms.tempo && a.confidence > 0);
    assert.strictEqual(a.confidence, b.confidence);
  }
});

test('eval.js: no peeking: pieces so far counts only placements at or before the frame (same from a cut timeline)', () => {
  for (const frame of [600, 1500, 2400, 3300]) {
    const upto = tl.placements.filter(r => r.frame <= frame).length;
    const cut = Object.assign({}, tl, { placements: tl.placements.slice(0, upto), garbage: tl.garbage.filter(g => g.frame <= frame) });
    const a = E.positionAtFrame(tl, frame, CONFIG), b = E.positionAtFrame(cut, frame, CONFIG);
    assert.deepStrictEqual(a.players.map(p => p.pieces), b.players.map(p => p.pieces));
    assert.deepStrictEqual(a.players.map(p => p.pieces), [0, 1].map(p => tl.placements.filter(r => r.frame <= frame && r.player === p).length));
    assert.strictEqual(E.evaluate(a, { eval: M7CFG }).p[0], E.evaluate(b, { eval: M7CFG }).p[0]);
  }
});

// ---- 4: rows and cache ----
test('rows: pFromRow on stored measurements equals evaluate() exactly (M7-style config, evalFitted, M3)', () => {
  for (const frame of [60, 900, 1800, 3000]) {
    const row = M7.momentRow(E, CONFIG, tl, frame);
    const pos = E.positionAtFrame(tl, frame, CONFIG);
    for (const w of [M7CFG, CONFIG.evalFitted, CONFIG.eval]) assert.strictEqual(M7.pFromRow(E, w, row), E.evaluate(pos, { eval: w }).p[0]);
  }
});

test('rows: one moment per second before the loser\'s end; each round\'s weights sum to 1 in the context', () => {
  const rr = M7.roundRows(E, CONFIG, require('../evaluator/timeline.js'), tl);
  const len = require('../evaluator/timeline.js').endOf(tl, 1 - tl.winner).frame;
  assert.strictEqual(rr.moments.length, Math.ceil(len / 60) - 1);
  const ctx = M7.buildContext([{ file: 'a', players: ['p', 'q'], bucket: 'as', rounds: [rr, rr] }], [{ fold: null, scored: false, playerFolds: [0, 1] }]);
  for (const ri of [0, 1]) {
    let s = 0;
    for (let i = 0; i < ctx.rows.n; i++) if (ctx.rows.round[i] === ri) s += ctx.rows.w[i];
    assert.ok(Math.abs(s - 1) < 1e-12);
  }
});

test('rows: the cache gives the same rows as building them, and is rebuilt when its stamp changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-cache-'));
  const split = { files: [{ file: 'ttrm-round4.ttrm', folder: 'older', bucket: 'as', side: 'learning', players: ['a', 'b'], rounds: 1 }] };
  const root = path.join(__dirname, 'fixtures');
  const a = M7.learningRows(split, { cacheDir: dir, root });
  const b = M7.learningRows(split, { cacheDir: dir, root });
  assert.strictEqual(a.built, 1);
  assert.strictEqual(b.built, 0);
  assert.deepStrictEqual(b.matches[0].rounds, a.matches[0].rounds);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.stamp = 'old';
  fs.writeFileSync(file, JSON.stringify(c));
  assert.strictEqual(M7.learningRows(split, { cacheDir: dir, root }).built, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 5: dyadic SE ----
test('dyadic SE: with no shared players it equals the match-level SE', () => {
  const values = [1, 2, 0.5, 3, -1, 2, 4], match = [0, 0, 1, 1, 1, 2, 3];
  const players = [['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']];
  const d = M7.dyadic(values, match, players);
  assert.ok(Math.abs(d.se - d.seMatch) < 1e-15);
});

test('dyadic SE: matches the formula on a hand-worked graph, with different round counts', () => {
  // Matches: 0 = A-B (2 rounds), 1 = B-C (1), 2 = D-E (3), 3 = A-B again (1).
  const values = [1, 3, 5, 0, 2, 1, 4], match = [0, 0, 1, 2, 2, 2, 3];
  const players = [['A', 'B'], ['B', 'C'], ['D', 'E'], ['A', 'B']];
  const mean = values.reduce((s, x) => s + x, 0) / 7;
  const S = [1 + 3 - 2 * mean, 5 - mean, 0 + 2 + 1 - 3 * mean, 4 - mean];
  // Pairs that are the same match or share a player: (0,0),(1,1),(2,2),(3,3), 0-1, 0-3, 1-3 (both orders).
  const v = S[0] ** 2 + S[1] ** 2 + S[2] ** 2 + S[3] ** 2 + 2 * (S[0] * S[1] + S[0] * S[3] + S[1] * S[3]);
  const want = Math.max(Math.sqrt(v), Math.sqrt(S.reduce((s, x) => s + x * x, 0))) / 7;
  const d = M7.dyadic(values, match, players);
  assert.ok(Math.abs(d.mean - mean) < 1e-15);
  assert.ok(Math.abs(d.se - want) < 1e-12);
  assert.strictEqual(d.rounds, 7);
  assert.strictEqual(d.matches, 4);
});

test('dyadic SE: never below the match-level SE; null values are left out', () => {
  // Negatively correlated matches through a shared player would give a smaller value: the match-level floor holds.
  const values = [1, -1, null, 1, -1], match = [0, 1, 1, 2, 3];
  const players = [['A', 'B'], ['A', 'C'], ['D', 'E'], ['D', 'F']];
  const d = M7.dyadic(values, match, players);
  assert.ok(d.se >= d.seMatch - 1e-15);
  assert.strictEqual(d.rounds, 4);
});

test('coverage simulation: seeded and repeatable; k is the smallest with enough coverage everywhere', () => {
  const graph = Array.from({ length: 30 }, (_, i) => ({ players: ['p' + (i % 12), 'p' + ((i * 5 + 3) % 12)].sort(), rounds: 2 + (i % 4) })).filter(m => m.players[0] !== m.players[1]);
  const a = M7.coverageRatios(graph, 0.5, 'normal', { reps: 200, seed: 3 }), b = M7.coverageRatios(graph, 0.5, 'normal', { reps: 200, seed: 3 });
  assert.deepStrictEqual(a, b);
  const out = M7.runCoverage({ g: graph }, { reps: 300, playerSd: [0, 0.5], variants: ['normal'] });
  if (out.ok) {
    assert.ok(out.k >= 1.96);
    assert.ok(out.results.every(r => r.atK >= 0.945));
  }
});

test('one-SE rules use 1 x SE; intervals (verdict, guards, pass check) use K_INTERVAL x SE', () => {
  assert.ok(M7.K_INTERVAL >= 1.96);
  assert.strictEqual(M7.withinOneSE({ mean: 0.010, se: 0.010 }), true);
  assert.strictEqual(M7.withinOneSE({ mean: 0.011, se: 0.010 }), false);     // would be inside K_INTERVAL x SE
  const d = M7.interval({ mean: 0.001, se: 0.002 });
  assert.strictEqual(d.hi, 0.001 + M7.K_INTERVAL * 0.002);
  assert.strictEqual(d.lo, 0.001 - M7.K_INTERVAL * 0.002);
});

// ---- 6: confidence factor ----
test('confidence fit: recovers a known (a, b, T) by profiling the grid; a = b = 0 gives candidate 2 exactly', () => {
  const rand = M7.rng(11);
  const n = 30000;
  const rounds = [];
  for (let r = 0; r < n / 30; r++) {
    const moments = [];
    for (let j = 0; j < 30; j++) {
      const row = [1 + j * 2].concat(Array(2 * M7.NR).fill(0));
      row[1] = 2 + rand() * 18; row[1 + M7.NR] = 2 + rand() * 18;                  // safe rows
      row[1 + 1] = Math.floor(rand() * 5); row[1 + M7.NR + 1] = Math.floor(rand() * 5);  // dirty rows
      moments.push(row);
    }
    rounds.push({ winner: 0, len: 3600, moments, checkpoints: [moments[0], moments[0], moments[0], moments[29]] });
  }
  const truth = { a: 1, b: 1.5, fullAtSeconds: 40, dangerRows: 6 };
  const files = [{ file: 'f', players: ['a', 'b'], bucket: 'x', rounds }];
  const ctx = M7.buildContext(files, [{ fold: null, scored: false, playerFolds: [0, 1] }]);
  const mat = M7.matrixFor(ctx, { kind: 'S', knee: 6 });
  const beta = mat.names.map(nm => (nm === 'spaceLinear' ? 0.25 : nm === 'dirtyRows' ? 0.3 : 0));
  const gTrue = M7.confidenceRows(ctx, truth).g;
  for (let i = 0; i < ctx.rows.n; i++) {
    let z = 0;
    for (let c = 0; c < mat.K; c++) z += beta[c] * mat.X[i * mat.K + c];
    ctx.rows.y[i] = rand() < C.sigmoid(z * gTrue[i]) ? 1 : 0;
  }
  let best = null;
  for (const a of [0, 0.5, 1, 1.5]) for (const b of [0, 0.75, 1.5, 3]) {
    const g = M7.confidenceRows(ctx, { a, b, fullAtSeconds: 40, dangerRows: 6 }).g;
    const fit = C.fitSigned({ X: mat.X, K: mat.K, y: ctx.rows.y, w: ctx.rows.w, g }, ctx.all, 0, mat.names, mat.m);
    if (!best || fit.objective < best.objective) best = { a, b, objective: fit.objective };
  }
  assert.deepStrictEqual([best.a, best.b], [1, 1.5]);
  const g0 = M7.confidenceRows(ctx, { a: 0, b: 0, fullAtSeconds: 40, dangerRows: 6 }).g;
  assert.ok(g0.every(x => x === 1));
  const f0 = C.fitSigned({ X: mat.X, K: mat.K, y: ctx.rows.y, w: ctx.rows.w, g: g0 }, ctx.all, 0.1, mat.names, mat.m);
  const f2 = C.fitSigned({ X: mat.X, K: mat.K, y: ctx.rows.y, w: ctx.rows.w, g: null }, ctx.all, 0.1, mat.names, mat.m);
  assert.deepStrictEqual(f0.beta, f2.beta);
});

test('confidence grid: a best value on the edge extends that axis (a and b by 1, T by 30 s); 0 never extends', () => {
  const grids = { a: [0, 1, 3], b: [0, 2, 3], T: [20, 40, 60] };
  assert.deepStrictEqual(M7.extendGrid({ a: 3, b: 0, fullAtSeconds: 40 }, grids), ['a to 4']);
  assert.deepStrictEqual(grids.a, [0, 1, 3, 4]);
  assert.deepStrictEqual(M7.extendGrid({ a: 1, b: 3, fullAtSeconds: 60 }, grids), ['b to 4', 'T to 90 s']);
  assert.deepStrictEqual(M7.extendGrid({ a: 0, b: 0, fullAtSeconds: 20 }, grids), []);
});

// ---- 7: verdict and the pass check ----
const iv = (mean, hi) => ({ mean, lo: mean - (hi - mean), hi });
test('verdict: pass, fail and inconclusive, with the early guard at +0.01 and the danger check at +0.02', () => {
  const good = { fitted: iv(-0.02, -0.005), m3: iv(-0.1, -0.05), net: iv(-0.05, -0.02), half: iv(-0.06, -0.03) };
  assert.strictEqual(M7.verdictM7({ diffs: good, early: iv(-0.01, 0.009), danger: iv(-0.03, 0.019) }).verdict, 'pass');
  assert.strictEqual(M7.verdictM7({ diffs: good, early: iv(-0.01, 0.01), danger: iv(-0.03, 0.019) }).verdict, 'fail');
  assert.strictEqual(M7.verdictM7({ diffs: good, early: iv(-0.01, 0.009), danger: iv(-0.03, 0.02) }).verdict, 'fail');
  assert.strictEqual(M7.verdictM7({ diffs: Object.assign({}, good, { fitted: iv(0.001, 0.01) }), early: iv(-0.01, 0.0), danger: iv(-0.03, 0.0) }).verdict, 'fail');
  assert.strictEqual(M7.verdictM7({ diffs: Object.assign({}, good, { fitted: iv(-0.001, 0.004) }), early: iv(-0.01, 0.0), danger: iv(-0.03, 0.0) }).verdict, 'inconclusive');
});

test('pass check: falls through to the next candidate; if none passes, nothing is chosen', () => {
  const v = list => (s => ({ verdict: list[s] }));
  assert.strictEqual(M7.firstPassing([0, 1, 2, 3], 1, v(['pass', 'fail', 'pass', 'pass'])), 2);
  assert.strictEqual(M7.firstPassing([0, 1, 2, 3], 1, v(['pass', 'inconclusive', 'fail', 'fail'])), null);
  assert.strictEqual(M7.firstPassing([0, 1, 2, 3], 3, v(['fail', 'fail', 'fail', 'pass'])), 3);
});

test('danger moments: either player at most 6 safe rows; rounds with none are skipped', () => {
  const row = (t, s0, s1) => { const r = [t].concat(Array(2 * M7.NR).fill(0)); r[1] = s0; r[1 + M7.NR] = s1; return r; };
  const round = { winner: 0, moments: [row(1, 10, 7), row(2, 6, 12), row(25, 9, 3)] };
  const s = M7.roundScore(round, [0.6, 0.7, 0.8], 0.8);
  assert.ok(Math.abs(s.danger - (-Math.log(0.7) - Math.log(0.8)) / 2) < 1e-12);
  assert.ok(Math.abs(s.early - (-Math.log(0.6) - Math.log(0.7)) / 2) < 1e-12);
  assert.strictEqual(M7.roundScore({ winner: 1, moments: [row(1, 10, 10)] }, [0.4], 0.4).danger, null);
});

// ---- 8: speed ----
test('speed: pieces per second = pieces / max(seconds elapsed, 10)', () => {
  for (const frame of [300, 600, 900, 2400]) {
    const pos = E.positionAtFrame(tl, frame, CONFIG);
    const raw = E.features(pos.players[0], frame, CONFIG.eval).raw;
    assert.strictEqual(raw.pps, raw.pieces / Math.max(frame / 60, 10));
  }
});

// ---- 10: guard and reports ----
test('run guard: the rehearsal always runs; the eval test refuses uncommitted files and a second run', () => {
  const T7 = require('../evaluator/test-m7.js');
  assert.ok(['evaluator/eval.js', 'evaluator/config.js', 'evaluator/m7.js', 'evaluator/split-m7.js'].every(f => T7.FROZEN_FILES.includes(f)));
  assert.ok(C.guardRun({ side: 'learning', dirty: ['evaluator/eval.js'], log: [{ side: 'learning' }] }).ok);
  assert.ok(!C.guardRun({ side: 'evaltest', dirty: ['evaluator/m7.js'], log: [] }).ok);
  assert.ok(!C.guardRun({ side: 'evaltest', dirty: [], log: [{ side: 'evaltest', when: 'x' }] }).ok);
  assert.ok(C.guardRun({ side: 'evaltest', dirty: [], log: [] }).ok);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-rep-'));
  assert.strictEqual(T7.reportBase(dir, 'evaltest', false), path.join(dir, 'm7-test-evaltest'));
  fs.writeFileSync(path.join(dir, 'm7-test-evaltest.md'), 'x');
  assert.strictEqual(T7.reportBase(dir, 'evaltest', false), path.join(dir, 'm7-test-evaltest-run2'));
  assert.strictEqual(T7.reportBase(dir, 'learning', true), path.join(dir, 'm7-test-learning'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('run guard: git status output is parsed untrimmed (a leading space is part of the status) and counts untracked files', () => {
  const T7 = require('../evaluator/test-m7.js');
  assert.deepStrictEqual(T7.dirtyFiles(' M evaluator/eval.js\r\n?? evaluator/m7.js\nM  evaluator/config.js\n'), ['evaluator/eval.js', 'evaluator/m7.js', 'evaluator/config.js']);
  assert.deepStrictEqual(T7.dirtyFiles(''), []);
  assert.ok(T7.STATUS_ARGS.includes('--untracked-files=all'));
  assert.ok(T7.FROZEN_FILES.every(f => T7.STATUS_ARGS.includes(f)));
});

test('crash rule: a crash before any score allows a re-run that says so; once a score was shown, the run counts', () => {
  const T7 = require('../evaluator/test-m7.js');
  assert.strictEqual(T7.earlierRuns([], 'evaltest'), null);
  assert.strictEqual(T7.earlierRuns([{ side: 'learning', verdict: 'pass' }], 'evaltest'), null);
  const early = { side: 'evaltest', verdict: 'error', scoresShown: false };
  assert.strictEqual(T7.earlierRuns([early], 'evaltest'), 'after-crash');
  assert.strictEqual(T7.earlierRuns([early, early], 'evaltest'), 'after-crash');
  assert.strictEqual(T7.earlierRuns([early, { side: 'evaltest', verdict: 'error', scoresShown: true }], 'evaltest'), 'repeat');
  assert.strictEqual(T7.earlierRuns([{ side: 'evaltest', verdict: 'fail' }], 'evaltest'), 'repeat');
  assert.strictEqual(T7.earlierRuns([{ side: 'evaltest', verdict: null }], 'evaltest'), 'repeat');   // killed: no record of how far it got

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-crash-'));
  const logFile = path.join(dir, 'm7-tests.json');
  for (const scoresShown of [false, true]) {
    const log = [{ side: 'evaltest', when: 'x', commit: 'c', repeat: false, verdict: null }];
    const outBase = path.join(dir, 'm7-test-evaltest-' + scoresShown);
    const msg = T7.recordCrash({ log, logFile, outBase, side: 'evaltest', commit: 'c', error: new Error('boom'), scoresShown, verdictShown: scoresShown ? 'pass' : null });
    const saved = JSON.parse(fs.readFileSync(logFile, 'utf8'))[0];
    assert.strictEqual(saved.verdict, 'error');
    assert.strictEqual(saved.error, 'boom');
    assert.strictEqual(saved.scoresShown, scoresShown);
    assert.strictEqual(saved.verdictShown, scoresShown ? 'pass' : null);
    const json = JSON.parse(fs.readFileSync(outBase + '.json', 'utf8'));
    assert.strictEqual(json.verdict, 'error');
    assert.strictEqual(json.scoresShown, scoresShown);
    assert.ok(scoresShown ? /this run counts/.test(msg) : /may be fixed/.test(msg) && /--again/.test(msg));
    assert.strictEqual(T7.earlierRuns(log, 'evaltest'), scoresShown ? 'repeat' : 'after-crash');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 11: ceiling model ----
test('ceiling model: the fixed settings, and exact antisymmetry (swapping the players negates the logit)', () => {
  const G = require('../evaluator/gbt.js');
  assert.deepStrictEqual(G.SETTINGS, { trees: 400, depth: 3, learningRate: 0.05, minLeafWeight: 1, bins: 64 });
  const rand = M7.rng(5);
  const rows = Array.from({ length: 400 }, (_, i) => { const r = [i % 60].concat(Array.from({ length: 2 * M7.NR }, () => Math.floor(rand() * 12))); return r; });
  const n = 2 * rows.length, X = new Float64Array(n * G.NF), y = new Float64Array(n), w = new Float64Array(n).fill(0.05);
  rows.forEach((r, j) => { const [x, xs] = G.inputs(r); X.set(x, 2 * j * G.NF); X.set(xs, (2 * j + 1) * G.NF); const lab = r[1] > r[1 + M7.NR] ? 1 : 0; y[2 * j] = lab; y[2 * j + 1] = 1 - lab; });
  const model = G.train(X, y, w, n, Object.assign({}, G.SETTINGS, { trees: 20 }));
  for (const r of rows.slice(0, 40)) {
    const [x, xs] = G.inputs(r);
    const sw = [r[0]].concat(r.slice(1 + M7.NR), r.slice(1, 1 + M7.NR));
    const [x2, xs2] = G.inputs(sw);
    assert.deepStrictEqual(x2, xs);
    assert.ok(G.predictF(model, x) - G.predictF(model, xs) === -(G.predictF(model, x2) - G.predictF(model, xs2)));
    assert.ok(Math.abs(G.predictP(model, r) + G.predictP(model, sw) - 1) < 1e-15);
  }
});

// ---- END ----
console.log(`
${passed} tests passed`);
