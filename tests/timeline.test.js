const assert = require('assert');
const E = require('../js/engine.js');
const B = require('../js/bot.js');
const T = require('../evaluator/timeline.js');
const SL = require('../evaluator/adapters/stacklab.js');
const fs = require('fs');
const path = require('path');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// Build a board from bottom rows, written top-to-bottom: 'X' filled, '.' empty (same as engine.test.js).
function boardFrom(rows) {
  const b = E.emptyBoard();
  rows.forEach((r, i) => {
    const y = E.H - rows.length + i;
    [...r].forEach((ch, x) => { b[y][x] = ch === '.' ? null : 'G'; });
  });
  return b;
}
// A full board as the 22 row strings records use (like Game.boardRows()).
const rowsOf = board => board.slice(E.SPAWN_Y).map(row => row.map(v => v || '.').join(''));
const total = queue => queue.reduce((s, g) => s + g.lines, 0);
const sum = (list, f) => list.reduce((s, x) => s + x[f], 0);

// A short scripted round between two Games wired like app.js (each one's attack goes to the other).
// A has a T-spin double slot, B has a quad well in column 9. garbageDelay stays at the default 500 ms.
function miniMatch() {
  const rules = { gravity: 0, lockDelay: 1e12 };
  const startA = boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']);
  const startB = boardFrom(['XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.', 'XXXXXXXXX.']);
  let a = null, b = null;
  a = new E.Game({ seed: 1, board: startA, rules, onAttack: n => b.receive(n) });
  b = new E.Game({ seed: 2, board: startB, rules, onAttack: n => a.receive(n) });
  const at = ms => { a.tick(ms - a.time); b.tick(ms - b.time); }; // move both clocks to `ms`
  const put = (g, p, r, x, y) => { g.cur = { p, r, x, y, bag: 0, pos: 0 }; };

  at(100); put(a, 'T', 1, 3, 37); a.rotate(1); a.hardDrop(); // A: TSD, sends 4
  b.incoming[0].hole = 0;                                     // keep the garbage hole out of B's well
  at(300); put(b, 'O', 0, 0, 20); b.hardDrop();               // B: garbage is 200 ms old, waits
  at(700); put(b, 'O', 0, 2, 20); b.hardDrop();               // B: 600 ms old, 4 rows enter
  at(800); put(b, 'I', 1, 7, 20); b.hardDrop();               // B: quad in column 9, sends 4
  at(1000); put(a, 'O', 0, 0, 20); a.hardDrop();              // A: garbage is 200 ms old, waits

  const tl = SL.fromStackLab({
    rules: a.rules, round: 3,
    players: [{ name: 'A', events: a.events, startBoard: rowsOf(startA) }, { name: 'B', events: b.events, startBoard: rowsOf(startB) }]
  });
  return { a, b, tl, startA: rowsOf(startA), startB: rowsOf(startB) };
}

const mm = miniMatch();
const [A1, B1, B2, B3, A2] = mm.tl.placements;

test('mini-match: placements are merged in time order, with frames at 60 fps', () => {
  assert.deepStrictEqual(mm.tl.placements.map(r => [r.player, r.n, r.t, r.frame]),
    [[0, 1, 100, 6], [1, 1, 300, 18], [1, 2, 700, 42], [1, 3, 800, 48], [0, 2, 1000, 60]]);
  assert.strictEqual(mm.tl.version, 2);
  assert.strictEqual(mm.tl.source, 'stacklab');
  assert.ok(mm.tl.placements.every(r => r.round === 3));
  assert.deepStrictEqual(mm.tl.players.map(p => p.name), ['A', 'B']);
  assert.strictEqual(mm.tl.winner, null);
});

