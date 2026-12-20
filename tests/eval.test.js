const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../evaluator/timeline.js');
const TT = require('../evaluator/adapters/ttrm.js');
const E = require('../evaluator/eval.js');
const CONFIG = require('../evaluator/config.js');
const { formatRound } = require('../evaluator/print-round.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

const W = CONFIG.eval;
const stacklab = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stacklab-self-topout.json'), 'utf8'));
const ttrm = TT.rebuildRound(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8')), 0).timeline;
const FIXTURES = [['stacklab', stacklab], ['ttrm', ttrm]];

// Every number is finite (null is allowed where a source has no data).
function assertNoNaN(x, where = 'eval') {
  if (typeof x === 'number') assert.ok(Number.isFinite(x), `${where} is ${x}`);
  else if (Array.isArray(x)) x.forEach((v, i) => assertNoNaN(v, `${where}[${i}]`));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) assertNoNaN(v, `${where}.${k}`);
}

// Every position of a timeline: the start, then after each placement.
const positions = tl => [-1, ...tl.placements.keys()].map(i => E.positionAfter(tl, i));

// A board from its bottom rows (top first, as on screen), padded with empty rows to 22.
function board(...bottom) {
  return Array(T.BOARD_ROWS - bottom.length).fill('..........').concat(bottom);
}
// One player's state; o overrides any field.
function ps(o = {}) {
  return Object.assign({ board: board(), queue: [], hold: null, next: [], b2b: -1, combo: -1, surge: null,
    attack: 0, recentOutput: 0, recentPieces: 0 }, o);
}
const values = (p, frame = 0) => E.features(p, frame, W).values;
const raw = (p, frame = 0) => E.features(p, frame, W).raw;

// Seeded random numbers, so the random positions are the same on every run.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
function randomPlayer(rand) {
  const int = n => Math.floor(rand() * n);
  const piece = () => 'IJLOSTZ'[int(7)];
  const heights = Array.from({ length: 10 }, () => int(19));
  const rows = Array.from({ length: T.BOARD_ROWS }, (_, y) => {
    const fromBottom = T.BOARD_ROWS - y;
    return heights.map(h => (fromBottom <= h && rand() > 0.12 ? 'G' : '.')).join('');
  });
  return ps({
    board: rows,
    queue: Array.from({ length: int(4) }, () => ({ lines: 1 + int(6), readyFrame: int(900), estimated: rand() < 0.3 })),
    hold: rand() < 0.2 ? null : piece(), next: Array.from({ length: 5 }, piece),
    b2b: int(8) - 1, combo: int(10) - 1, surge: rand() < 0.3 ? null : int(20),
    attack: int(80), recentOutput: int(30), recentPieces: int(25)
  });
}
const randomPositions = (n, seed) => {
  const rand = rng(seed);
  return Array.from({ length: n }, () => ({ frame: Math.floor(rand() * 900), players: [randomPlayer(rand), randomPlayer(rand)] }));
};

// ---- 1-3: equal positions, swapping, terms adding up ----

test('equal positions: exactly 0.5 and every term 0', () => {
  const states = positions(stacklab).flatMap(p => p.players).concat(randomPositions(50, 1).flatMap(p => p.players));
  for (const s of states) {
    const e = E.evaluate({ frame: 1000, players: [s, s] });
    assert.deepStrictEqual(e.p, [0.5, 0.5]);
    assert.strictEqual(e.lines, 0);
    for (const t of Object.values(e.terms)) for (const v of Object.values(t)) assert.strictEqual(v, 0);
  }
});

test('swapping the players gives exactly 1 - P and negates every term exactly', () => {
  const all = FIXTURES.flatMap(([, tl]) => positions(tl)).concat(randomPositions(500, 2));
  for (const pos of all) {
    const e = E.evaluate(pos);
    const s = E.evaluate({ frame: pos.frame, players: [pos.players[1], pos.players[0]] });
    assert.ok(s.p[0] === 1 - e.p[0] && s.p[1] === 1 - e.p[1], `${s.p} vs ${e.p}`);
    assert.ok(s.lines === -e.lines);
    for (const [term, parts] of Object.entries(e.terms)) for (const [k, v] of Object.entries(parts)) assert.ok(s.terms[term][k] === -v, `${term}.${k}`);
    assert.deepStrictEqual(s.players, [e.players[1], e.players[0]]);
  }
});

test('the parts add up to each term, and the terms to the total', () => {
  for (const pos of FIXTURES.flatMap(([, tl]) => positions(tl)).concat(randomPositions(200, 3))) {
    const e = E.evaluate(pos);
    let lines = 0;
    for (const [term, keys] of Object.entries(E.TERMS)) {
      const t = e.terms[term];
      assert.deepStrictEqual(Object.keys(t), ['total', ...keys]);
      assert.strictEqual(keys.reduce((s, k) => s + t[k], 0), t.total);
      lines += t.total;
    }
    assert.strictEqual(lines, e.lines);
    assert.deepStrictEqual(e.p, E.winChance(e.lines));
    assert.strictEqual(e.p[0] + e.p[1], 1);
  }
});

test('the scale: 10 lines ahead is 3:1, 20 is 9:1', () => {
  assert.ok(Math.abs(E.winChance(10)[0] - 0.75) < 1e-15);
  assert.ok(Math.abs(E.winChance(20)[0] - 0.9) < 1e-15);
  assert.ok(Math.abs(E.winChance(-10)[0] - 0.25) < 1e-15);
});

// ---- 4: no peeking ----

// A copy of tl cut after placement i: later placements and their garbage events dropped, no result or ends.
function cutAfter(tl, i) {
  const placements = tl.placements.slice(0, i + 1);
  const sends = [0, 1].map(p => placements.filter(r => r.player === p && r.sent > 0).length);
  const kept = [0, 0];
  const garbage = tl.garbage.filter(g => kept[g.from]++ < sends[g.from]);
  return Object.assign({}, tl, {
    winner: null, players: tl.players.map(p => Object.assign({}, p, { end: null })), placements, garbage
  });
}

test('no peeking: the eval after placement i is the same from a timeline cut after i', () => {
  for (const [name, tl] of FIXTURES) {
    for (let i = -1; i < tl.placements.length; i++) {
      const cut = cutAfter(tl, i);
      assert.deepStrictEqual(T.validateTimeline(cut), [], `${name} cut ${i}`);
      assert.deepStrictEqual(E.positionAfter(cut, i), E.positionAfter(tl, i), `${name} position ${i}`);
      assert.deepStrictEqual(E.evaluate(E.positionAfter(cut, i)), E.evaluate(E.positionAfter(tl, i)), `${name} eval ${i}`);
    }
  }
});

test('positionAtFrame uses every placement at or before the frame, and nothing after', () => {
  for (const [, tl] of FIXTURES) {
    for (const frame of [0, 300, 1000, 2000, 2105]) {
      const pos = E.positionAtFrame(tl, frame);
      const i = tl.placements.filter(r => r.frame <= frame).length - 1;
      assert.strictEqual(pos.frame, frame);
      assert.deepStrictEqual(E.positionAtFrame(cutAfter(tl, i), frame), pos);
    }
  }
});

// ---- 5: features on hand-built boards ----

test('space: S = 20, 8, 5, 0, -3 are worth 20, 8, 2, -8, -14 lines', () => {
  const tower = h => board(...Array(h).fill('G.........'));
  const cases = [[0, 0, 20], [12, 0, 8], [10, 5, 2], [15, 5, -8], [15, 8, -14]];
  for (const [h, incoming, value] of cases) {
    const p = ps({ board: tower(h), queue: incoming ? [{ lines: incoming, readyFrame: 0, estimated: false }] : [] });
    assert.strictEqual(raw(p).safeRows, 20 - h - incoming);
    assert.strictEqual(values(p).space, value, `height ${h}, incoming ${incoming}`);
  }
});

test('incoming garbage counts fully whether it is ready or not; ready and estimated lines are reported', () => {
  const q = [{ lines: 2, readyFrame: 100, estimated: false }, { lines: 3, readyFrame: 400, estimated: true }];
  const p = ps({ queue: q });
  assert.deepStrictEqual([raw(p, 200).incoming, raw(p, 200).incomingReady, raw(p, 200).incomingEstimated], [5, 2, 3]);
  assert.strictEqual(values(p, 200).space, values(p, 500).space);
});

test('dirty rows: covered garbage is dirty, exposed garbage is not, and a row counts once', () => {
  const exposed = board('GGGG.GGGGG', 'GGGG.GGGGG', 'GGGG.GGGGG');
  assert.strictEqual(E.dirtyRows(exposed), 0);
  const covered = board('....O.....', 'GGGG.GGGGG', 'GGGG.GGGGG', 'GGGG.GGGGG');
  assert.strictEqual(E.dirtyRows(covered), 3);
  assert.strictEqual(values(ps({ board: covered })).dirtyRows, -1.5);
  const manyHoles = board('GGGGGGGGG.', 'G.G.G.G.G.');
  assert.strictEqual(E.dirtyRows(manyHoles), 1);
});

test('bumpiness skips both sides of the lowest column', () => {
  assert.strictEqual(E.bumpiness(board(...Array(4).fill('GGGGGGGGG.'))), 0);
  assert.strictEqual(E.bumpiness(board(...Array(4).fill('G.GGGGGGGG'))), 0);
  assert.strictEqual(E.bumpiness(board('.GGGGGGGG.', '.GGGGGGGG.', 'GGGGGGGGG.', 'GGGGGGGGG.')), 2);
  assert.strictEqual(values(ps({ board: board('.GGGGGGGG.', '.GGGGGGGG.', 'GGGGGGGGG.', 'GGGGGGGGG.') })).bumpiness, -0.2);
});

test('well rows: a clean well counts its rows, capped at 8 for the value', () => {
  const well4 = board(...Array(4).fill('GGGGGGGGG.'));
  assert.strictEqual(E.wellRows(well4), 4);
  assert.strictEqual(values(ps({ board: well4 })).wellRows, 2);
  const well10 = board(...Array(10).fill('GGGG.GGGGG'));
  assert.strictEqual(E.wellRows(well10), 10);
  assert.strictEqual(values(ps({ board: well10 })).wellRows, 4); // 8 rows at most
});

test('well rows: a covered well is not open to the sky, so it counts 0', () => {
  assert.strictEqual(E.wellRows(board('.........O', ...Array(4).fill('GGGGGGGGG.'))), 0);
  assert.strictEqual(values(ps({ board: board('.........O', ...Array(4).fill('GGGGGGGGG.')) })).wellRows, 0);
});

test('well rows: gaps in different columns only count where one column is open above them', () => {
  // Gaps in columns 0, 1, 2 from the bottom up: columns 0 and 1 are covered, column 2 is open above the top row only.
  assert.strictEqual(E.wellRows(board('GG.GGGGGGG', 'G.GGGGGGGG', '.GGGGGGGGG')), 1);
  // Gaps alternating between columns 0 and 9: each column is covered by the row above, except the top one.
  assert.strictEqual(E.wellRows(board('GGGGGGGGG.', '.GGGGGGGGG', 'GGGGGGGGG.', '.GGGGGGGGG')), 1);
  // A run broken by a row with two gaps: the longest run counts.
  assert.strictEqual(E.wellRows(board(...Array(3).fill('GGGGGGGGG.'), 'GGGG.GGGG.', ...Array(2).fill('GGGGGGGGG.'))), 3);
});

test('well rows: a lopsided stack (left 6 columns tall, right 4 empty) counts 0', () => {
  const lopsided = board(...Array(12).fill('GGGGGG....'));
  assert.strictEqual(E.wellRows(lopsided), 0);
  assert.strictEqual(values(ps({ board: lopsided })).wellRows, 0);
});

test('quad well: 4 full rows over the column top, with the I in play or hold', () => {
  const well = board(...Array(4).fill('GGGGGGGGG.'));
  assert.ok(E.quadWell(well));
  assert.ok(!E.quadWell(board(...Array(3).fill('GGGGGGGGG.'))));
  assert.ok(!E.quadWell(board('.........O', ...Array(4).fill('GGGGGGGGG.'))));
  assert.strictEqual(E.readyAttack(ps({ board: well, next: ['I', 'T'] })), 'quad');
  assert.strictEqual(E.readyAttack(ps({ board: well, hold: 'I', next: ['T'] })), 'quad');
  assert.strictEqual(E.readyAttack(ps({ board: well, next: ['T', 'I'] })), null);
  assert.strictEqual(values(ps({ board: well, hold: 'I' })).ready, 2);
});

test('TSD slot: found with the T in play or hold, not when the T is only in next[1]', () => {
  const slot = board('GGGG..GGGG', 'GGG...GGGG', 'GGGG.GGGGG');
  assert.ok(E.tsdSlot(slot));
  assert.ok(!E.tsdSlot(board('GGG...GGGG', 'GGGG.GGGGG'))); // no overhang: only 2 corners
  assert.ok(!E.tsdSlot(board('GGG.GGGGGG', 'GGG...GGGG', 'GGGG.GGGGG'))); // the cell above the middle is closed
  assert.strictEqual(E.readyAttack(ps({ board: slot, next: ['T'] })), 'tsd');
  assert.strictEqual(E.readyAttack(ps({ board: slot, hold: 'T', next: ['O'] })), 'tsd');
  assert.strictEqual(E.readyAttack(ps({ board: slot, next: ['O', 'T'] })), null);
  // Known weak spot: the overhang covers a cell, so the setup counts a dirty row until the T arrives.
  assert.strictEqual(E.dirtyRows(slot), 1);
});

// ---- 6: incoming garbage queue ----

const EMPTY = board();
function rec(player, frame, o = {}) {
  return Object.assign({
    round: 1, player, n: 0, t: frame * 1000 / 60, frame,
    piece: 'T', rot: '0', x: 3, y: 20, cells: [[4, 20], [3, 21], [4, 21], [5, 21]], hold: null, next: [],
    spin: null, allSpin: false, lines: 0, clearType: null, allClear: false,
    attack: 0, sent: 0, cancelled: 0, garbageIn: 0, b2b: -1, combo: -1, surge: null, surgeReleased: null,
    boardBefore: EMPTY, boardAfter: EMPTY, pendingBefore: [], opp: { height: 0, pending: 0, b2b: -1, surge: null }
  }, o);
}
function timeline(records, garbage, ends = [null, null], winner = null) {
  const count = [0, 0];
  for (const r of records) r.n = ++count[r.player];
  const tl = { version: 2, source: 'test', round: 1, rules: {}, winner, garbage, placements: records,
    players: [{ name: 'a', startBoard: EMPTY, end: ends[0] }, { name: 'b', startBoard: EMPTY, end: ends[1] }] };
  assert.deepStrictEqual(T.validateTimeline(tl), []);
  return tl;
}

test('queue: known chunks keep their pendingBefore timing; lines sent since are estimated', () => {
  const tl = timeline([
    rec(0, 100, { pendingBefore: [{ lines: 3, readyFrame: 90 }, { lines: 2, readyFrame: 150 }], cancelled: 1, garbageIn: 2 }),
    rec(1, 200, { attack: 4, sent: 4 }),
    rec(0, 260, { pendingBefore: [{ lines: 2, readyFrame: 150 }, { lines: 4, readyFrame: 236 }] })
  ], [{ t: 200 * 1000 / 60, frame: 200, from: 1, to: 0, lines: 4, readyFrame: 220 }]);
  assert.deepStrictEqual(E.positionAfter(tl, 0).players[0].queue, [{ lines: 2, readyFrame: 150, estimated: false }]);
  const p = E.positionAfter(tl, 1).players[0];
  assert.deepStrictEqual(p.queue, [{ lines: 2, readyFrame: 150, estimated: false }, { lines: 4, readyFrame: 220, estimated: true }]);
  const f = raw(p, 200);
  assert.deepStrictEqual([f.incoming, f.incomingReady, f.incomingEstimated], [6, 2, 4]);
  // The receiver's next placement replaces the estimate with the real timing.
  assert.deepStrictEqual(E.positionAfter(tl, 2).players[0].queue,
    [{ lines: 2, readyFrame: 150, estimated: false }, { lines: 4, readyFrame: 236, estimated: false }]);
});

test('queue: a send with no GarbageEvent (hand-made timeline) still counts, as ready when sent', () => {
  const tl = timeline([rec(0, 60, { attack: 3, sent: 3 }), rec(0, 120, { attack: 2, sent: 2 })],
    [{ t: 2000, frame: 120, from: 0, to: 1, lines: 2, readyFrame: 150 }]);
  assert.deepStrictEqual(E.positionAfter(tl, 1).players[1].queue,
    [{ lines: 3, readyFrame: 60, estimated: true }, { lines: 2, readyFrame: 150, estimated: true }]);
});

test('queue: on the Stack lab fixture it equals pendingBefore at every placement', () => {
  stacklab.placements.forEach((r, i) => {
    const q = E.positionAfter(stacklab, i - 1).players[r.player].queue;
    assert.deepStrictEqual(q.map(g => [g.lines, g.readyFrame]), r.pendingBefore.map(g => [g.lines, g.readyFrame]), `placement ${i}`);
  });
});

// ---- 7: missing data ----

test('no surge data (Stack lab): the surge term is 0 and nothing is NaN', () => {
  for (const pos of positions(stacklab)) {
    const e = E.evaluate(pos);
    assert.strictEqual(e.terms.threat.surge, 0);
    assertNoNaN(e);
  }
});

test('a player with no pieces (disconnect): no NaN', () => {
  const tl = timeline([rec(0, 60, { attack: 2, sent: 2 }), rec(0, 300)],
    [{ t: 1000, frame: 60, from: 0, to: 1, lines: 2, readyFrame: 80 }],
    [{ frame: 300, t: 5000, reason: 'winner' }, { frame: 200, t: 200 * 1000 / 60, reason: 'disconnect' }], 0);
  const ev = E.evalRound(tl);
  assertNoNaN(ev);
  assert.deepStrictEqual(ev.points[2].players[1].incoming, 2);
  assert.ok(!/NaN|Infinity/.test(formatRound(tl, CONFIG, { all: true, terms: true })));
});

// ---- 8: the fixture check and the worked example ----

test('fixture check: the eval turns against player 0 before the end, because of board health', () => {
  const ev = E.evalRound(stacklab, CONFIG); // M3's weights: this check is from the M3 report
  const pts = ev.points.slice(1);
  let k = pts.length;
  while (k > 0 && pts[k - 1].p[0] < 0.5) k--; // pts[k..] are all below 50%, pts[k - 1] is not
  assert.ok(k < pts.length && k > 0);
  const turn = pts[k];
  const lastOwn = stacklab.placements.filter(r => r.player === 0).pop();
  assert.ok(lastOwn.t - turn.t >= 2000, `turns at ${turn.t} ms, last piece at ${lastOwn.t} ms`);
  const totals = Object.values(turn.terms).map(t => t.total);
  const inFavour = totals.filter(x => x > 0).reduce((s, x) => s + x, 0);
  assert.ok(turn.terms.health.total < 0 && -turn.terms.health.total > inFavour,
    `health ${turn.terms.health.total}, terms in favour ${inFavour}`);
  assert.deepStrictEqual([turn.player, turn.n], [1, 42]); // the bot's single at 35.00 s
});

test('worked example: after player 0\'s 33rd piece (35.22 s)', () => {
  const i = stacklab.placements.findIndex(r => r.player === 0 && r.n === 33);
  const e = E.evaluate(E.positionAfter(stacklab, i));
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  near(e.lines, -7.05);
  near(e.p[0], 0.3155017923037232);
  const expected = {
    health: { total: -7.5, space: -8, dirtyRows: 2, bumpiness: -1.5 },
    threat: { total: -1, surge: 0, b2b: 1, combo: -0.5, wellRows: -1.5, ready: 0 },
    tempo: { total: -0.3, pace: -0.3 },
    pressure: { total: 1.75, netGarbage: 1.75 }
  };
  for (const [term, parts] of Object.entries(expected)) for (const [k, v] of Object.entries(parts)) near(e.terms[term][k], v);
  const pick = f => [f.height, f.incoming, f.safeRows, f.dirtyRows, f.bumpiness, f.wellRows, f.b2b, f.combo, f.ready, f.recentOutput, f.attack];
  assert.deepStrictEqual(e.players.map(pick), [[15, 0, 5, 0, 16, 1, 1, -1, null, 0, 9], [10, 0, 10, 4, 1, 4, -1, 1, null, 1, 2]]);
});

// ---- 9: print-round ----

test('print-round shows the eval column (and the terms with --terms), with no NaN', () => {
  const text = formatRound(stacklab, CONFIG, { all: true, m3: true });
  assert.ok(text.includes("eval = you's win chance after the placement"), text);
  assert.ok(/^\s*35\.22 s\s+you\s+33\s+O\s.*\s32%$/m.test(text), text);
  const withTerms = formatRound(stacklab, CONFIG, { all: true, terms: true, m3: true });
  assert.ok(/^\s*35\.22 s\s+you\s+33\s+O\s.*\s32%\s+-7\.5\s+-1\.0\s+-0\.3\s+\+1\.8$/m.test(withTerms), withTerms);
  for (const t of [text, withTerms, formatRound(ttrm, CONFIG, { all: true, terms: true })]) assert.ok(!/NaN|Infinity|undefined/.test(t));
});

test('evalRound: a start point plus one per placement, with no round result in it', () => {
  for (const [, tl] of FIXTURES) {
    const ev = E.evalRound(tl);
    assert.strictEqual(ev.points.length, tl.placements.length + 1);
    assert.deepStrictEqual([ev.points[0].i, ev.points[0].p], [null, [0.5, 0.5]]);
    assert.ok(!('winner' in ev) && !JSON.stringify(ev).includes('"reason"'));
    assertNoNaN(ev);
  }
});

// ---- M7: M7's weights are the default for evalRound and the CLIs; the M6 fit and M3 stay options; the grader keeps M6 ----

test('evalRound, eval-round.js and print-round default to M7; --fitted / --m3 / withWeights give the M6 fit and M3', () => {
  const def = E.evalRound(stacklab);
  assert.deepStrictEqual(def.config, CONFIG.evalM7);
  assert.strictEqual(E.DEFAULT, E.M7);
  assert.strictEqual(E.withWeights(CONFIG).eval, CONFIG.evalM7);
  assert.deepStrictEqual(E.evalRound(stacklab, E.withWeights(CONFIG, 'fitted')).config, CONFIG.evalFitted);
  assert.strictEqual(E.FITTED.eval, CONFIG.evalFitted);
  assert.deepStrictEqual(E.evalRound(stacklab, E.withWeights(CONFIG, 'm3')).config, CONFIG.eval);
  assert.deepStrictEqual(E.evalRound(stacklab, CONFIG).config, CONFIG.eval);
  const i = stacklab.placements.findIndex(r => r.player === 0 && r.n === 33);
  assert.deepStrictEqual(def.points[i + 1].p, E.evaluate(E.positionAfter(stacklab, i), E.M7).p);
  // M7 points carry the confidence factor; M6 and M3 points don't.
  assert.ok(def.points.every(pt => pt.confidence > 0 && 'speed' in pt.terms.tempo));
  assert.ok(E.evalRound(stacklab, E.FITTED).points.every(pt => !('confidence' in pt) && !('speed' in pt.terms.tempo)));
  const out = formatRound(stacklab, CONFIG, { all: true });
  assert.ok(out.includes('(M7 weights; tested on SS to X+ only)'), out);
  assert.ok(formatRound(stacklab, CONFIG, { all: true, fitted: true }).includes('M6 fitted weights; not shown reliable in the first 20 s'));
  assert.ok(formatRound(stacklab, CONFIG, { all: true, m3: true }).includes("(M3's weights)"));
  assert.notStrictEqual(out, formatRound(stacklab, CONFIG, { all: true, fitted: true }));
  assert.throws(() => E.withWeights(CONFIG, 'other'));
  assertNoNaN(def);
});

test('the move grader keeps the M6 fit (evalFitted), whatever the default is', () => {
  assert.strictEqual(require('../evaluator/grade.js').EVAL_CFG.eval, CONFIG.evalFitted);
});

test("evaluate() uses the weights it's given: check-eval.js passes CONFIG and keeps reporting M3", () => {
  const pos = E.positionAfter(stacklab, 40);
  assert.deepStrictEqual(E.evaluate(pos), E.evaluate(pos, CONFIG));
  assert.notDeepStrictEqual(E.evaluate(pos, CONFIG).p, E.evaluate(pos, E.FITTED).p);
  const src = fs.readFileSync(path.join(__dirname, '..', 'evaluator', 'check-eval.js'), 'utf8');
  assert.ok(src.includes('E.evaluate(pos, CONFIG)') && !src.includes('withWeights') && !src.includes('FITTED'));
});

console.log(`\n${passed} tests passed`);
