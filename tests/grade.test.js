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
// Small widths keep the fixture tests fast; the hand-built tests use the real settings.
const SMALL = Object.assign({}, CONFIG.grading, { width: 2, recheckWidth: 3, screen: 3 });
const late = prep.items.map((it, i) => i).filter(i => tl.placements[i].t >= CONFIG.grading.earlySeconds * 1000);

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
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])));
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
  const one = G.gradePlacement(withPlayed(ctx, played), { grading: Object.assign({}, CONFIG.grading, { depth: 1 }) });
  const five = G.gradePlacement(withPlayed(ctx, played));
  assert.ok(sameCells(one.best.move, vertical), 'one piece: ' + JSON.stringify(one.best.move.cells));
  assert.ok(sameCells(five.best.move, flat), 'look-ahead: ' + JSON.stringify(five.best.move.cells));
  assert.ok(five.loss > 0);
  console.log(`    (the triple: one piece ${one.grade}, look-ahead ${five.grade} with loss ${five.loss.toFixed(3)})`);
});

await test('likely misdrop: an O one column over, covering a 4-row well with the I coming', () => {
  const ctx = handBuilt({ rows: ['XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.'], piece: 'O', next: ['I', 'L', 'J', 'S', 'Z'] });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[8, 4], [9, 4], [8, 5], [9, 5]])));
  assert.ok(['Mistake', 'Blunder'].includes(r.grade), `${r.grade} ${r.loss}`);
  const md = r.labels.find(l => l.kind === 'likelyMisdrop');
  assert.ok(md, JSON.stringify(r.labels));
  assert.strictEqual(Math.min(...md.near.cells.map(c => c[0])), 7);
  console.log(`    (${r.grade}, loss ${r.loss.toFixed(3)})`);
});

await test('missed kill: a TSD would top out the opponent whatever they do; not taking it is labelled and the TSD is worth 1', () => {
  const opp = { rows: cheese(17, '.XXX.XXXX.'), piece: 'O', next: ['O', 'O', 'O', 'O', 'O'] };
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], opp });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])));
  assert.strictEqual(r.state, 'graded');
  assert.ok(r.labels.some(l => l.kind === 'missedKill'), JSON.stringify(r.labels));
  assert.strictEqual(r.best.value, 1);
  assert.ok(r.best.kills && sameCells(r.best.move, [[3, 1], [4, 1], [5, 1], [4, 0]]));
  console.log(`    (${r.grade}, loss ${r.loss.toFixed(3)})`);
});

await test('no missed kill when the opponent tops out anyway', () => {
  const opp = { rows: cheese(19, 'XXXX.XXXXX'), piece: 'O', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] };
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], opp });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])));
  assert.strictEqual(r.state, 'graded');
  assert.ok(!r.labels.some(l => l.kind === 'missedKill'), JSON.stringify(r.labels));
  assert.strictEqual(r.best.kills, false);
  const sc = { opp: ctx.opp, position: ctx.position, killCache: new Map() };
  assert.ok(G.killTest(sc, 5) && G.killTest(sc, 0));   // the TSD would "kill", but so does doing nothing
});

const lostRows = cheese(17, '.XXX.XXXX.');
await test('lost: every move tops out (8 garbage ready, nothing can be cleared) -> state "lost", no grade', () => {
  const ctx = handBuilt({ rows: lostRows, piece: 'O', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] });
  const r = G.gradePlacement(withPlayed(ctx, { piece: 'O', cells: movesOf(ctx)[0].cells, spin: null }));
  assert.strictEqual(r.state, 'lost');
  assert.strictEqual(r.grade, undefined);
});

await test('forced: only one move clears a line (and so takes no garbage), and it was played -> "forced"', () => {
  const rows = cheese(17, 'XXXX.XXXXX');
  const ctx = handBuilt({ rows, piece: 'I', next: ['O', 'O', 'O', 'O', 'O'], garbage: [{ amount: 8, ready: true }] });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[4, 16], [4, 17], [4, 18], [4, 19]])));
  assert.strictEqual(r.state, 'forced');
  const other = G.gradePlacement(withPlayed(ctx, { piece: 'I', cells: movesOf(ctx).find(m => !sameCells(m, [[4, 16], [4, 17], [4, 18], [4, 19]])).cells, spin: null }));
  assert.strictEqual(other.state, 'graded');   // not finding the only survivor is graded normally
  assert.strictEqual(other.played.value, 0);
});

await test('early: a placement before 20 s is not searched', () => {
  const ctx = handBuilt({ rows: ['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: 'T', next: ['O', 'I', 'L', 'J', 'S'], t: 19999 });
  const r = G.gradePlacement(withPlayed(ctx, pick(ctx, [[6, 2], [7, 2], [8, 2], [7, 3]])));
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
  const one = Object.assign({}, CONFIG.grading, { depth: 1, earlySeconds: 0, screen: 3 });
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
  assert.strictEqual(G.gradeOf(0, CONFIG.grading.cutoffs), 'Best');
  assert.strictEqual(G.gradeOf(0.05, CONFIG.grading.cutoffs), 'Good');
  assert.strictEqual(G.gradeOf(0.2001, CONFIG.grading.cutoffs), 'Blunder');
});

console.log(`\n${passed} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
