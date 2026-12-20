const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Engine } = require('@haelp/teto/engine');
const M = require('../evaluator/moves.js');
const E = require('../evaluator/eval.js');
const G = require('../evaluator/grade.js');
const P = require('../evaluator/grade-pool.js');
const CONFIG = require('../evaluator/config.js');

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('ok  ' + name); }

const FIXTURE = path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const prep = G.prepareRound(fixture, 0);
const tl = prep.tl;
// Most tests check the old grader's search (config.js gradingOld); Two judges, the default, has its own tests.
const OLD = CONFIG.gradingOld;
// Small widths keep the fixture tests fast; the hand-built tests use the real settings.
const SMALL = Object.assign({}, OLD, { width: 2, recheckWidth: 3, screen: 3 });
const late = prep.items.map((it, i) => i).filter(i => tl.placements[i].t >= OLD.earlySeconds * 1000);

// ---- hand-built positions ----

const base0 = prep.items[0].position;   // the fixture's first position: no garbage, no B2B
const yDown = cells => cells.map(([x, y]) => [x, 39 - y]);   // hand-written cells use y = rows from the bottom
// rows: the bottom rows of a board, top first ('X' = filled). -> 40 row strings for the eval.
const rows40 = rows => Array(40 - rows.length).fill('..........').concat(rows.map(r => r.replace(/X/g, 'G')));

// An engine snapshot with this board, piece in play and visible queue; garbage = incoming chunks [{ amount, ready }].
function snapshotWith(rows, piece, next, garbage = []) {
  const eng = new Engine(base0.initializer);
  eng.fromSnapshot(base0.snapshot);
  const st = eng.board.state;
  for (const row of st) row.fill(null);
  rows.slice().reverse().forEach((r, y) => { for (let x = 0; x < 10; x++) if (r[x] === 'X') st[y][x] = { mino: 'gb', connections: 0 }; });
  eng.initiatePiece(piece.toLowerCase());
  const snap = eng.snapshot();
  const q = next.map(p => p.toLowerCase());
  snap.queue = { value: q.concat(snap.queue.value.slice(q.length)), bag: snap.queue.bag };
  snap._queue = { value: q.concat(snap._queue.value.slice(q.length)), bag: snap._queue.bag };
  const speed = base0.options.garbagespeed;
  snap.garbage = Object.assign({}, snap.garbage, {
    queue: garbage.map((g, k) => ({ frame: g.ready ? snap.frame - speed - 1 : snap.frame, amount: g.amount, size: 1, cid: 900 + k, gameid: 1, confirmed: true }))
  });
  return snap;
}
const sideOf = (rows, piece, garbage = []) => ({
  board: rows40(rows), queue: garbage.map(g => ({ lines: g.amount, readyFrame: 0, estimated: false })), hold: null, next: [piece],
  b2b: -1, combo: -1, surge: 0, attack: 0, recentOutput: 0, recentPieces: 0
});

// A grading context: the mover's board, piece and queue; optionally an opponent board with its own pieces.
function handBuilt({ rows, piece, next, garbage = [], opp = null, t = 30000 }) {
  const snap = snapshotWith(rows, piece, next, garbage);
  const position = Object.assign({}, base0, { snapshot: snap, frame: snap.frame, piece, hold: null, holdAllowed: false, next: next.slice(0, 5) });
  const oppRows = opp ? opp.rows : [];
  const base = { frame: snap.frame, players: [sideOf(rows, piece, garbage), sideOf(oppRows, opp ? opp.piece : 'O', opp ? opp.garbage || [] : [])] };
  let oppCap = null;
  if (opp) {
    const os = snapshotWith(opp.rows, opp.piece, opp.next, opp.garbage || []);
    oppCap = { spawn: os, now: os, toppedOut: false, options: base0.options, initializer: base0.initializer };
  }
  return { position, base, mover: 0, t, boardBefore: rows40(rows), opp: oppCap };
}
const movesOf = ctx => { const mv = M.findMoves(ctx.position); return mv.current.concat(mv.hold || []); };
const pick = (ctx, cells, spin = null) => {
  const want = M.cellKey(yDown(cells));
  const m = movesOf(ctx).find(x => M.cellKey(x.cells) === want && (spin === undefined || x.spin === spin));
  assert.ok(m, `no move with cells ${JSON.stringify(cells)}`);
  return { piece: m.piece, cells: m.cells, spin: m.spin };
};
const withPlayed = (ctx, played) => Object.assign({}, ctx, { played });
const sameCells = (move, cells) => M.cellKey(move.cells) === M.cellKey(yDown(cells));
const isFlagged = g => ['Inaccuracy', 'Mistake', 'Blunder'].includes(g);