test('mini-match: piece, clear, attack and B2B fields come from the engine', () => {
  assert.deepStrictEqual([A1.piece, A1.rot, A1.x, A1.y], ['T', '2', 3, 37]);
  assert.deepStrictEqual([A1.spin, A1.allSpin, A1.lines, A1.clearType, A1.allClear], ['full', false, 2, 'tsd', false]);
  assert.deepStrictEqual([A1.attack, A1.sent, A1.cancelled, A1.garbageIn, A1.b2b, A1.combo, A1.surge, A1.surgeReleased], [4, 4, 0, 0, 0, 0, null, null]);
  assert.deepStrictEqual([B1.clearType, B1.attack, B1.b2b, B1.combo], [null, 0, -1, -1]);
  assert.deepStrictEqual([B3.piece, B3.rot, B3.x, B3.y], ['I', 'R', 7, 32]);
  assert.deepStrictEqual([B3.spin, B3.lines, B3.clearType, B3.attack, B3.sent, B3.b2b, B3.combo], [null, 4, 'quad', 4, 4, 0, 0]);
  assert.deepStrictEqual(A1.cells, mm.a.events[0].cells);
  assert.deepStrictEqual(A2.next, mm.a.events[1].next);
  assert.ok(mm.tl.placements.every(r => r.hold === null));
});

test('mini-match: pendingBefore, readyFrame and garbage entering', () => {
  assert.deepStrictEqual(A1.pendingBefore, []);
  assert.deepStrictEqual(B1.pendingBefore, [{ lines: 4, readyFrame: 36 }]); // sent at 100 ms + 500 ms delay = frame 36
  assert.strictEqual(B1.garbageIn, 0);
  assert.deepStrictEqual(B2.pendingBefore, [{ lines: 4, readyFrame: 36 }]);
  assert.strictEqual(B2.garbageIn, 4);
  assert.deepStrictEqual(B2.boardAfter.slice(-4), Array(4).fill('.GGGGGGGGG')); // boardAfter includes the garbage
  assert.strictEqual(T.stackHeight(B2.boardAfter), 10);
  assert.deepStrictEqual(B3.pendingBefore, []);
  assert.deepStrictEqual(A2.pendingBefore, [{ lines: 4, readyFrame: 78 }]); // sent at 800 ms + 500 ms = frame 78
  assert.strictEqual(A2.garbageIn, 0);
});

test('mini-match: boardBefore is the start board, then the previous boardAfter', () => {
  assert.deepStrictEqual(A1.boardBefore, mm.startA);
  assert.deepStrictEqual(A2.boardBefore, A1.boardAfter);
  assert.deepStrictEqual(B1.boardBefore, mm.startB);
  assert.deepStrictEqual(B2.boardBefore, B1.boardAfter);
  assert.deepStrictEqual(B3.boardBefore, B2.boardAfter);
  assert.deepStrictEqual(A2.boardAfter, mm.a.boardRows());
  assert.deepStrictEqual(B3.boardAfter, mm.b.boardRows());
  assert.ok(A2.boardBefore !== A1.boardAfter, 'records do not share board arrays');
});

test('mini-match: opp is the opponent just before each placement', () => {
  assert.deepStrictEqual(A1.opp, { height: 4, pending: 0, b2b: -1, surge: null }); // B's start board
  assert.deepStrictEqual(B1.opp, { height: 1, pending: 0, b2b: 0, surge: null });  // A after the TSD
  assert.deepStrictEqual(B3.opp, { height: 1, pending: 0, b2b: 0, surge: null });
  assert.deepStrictEqual(A2.opp, { height: 6, pending: 0, b2b: 0, surge: null });  // B after the quad
});

test('mini-match: garbage events and stateAt', () => {
  assert.deepStrictEqual(mm.tl.garbage, [
    { t: 100, frame: 6, from: 0, to: 1, lines: 4, readyFrame: 36 },
    { t: 800, frame: 48, from: 1, to: 0, lines: 4, readyFrame: 78 }
  ]);
  assert.deepStrictEqual(T.stateAt(mm.tl, 5), [null, null]);
  assert.deepStrictEqual(T.stateAt(mm.tl, 6), [A1, null]);
  assert.deepStrictEqual(T.stateAt(mm.tl, 47), [A1, B2]);
  assert.deepStrictEqual(T.stateAt(mm.tl, 1e9), [A2, B3]);
});

test('mini-match: the timeline passes the validator', () => {
  assert.deepStrictEqual(T.validateTimeline(mm.tl), []);
});