// Cheese: each row full except one hole, holes in different columns so every hole is covered.
const cheese = (n, top) => {
  const out = [];
  for (let k = 0; k < n; k++) { const h = (k * 3) % 10; out.push('XXXXXXXXXX'.split('').map((c, x) => (x === h ? '.' : c)).join('')); }
  out.reverse();   // top first
  if (top) out[0] = top;
  return out;
};

(async () => {

await test('TSD slot with T in play: best is the TSD; a flat T elsewhere is Inaccuracy or worse with "missed attack"', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'] });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])), { grading: OLD });
  assert.strictEqual(r.state, 'graded');
  assert.ok(sameCells(r.best.move, [[3, 1], [4, 1], [5, 1], [4, 0]]) && r.best.move.spin === 'full', JSON.stringify(r.best.move));
  assert.ok(isFlagged(r.grade), `${r.grade} ${r.loss}`);
  const ma = r.labels.find(l => l.kind === 'missedAttack');
  assert.ok(ma && ma.lines >= 2, JSON.stringify(r.labels));
  console.log(`    (${r.grade}, loss ${r.loss.toFixed(3)}, missed attack +${ma.lines})`);
});

await test('saving up beats the quick clear: one piece prefers the triple now, the look-ahead prefers building the quad', () => {
  const ctx = handBuilt({ rows: ['XXXXX.....', 'XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.'], piece: 'I', next: ['Z', 'I', 'O', 'L', 'J'] });
  const vertical = [[9, 0], [9, 1], [9, 2], [9, 3]], flat = [[5, 3], [6, 3], [7, 3], [8, 3]];
  const played = pick(ctx, vertical);
  const one = G.gradePlacement(withPlayed(ctx, played), { grading: Object.assign({}, OLD, { depth: 1 }) });
  const five = G.gradePlacement(withPlayed(ctx, played), { grading: OLD });
  assert.ok(sameCells(one.best.move, vertical), 'one piece: ' + JSON.stringify(one.best.move.cells));
  assert.ok(sameCells(five.best.move, flat), 'look-ahead: ' + JSON.stringify(five.best.move.cells));
  assert.ok(five.loss > 0);
  console.log(`    (the triple: one piece ${one.grade}, look-ahead ${five.grade} with loss ${five.loss.toFixed(3)})`);
});

await test('likely misdrop: an O one column over, covering a 4-row well with the I coming', () => {
  const ctx = handBuilt({ rows: ['XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.'], piece: 'O', next: ['I', 'L', 'J', 'S', 'Z'] });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[8, 4], [9, 4], [8, 5], [9, 5]])), { grading: OLD });
  assert.ok(['Mistake', 'Blunder'].includes(r.grade), `${r.grade} ${r.loss}`);
  const md = r.labels.find(l => l.kind === 'likelyMisdrop');
  assert.ok(md, JSON.stringify(r.labels));
  assert.strictEqual(Math.min(...md.near.cells.map(c => c[0])), 7);
  console.log(`    (${r.grade}, loss ${r.loss.toFixed(3)})`);
});

await test('missed kill: a TSD would top out the opponent whatever they do; not taking it is labelled and the TSD is worth 1', () => {
  const opp = { rows: cheese(17, '.XXX.XXXX.'), piece: 'O', next: ['O', 'O', 'O', 'O', 'O'] };
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], opp });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])), { grading: OLD });
  assert.strictEqual(r.state, 'graded');
  assert.ok(r.labels.some(l => l.kind === 'missedKill'), JSON.stringify(r.labels));
  assert.strictEqual(r.best.value, 1);
  assert.ok(r.best.kills && sameCells(r.best.move, [[3, 1], [4, 1], [5, 1], [4, 0]]));
  console.log(`    (${r.grade}, loss ${r.loss.toFixed(3)})`);
});

await test('no missed kill when the opponent tops out anyway', () => {
  const opp = { rows: cheese(19, 'XXXX.XXXXX'), piece: 'O', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] };
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], opp });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])), { grading: OLD });
  assert.strictEqual(r.state, 'graded');
  assert.ok(!r.labels.some(l => l.kind === 'missedKill'), JSON.stringify(r.labels));
  assert.strictEqual(r.best.kills, false);
  const sc = { opp: ctx.opp, position: ctx.position, killCache: new Map() };
  assert.ok(G.killTest(sc, 5) && G.killTest(sc, 0));   // the TSD would "kill", but so does doing nothing
});

const lostRows = cheese(17, '.XXX.XXXX.');
await test('lost: every move tops out (8 garbage ready, nothing can be cleared) -> state "lost", no grade', () => {
  const ctx = handBuilt({ rows: lostRows, piece: 'O', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] });
  const r = G.gradePlacement(withPlayed(ctx, { piece: 'O', cells: movesOf(ctx)[0].cells, spin: null }), { grading: OLD });
  assert.strictEqual(r.state, 'lost');
  assert.strictEqual(r.grade, undefined);
});

await test('forced: only one move clears a line (and so takes no garbage), and it was played -> "forced"', () => {
  const rows = cheese(17, 'XXXX.XXXXX');
  const ctx = handBuilt({ rows, piece: 'I', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[4, 16], [4, 17], [4, 18], [4, 19]])), { grading: OLD });
  assert.strictEqual(r.state, 'forced');
  const other = G.gradePlacement(withPlayed(ctx, { piece: 'I', cells: movesOf(ctx).find(m => !sameCells(m, [[4, 16], [4, 17], [4, 18], [4, 19]])).cells, spin: null }), { grading: OLD });
  assert.strictEqual(other.state, 'graded');   // not finding the only survivor is graded normally
  assert.strictEqual(other.played.value, 0);
});

await test('early: a placement before 20 s is not searched', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], t: 19999 });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])), { grading: OLD });
  assert.deepStrictEqual(r, { state: 'early' });
});

// ---- the fixture ----

const strip = r => JSON.stringify(Object.assign({}, r, { expansions: undefined }));

await test('no luck: changing the garbage random state (hole columns) changes no value, grade or label', () => {
  const pending = late.filter(i => prep.items[i].record.pendingBefore.length > 0).slice(0, 4);
  assert.ok(pending.length > 0);
  for (const i of pending) {
    const ctx = G.contextAt(prep, i);
    const a = G.gradePlacement(ctx, { grading: SMALL });
    const g = ctx.position.snapshot.garbage;
    const other = Object.assign({}, ctx, { position: Object.assign({}, ctx.position, {
      snapshot: Object.assign({}, ctx.position.snapshot, { garbage: Object.assign({}, g, { seed: (g.seed + 12345) % 2147483647, lastColumn: (g.lastColumn + 5) % 10 }) }) }) });
    assert.strictEqual(strip(G.gradePlacement(other, { grading: SMALL })), strip(a), `placement ${i}`);
  }
  console.log(`    (${pending.length} placements with garbage waiting)`);
});

await test('no peeking: changing every queued piece after the visible ones (both players) changes nothing', () => {
  const PIECES = ['i', 'j', 'l', 'o', 's', 't', 'z'];
  const scramble = (snap, seen) => {
    const f = q => ({ value: q.value.map((p, k) => (k < seen ? p : PIECES[(PIECES.indexOf(p) + 1 + (k % 6)) % 7])), bag: q.bag });
    return Object.assign({}, snap, { queue: f(snap.queue), _queue: f(snap._queue) });
  };
  for (const i of late.filter((_, k) => k % 10 === 3)) {
    const ctx = G.contextAt(prep, i), seen = ctx.position.options.nextcount;
    const a = G.gradePlacement(ctx, { grading: SMALL });
    const b = G.gradePlacement(Object.assign({}, ctx, {
      position: Object.assign({}, ctx.position, { snapshot: scramble(ctx.position.snapshot, seen) }),
      opp: ctx.opp && Object.assign({}, ctx.opp, { spawn: scramble(ctx.opp.spawn, seen), now: scramble(ctx.opp.now, seen) })
    }), { grading: SMALL });
    assert.strictEqual(strip(b), strip(a), `placement ${i}`);
  }
});