test('clearTypeOf covers every clear Stack lab can make', () => {
  const cases = [[null, 0, null], [null, 1, 'single'], [null, 2, 'double'], [null, 3, 'triple'], [null, 4, 'quad'],
    ['full', 0, null], ['full', 1, 'tss'], ['full', 2, 'tsd'], ['full', 3, 'tst'],
    ['mini', 0, null], ['mini', 1, 'tsms'], ['mini', 2, 'tsmd']];
  for (const [spin, lines, want] of cases) assert.strictEqual(T.clearTypeOf(spin, lines), want, `${spin} ${lines}`);
});

test('an All Clear keeps its clear type and sets allClear', () => {
  const start = boardFrom(['....XXXXXX']);
  const g = new E.Game({ seed: 1, board: start });
  g.cur = { p: 'I', r: 0, x: 0, y: 20, bag: 0, pos: 0 };
  g.hardDrop();
  const tl = SL.fromStackLab({ rules: g.rules, players: [{ events: g.events, startBoard: rowsOf(start) }, { events: [] }] });
  const r = tl.placements[0];
  assert.deepStrictEqual([r.lines, r.clearType, r.allClear, r.attack], [1, 'single', true, 10]);
  assert.deepStrictEqual(T.validateTimeline(tl), []);
});

test('bot vs bot through fromGames: valid, consistent at ties, garbage conserved', () => {
  const rules = { gravity: 0, lockDelay: 1e12 };
  let a = null, b = null;
  a = new E.Game({ seed: 21, rules, onAttack: n => b.receive(n) });
  b = new E.Game({ seed: 22, rules, onAttack: n => a.receive(n) });
  const move = g => { const m = B.bestMove(g); if (!m) g.dead = true; else B.execute(g, m); };
  const alive = () => !a.dead && !b.dead;
  for (let step = 1; step <= 400 && alive(); step++) {
    a.tick(150); b.tick(150);
    move(a);                                     // both place at the same t, so every step is a tie
    if (alive()) move(b);
    if (step % 5 === 0 && alive()) move(b);      // sometimes b places twice in one ms, like a fast bot
  }
  const tl = SL.fromGames(a, b);
  assert.deepStrictEqual(T.validateTimeline(tl), []);
  assert.strictEqual(tl.placements.length, a.events.length + b.events.length);
  assert.ok(tl.garbage.some(g => g.from === 0) && tl.garbage.some(g => g.from === 1), 'both bots should send garbage');

  // Each player's records chain board to board and end on the game's real board.
  [a, b].forEach((g, i) => {
    const mine = tl.placements.filter(r => r.player === i);
    mine.forEach((r, k) => assert.deepStrictEqual(r.boardBefore, k ? mine[k - 1].boardAfter : tl.players[i].startBoard));
    assert.deepStrictEqual(mine[mine.length - 1].boardAfter, g.boardRows());
  });

  // Walk the merged list: every pendingBefore and opp snapshot must match a running count.
  const pending = [0, 0], latest = [null, null];
  for (const r of tl.placements) {
    const o = 1 - r.player;
    assert.strictEqual(total(r.pendingBefore), pending[r.player], `pendingBefore of player ${r.player} piece ${r.n}`);
    assert.deepStrictEqual(r.opp, {
      height: latest[o] ? T.stackHeight(latest[o].boardAfter) : 0,
      pending: pending[o], b2b: latest[o] ? latest[o].b2b : -1, surge: null
    }, `opp of player ${r.player} piece ${r.n}`);
    pending[r.player] -= r.cancelled + r.garbageIn;
    assert.ok(pending[r.player] >= 0);
    pending[o] += r.sent;
    latest[r.player] = r;
  }

  // Garbage is conserved: everything sent was cancelled, entered, or is still waiting.
  [[a, b], [b, a]].forEach(([from, to], i) => {
    const sent = sum(tl.placements.filter(r => r.player === i), 'sent');
    const got = tl.placements.filter(r => r.player === 1 - i);
    assert.strictEqual(sent, sum(got, 'cancelled') + sum(got, 'garbageIn') + to.incomingTotal());
    assert.strictEqual(sent, sum(tl.garbage.filter(g => g.from === i), 'lines'));
  });
});