await test('no peeking: grading from a replay cut right after each lock gives the same result', () => {
  for (const i of late.filter((_, k) => k % 10 === 7)) {
    const rec = tl.placements[i];
    const cut = JSON.parse(JSON.stringify(fixture));
    for (const p of cut.replay.rounds[0]) {
      p.replay.events = p.replay.events.filter(e => !['keydown', 'keyup', 'ige'].includes(e.type) || e.frame <= rec.frame);
    }
    const prep2 = G.prepareRound(cut, 0);
    const j = prep2.tl.placements.findIndex(x => x.player === rec.player && x.n === rec.n);
    assert.strictEqual(strip(G.gradeAt(prep2, j, { grading: SMALL })), strip(G.gradeAt(prep, i, { grading: SMALL })), `placement ${i}`);
  }
});

await test('consistency: where no garbage entered, the grader\'s value for the played move (one piece) equals evalRound', () => {
  const ev = E.evalRound(tl, G.EVAL_CFG);
  const one = Object.assign({}, OLD, { depth: 1, earlySeconds: 0, screen: 3 });
  let checked = 0;
  prep.items.forEach((it, i) => {
    if (it.record.garbageIn > 0) return;
    const r = G.gradePlacement(G.contextAt(prep, i), { grading: one });
    if (!r.played || r.played.topout || r.played.kills) return;
    assert.strictEqual(r.played.value, ev.points[i + 1].p[it.record.player], `placement ${i}`);
    checked++;
  });
  assert.ok(checked > 50);
  console.log(`    (${checked} placements, exactly equal)`);
});

await test('same search: lines have exactly 5 placements; the best move, if played, has loss exactly 0 and the same value', () => {
  let swapped = 0;
  for (const i of late.filter((_, k) => k % 4 === 1)) {
    const ctx = G.contextAt(prep, i);
    const r = G.gradePlacement(ctx, { grading: SMALL });
    if (r.state !== 'graded') continue;
    for (const s of [r.played, r.best]) if (!s.topout && !s.kills) assert.strictEqual(s.line.length, 5);
    if (r.loss > 0 && !r.firstPass) {
      const again = G.gradePlacement(withPlayed(ctx, { piece: r.best.move.piece, cells: r.best.move.cells, spin: r.best.move.spin }), { grading: SMALL });
      assert.strictEqual(again.loss, 0);
      assert.strictEqual(again.played.value, r.best.value);
      swapped++;
    }
  }
  assert.ok(swapped > 0);
  console.log(`    (${swapped} placements re-graded with the best move as played)`);
});

await test('worker threads give exactly the same results as one process', async () => {
  const idx = late.filter((_, k) => k % 5 === 0);
  const tasks = () => P.blocks(FIXTURE, 0, idx, 2).map(t => Object.assign(t, { opts: { grading: SMALL } }));
  const flat = out => JSON.stringify(out.flatMap(o => o.results).map(r => Object.assign({}, r, { expansions: undefined })));
  const one = await P.runPool(tasks(), { workers: 0 });
  const many = await P.runPool(tasks(), { workers: 3 });
  assert.strictEqual(flat(many), flat(one));
  console.log(`    (${idx.length} placements, 3 workers)`);
});

// ---- the fixes ----

const PO = require('../evaluator/policy.js');
const modelOf = f => ({ full: { mean: PO.FEATURES.map(() => 0), sd: PO.FEATURES.map(() => 1), w: PO.FEATURES.map((_, j) => f(j)) },
  oneply: { mean: PO.ONEPLY.map(() => 0), sd: PO.ONEPLY.map(() => 1), w: PO.ONEPLY.map((_, j) => f(j)) } });
const FLAT = modelOf(() => 0);
const SOME = modelOf(j => (((j * 7) % 5) - 2) / 4);   // an arbitrary, uneven model
const ALL_ON = Object.assign({}, SMALL, { plausible: 0.9, opponentActs: true, noNonTSpin: true });

await test('Two judges at 1 placement is the default; the old grader is gradingOld; the other fixes are off; results have the rank and dirty flags', () => {
  assert.strictEqual(CONFIG.grading.twoJudges, true);
  assert.strictEqual(CONFIG.grading.depth, 1);
  assert.strictEqual(OLD.twoJudges, false);
  assert.strictEqual(OLD.depth, 5);
  for (const g of [CONFIG.grading, OLD]) {
    assert.strictEqual(g.plausible, 0);
    assert.strictEqual(g.opponentActs, false);
    assert.strictEqual(g.noNonTSpin, false);
  }
  assert.deepStrictEqual(CONFIG.grading, Object.assign({}, OLD, { twoJudges: true, depth: 1 }));
  for (const i of late.filter((_, k) => k % 20 === 2)) {
    const ctx = G.contextAt(prep, i);
    assert.strictEqual(strip(G.gradePlacement(ctx)), strip(G.gradePlacement(ctx, { grading: Object.assign({}, OLD, { twoJudges: true, depth: 1 }) })), `placement ${i}`);
  }
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'] });
  const best = G.gradePlacement(withPlayed(ctx, pick(ctx, [[3, 1], [4, 1], [5, 1], [4, 0]], 'full')), { grading: OLD });
  assert.strictEqual(best.playedRank, 1);
  const flat = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])), { grading: OLD });
  assert.ok(flat.playedRank > 1 && typeof flat.dirty.bestCleanNear02 === 'boolean');
});

await test('S1: garbage ready by an earlier placement has entered (can\'t be cancelled, still incoming); the opponent cancels at their rate', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], garbage: [{ amount: 3, ready: true }, { amount: 2 }] });
  const tsd = movesOf(ctx).find(m => sameCells(m, [[3, 1], [4, 1], [5, 1], [4, 0]]) && m.spin === 'full');
  const speed = ctx.position.options.garbagespeed;
  const kept = G.applyHeld(ctx.position, ctx.position.snapshot, tsd);
  assert.strictEqual(kept.dropped, 0);
  const cut = G.applyHeld(ctx.position, ctx.position.snapshot, tsd, ctx.position.snapshot.frame, speed);
  assert.strictEqual(cut.dropped, 3);                                       // the ready chunk entered
  // Without S1 the TSD cancels the ready chunk first; with it, only the 2-line chunk is left to cancel.
  assert.ok(kept.eng.garbageQueue.queue.every(g => g.amount <= 2) && cut.eng.garbageQueue.size <= 2);
  assert.ok(kept.res.garbage.reduce((x, y) => x + y, 0) <= cut.res.garbage.reduce((x, y) => x + y, 0));   // less to cancel: at least as much sent
  const sc = { oppActs: true, oppRate: 0.01, fpp: 30, mover: 0, oppSpeed: 20, base: { frame: 100, players: [{}, { queue: [] }] } };
  assert.ok(Math.abs(G.oppCancel(sc, { pieces: 3 }) - 0.6) < 1e-12);
  assert.strictEqual(G.oppCancel(Object.assign({}, sc, { oppActs: false }), { pieces: 3 }), 0);
  assert.ok(Math.abs(G.positionFor(sc, {}, { sent: 2, pieces: 3 }).players[1].queue[0].lines - 1.4) < 1e-12);
  assert.strictEqual(G.positionFor(sc, {}, { sent: 2, pieces: 1 }).players[1].queue[0].lines, 2);   // the move itself: not cancelled yet
});

await test('S2: no line has a non-T spin after its first placement (when the player has made none before)', () => {
  let checked = 0;
  const grading = Object.assign({}, SMALL, { noNonTSpin: true });
  for (const i of late.filter((_, k) => k % 6 === 2)) {
    const ctx = G.contextAt(prep, i, G.EVAL_CFG, { grading });
    if (ctx.nonTSpinBefore) continue;
    const r = G.gradePlacement(ctx, { grading });
    if (r.state !== 'graded') continue;
    for (const s of [r.played, r.best]) assert.ok(!s.line.slice(1).some(x => x.piece !== 'T' && x.spin), JSON.stringify(s.line));
    checked++;
  }
  assert.ok(checked > 0);
  console.log(`    (${checked} placements)`);
});