test('fromGames takes the winner from which game is dead', () => {
  const a = new E.Game({ seed: 1 }), b = new E.Game({ seed: 1 });
  assert.strictEqual(SL.fromGames(a, b).winner, null);
  b.dead = true;
  assert.strictEqual(SL.fromGames(a, b).winner, 0);
  a.dead = true;
  assert.strictEqual(SL.fromGames(a, b).winner, null); // both dead: a draw
});

test('fromGames fills end from the game clock; every Stack lab death is a topout', () => {
  const a = new E.Game({ seed: 1 }), b = new E.Game({ seed: 2 });
  a.tick(1000); b.tick(1000);
  b.dead = true;
  const tl = SL.fromGames(a, b);
  assert.deepStrictEqual(tl.players.map(p => p.end), [
    { frame: 60, t: 1000, reason: 'winner' },
    { frame: 60, t: 1000, reason: 'topout' } // engine.js doesn't say why, so garbage push-outs are 'topout' too
  ]);
  assert.deepStrictEqual(T.validateTimeline(tl), []);
  assert.deepStrictEqual(mm.tl.players.map(p => p.end), [null, null]); // fromStackLab without a clock
  assert.deepStrictEqual(T.endOf(mm.tl, 0), { frame: 60, t: 1000, reason: null, fromLastPiece: true });
  assert.deepStrictEqual(T.endOf(tl, 1), { frame: 60, t: 1000, reason: 'topout', fromLastPiece: false });
});

test('a version 1 timeline (the self top-out fixture) still loads, with end read as null', () => {
  const v1 = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stacklab-self-topout.json'), 'utf8'));
  assert.strictEqual(v1.version, 1);
  assert.ok(v1.players.every(p => !('end' in p)) && v1.placements.every(r => !('surgeReleased' in r)));
  assert.deepStrictEqual(T.validateTimeline(v1), []);
  // Time falls back to each player's last placement; only the winner's reason is known.
  assert.deepStrictEqual(T.endOf(v1, 0), { frame: 2301, t: 38362, reason: null, fromLastPiece: true });
  assert.deepStrictEqual(T.endOf(v1, 1), { frame: 2300, t: 38334, reason: 'winner', fromLastPiece: true });
  // A version 2 timeline must have end and surgeReleased.
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.version = 2;
  const problems = T.validateTimeline(v2);
  assert.ok(problems.includes('player 0: missing end'), problems.join('\n'));
  assert.ok(problems.some(p => p.endsWith('missing surgeReleased')), problems.join('\n'));
});

test('the adapter refuses event logs from before pendingBefore existed', () => {
  const g = new E.Game({ seed: 1 });
  g.hardDrop();
  delete g.events[0].pendingBefore;
  assert.throws(() => SL.fromGames(g, new E.Game({ seed: 1 })), /older Stack lab version/);
});

test('the validator reports broken records and timelines', () => {
  const copy = x => JSON.parse(JSON.stringify(x));
  const noOpp = copy(A1); delete noOpp.opp;
  assert.deepStrictEqual(T.validateRecord(noOpp), ['missing opp']);
  const narrow = copy(A1); narrow.boardAfter[0] = '.........';
  assert.ok(T.validateRecord(narrow).some(p => p.startsWith('boardAfter')));
  const ac = copy(A1); ac.clearType = 'allClear';
  assert.ok(T.validateRecord(ac).some(p => p.startsWith('clearType')));
  const badSurge = copy(A1); badSurge.surgeReleased = -1;
  assert.ok(T.validateRecord(badSurge).some(p => p.startsWith('surgeReleased')));
  const badEnd = copy(mm.tl); badEnd.players[0].end = { frame: 10, t: 100, reason: 'garbagesmash' };
  assert.ok(T.validateTimeline(badEnd).some(p => p.startsWith('player 0: end')));
  const swapped = copy(mm.tl);
  [swapped.placements[1], swapped.placements[2]] = [swapped.placements[2], swapped.placements[1]];
  const problems = T.validateTimeline(swapped);
  assert.ok(problems.some(p => p.includes('out of time order')), problems.join('\n'));
  assert.ok(problems.some(p => p.includes('piece 2 should be 1')), problems.join('\n'));
});

console.log(`\n${passed} tests passed`);