await test('L with p = 1 and a flat model is the full search with no screening', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'] });
  const played = withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]]));
  const small = { width: 4, recheckWidth: 4 };
  const a = G.gradePlacement(played, { grading: Object.assign({}, OLD, small, { plausible: 1 }), policy: FLAT });
  const b = G.gradePlacement(played, { grading: Object.assign({}, OLD, small, { screen: 1000 }) });
  assert.strictEqual(a.loss, b.loss);
  assert.strictEqual(a.best.value, b.best.value);
  assert.strictEqual(a.played.value, b.played.value);
  assert.strictEqual(a.plausible, movesOf(ctx).length);
});

await test('L: the played move is always valued; plausible sets are smaller than the move list', () => {
  for (const i of late.filter((_, k) => k % 10 === 5)) {
    const r = G.gradeAt(prep, i, { grading: Object.assign({}, SMALL, { plausible: 0.9 }), policy: SOME });
    if (r.state !== 'graded') continue;
    assert.ok(typeof r.played.value === 'number' && r.plausible >= 1 && r.plausible < 60);
  }
});

await test('Two judges: with a flat model it is the plain short search up to near-ties; moves the model prefers but values lower leave the played move Best', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'] });
  const played = withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]]));   // the flat T, far from the TSD
  const g = sw => Object.assign({}, OLD, { depth: 1 }, sw);
  const flat = G.gradePlacement(played, { grading: g({ twoJudges: true }), policy: FLAT });
  const plain = G.gradePlacement(played, { grading: g({ screen: 1000 }) });
  // Flat model: every move qualifies on the model, so the suggestion is within the Excellent cutoff of the best value.
  assert.ok(flat.loss <= plain.loss + 1e-12 && flat.loss >= plain.loss - OLD.cutoffs.excellent - 1e-12, `${flat.loss} vs ${plain.loss}`);
  assert.ok(sameCells(plain.best.move, [[3, 1], [4, 1], [5, 1], [4, 0]]), JSON.stringify(plain.best.move.cells));
  // Landing high is all this model likes: the moves it rates above the flat T all have a lower value.
  const L = PO.FEATURES.indexOf('landing');
  const high = modelOf(j => (j === L ? 10 : 0));
  const r = G.gradePlacement(played, { grading: g({ twoJudges: true }), policy: high });
  assert.strictEqual(r.grade, 'Best');
  assert.strictEqual(r.loss, 0);
  assert.strictEqual(r.bothRank, 1);        // no move beats it on both judges ("no complaint")
  assert.ok(r.playedRank > 1);              // but the model's own rank puts higher-landing moves ahead
});

await test('Two judges: among qualifying near-ties the suggestion is the move the model rates highest', () => {
  // This model only likes landing low; at 1 placement the values are the plain short search's.
  const L = PO.FEATURES.indexOf('landing');
  const low = modelOf(j => (j === L ? -10 : 0));
  const landing = cells => cells.reduce((s, c) => s + 40 - c[1], 0) / cells.length;
  const g = sw => Object.assign({}, OLD, { depth: 1 }, sw);
  let checked = 0;
  for (const i of late.filter((_, k) => k % 6 === 1)) {
    const ctx = G.contextAt(prep, i);
    const plain = G.gradePlacement(ctx, { grading: g({ screen: 1000 }) });
    const tj = G.gradePlacement(ctx, { grading: g({ twoJudges: true }), policy: low });
    if (plain.state !== 'graded' || tj.state !== 'graded') continue;
    assert.ok(tj.loss <= plain.loss + 1e-12);
    // The plain best qualifies when the model rates it at least as likely as the played move and it beats it.
    if (plain.loss > 0 && landing(plain.best.move.cells) <= landing(tj.played.move.cells) + 1e-9) {
      checked++;
      assert.ok(tj.best.value >= plain.best.value - OLD.cutoffs.excellent - 1e-12);
      assert.ok(landing(tj.best.move.cells) <= landing(plain.best.move.cells) + 1e-9);
    }
  }
  assert.ok(checked > 0);
});

await test('L-short at 1 placement gives the model the real 2-piece score', () => {
  const i = late[3];
  const ctx = G.contextAt(prep, i);
  const short = G.rootOf(ctx, { grading: Object.assign({}, OLD, { plausible: 0.9, depth: 1 }), policy: SOME });
  const deep = G.rootOf(ctx, { features: true, grading: OLD });
  assert.deepStrictEqual(short.alive.map(k => k.v2), deep.alive.map(k => k.v2));
  assert.ok(short.alive.some(k => k.v2 !== k.p));
});

await test('no peeking with every fix on (and with Two judges): queue scramble and replay cut change nothing', () => {
  const PIECES = ['i', 'j', 'l', 'o', 's', 't', 'z'];
  const scramble = (snap, seen) => {
    const f = q => ({ value: q.value.map((p, k) => (k < seen ? p : PIECES[(PIECES.indexOf(p) + 1 + (k % 6)) % 7])), bag: q.bag });
    return Object.assign({}, snap, { queue: f(snap.queue), _queue: f(snap._queue) });
  };
  for (const opts of [{ grading: ALL_ON, policy: SOME }, { grading: Object.assign({}, SMALL, { twoJudges: true, depth: 1 }), policy: SOME }])
  for (const i of late.filter((_, k) => k % 12 === 4)) {
    const ctx = G.contextAt(prep, i, G.EVAL_CFG, opts), seen = ctx.position.options.nextcount;
    const a = G.gradePlacement(ctx, opts);
    const b = G.gradePlacement(Object.assign({}, ctx, {
      position: Object.assign({}, ctx.position, { snapshot: scramble(ctx.position.snapshot, seen) }),
      opp: ctx.opp && Object.assign({}, ctx.opp, { spawn: scramble(ctx.opp.spawn, seen), now: scramble(ctx.opp.now, seen) })
    }), opts);
    assert.strictEqual(strip(b), strip(a), `scramble, placement ${i}`);
    const rec = tl.placements[i];
    const cut = JSON.parse(JSON.stringify(fixture));
    for (const p of cut.replay.rounds[0]) p.replay.events = p.replay.events.filter(e => !['keydown', 'keyup', 'ige'].includes(e.type) || e.frame <= rec.frame);
    const prep2 = G.prepareRound(cut, 0);
    const j = prep2.tl.placements.findIndex(x => x.player === rec.player && x.n === rec.n);
    assert.strictEqual(strip(G.gradeAt(prep2, j, opts)), strip(G.gradeAt(prep, i, opts)), `cut, placement ${i}`);
  }
});

await test('opener numbers and per-player summary', () => {
  const op = G.openerOf(tl, 0);
  const recs = tl.placements.filter(r => r.player === 0).slice(0, 14);
  assert.strictEqual(op.seconds, recs[13].t / 1000);
  assert.strictEqual(op.attack, recs.reduce((s, r) => s + r.attack, 0));
  const results = [{ player: 0, state: 'graded', loss: 0, accuracy: G.accuracyOf(0), grade: 'Best', labels: [] },
    { player: 0, state: 'graded', loss: 0.12, accuracy: G.accuracyOf(0.12), grade: 'Mistake', labels: [{ kind: 'missedAttack' }] },
    { player: 0, state: 'early' }];
  const s = G.summarize(tl, results)[0];
  assert.strictEqual(s.graded, 2);
  assert.strictEqual(s.grades.Mistake, 1);
  assert.strictEqual(s.labels.missedAttack, 1);
  assert.ok(Math.abs(G.accuracyOf(0) - 100) < 0.001);
  assert.strictEqual(G.gradeOf(0, OLD.cutoffs), 'Best');
  assert.strictEqual(G.gradeOf(0.05, OLD.cutoffs), 'Good');
  assert.strictEqual(G.gradeOf(0.2001, OLD.cutoffs), 'Blunder');
});

console.log(`\n${passed} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
