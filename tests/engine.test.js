const assert = require('assert');
const E = require('../js/engine.js');
const B = require('../js/bot.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// Build a board from bottom rows, written top-to-bottom: 'X' filled, '.' empty.
function boardFrom(rows) {
  const b = E.emptyBoard();
  rows.forEach((r, i) => {
    const y = E.H - rows.length + i;
    [...r].forEach((ch, x) => { b[y][x] = ch === '.' ? null : 'G'; });
  });
  return b;
}
const set = cells => new Set(cells.map(c => c.join(',')));

test('T rotation states match SRS', () => {
  assert.deepStrictEqual(set(E.ROT.T[1]), set([[1, 0], [1, 1], [2, 1], [1, 2]]));
  assert.deepStrictEqual(set(E.ROT.T[2]), set([[0, 1], [1, 1], [2, 1], [1, 2]]));
  assert.deepStrictEqual(set(E.ROT.I[1]), set([[2, 0], [2, 1], [2, 2], [2, 3]]));
  assert.deepStrictEqual(set(E.ROT.O[1]), set(E.ROT.O[0]));
});

test('7-bag: every 7 pieces contain each piece once', () => {
  const g = new E.Game({ seed: 42 });
  const seq = [g.cur.p, ...g.queue.map(q => q.p)];
  for (let i = 0; i + 7 <= 14; i += 7) assert.deepStrictEqual([...seq.slice(i, i + 7)].sort(), [...E.PIECES].sort());
});

test('same seed gives the same pieces', () => {
  const a = new E.Game({ seed: 7 }), b = new E.Game({ seed: 7 });
  assert.deepStrictEqual(a.queue.map(q => q.p), b.queue.map(q => q.p));
});

test('pieces spawn in columns 4-6 (I and O centered)', () => {
  const g = new E.Game({ seed: 1 });
  const xs = g.cells().map(c => c[0]);
  assert.ok(Math.min(...xs) >= 3 && Math.max(...xs) <= 6);
});

test('I-piece wall kick uses test 3 (+2, 0) from R to 2 at the left wall', () => {
  const g = new E.Game({ seed: 1 });
  g.cur = { p: 'I', r: 1, x: -2, y: 20, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 3);
  assert.strictEqual(g.cur.x, 0);
  assert.strictEqual(g.cur.r, 2);
});

test('JLSTZ kick 0->R uses (-1, 0) when blocked on the right', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['..........']) });
  // T flat against the right wall at x=7; rotating to R needs no kick...
  g.cur = { p: 'T', r: 0, x: 7, y: 30, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 1);
  // ...but block the cell R would use and it shifts left
  g.cur = { p: 'T', r: 0, x: 7, y: 30, bag: 0, pos: 0 };
  g.board[31][9] = 'G';
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 2);
  assert.strictEqual(g.cur.x, 6);
});

test('T-spin double is detected and sends 4', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.cur = { p: 'T', r: 1, x: 3, y: 37, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  const ev = g.hardDrop();
  assert.strictEqual(ev.spin, 'full');
  assert.strictEqual(ev.lines, 2);
  assert.strictEqual(ev.kind, 'T-spin double');
  assert.strictEqual(ev.attack, 4);
});

test('dropping the T into the same slot without rotating is not a spin', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['X.........', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.cur = { p: 'T', r: 2, x: 3, y: 20, bag: 0, pos: 0 };
  const ev = g.hardDrop();
  assert.strictEqual(ev.spin, null);
  assert.strictEqual(ev.lines, 2);
  assert.strictEqual(ev.attack, 1);
});

test('back-to-back adds +1 on the second difficult clear', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.b2b = 0; // pretend a quad or T-spin just happened
  g.cur = { p: 'T', r: 1, x: 3, y: 37, bag: 0, pos: 0 };
  g.rotate(1);
  const ev = g.hardDrop();
  assert.strictEqual(ev.b2b, 1);
  assert.strictEqual(ev.attack, 5);
});

test('a single that empties the board is a perfect clear (+10)', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['....XXXXXX']) });
  g.cur = { p: 'I', r: 0, x: 0, y: 20, bag: 0, pos: 0 };
  const ev = g.hardDrop();
  assert.strictEqual(ev.lines, 1);
  assert.strictEqual(ev.pc, true);
  assert.strictEqual(ev.attack, 10);
});

test('attack cancels incoming garbage first', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.receive(3);
  g.cur = { p: 'T', r: 1, x: 3, y: 37, bag: 0, pos: 0 };
  g.rotate(1);
  const ev = g.hardDrop();
  assert.strictEqual(ev.cancelled, 3);
  assert.strictEqual(ev.sent, 1);
  assert.strictEqual(g.incomingTotal(), 0);
});

test('events record the incoming queue before the attack cancels it', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.time = 40; g.receive(1);
  g.time = 90; g.receive(2);
  g.cur = { p: 'T', r: 1, x: 3, y: 37, bag: 0, pos: 0 };
  g.rotate(1);
  const ev = g.hardDrop();
  assert.deepStrictEqual(ev.pendingBefore, [{ lines: 1, t: 40 }, { lines: 2, t: 90 }]);
  assert.strictEqual(ev.cancelled, 3);
  assert.deepStrictEqual(g.hardDrop().pendingBefore, []); // the TSD cancelled everything
});

test('waiting garbage enters on a placement that clears nothing', () => {
  const g = new E.Game({ seed: 1 });
  g.receive(2);
  g.incoming[0].t = -10000; // long past the delay
  const ev = g.hardDrop();
  assert.strictEqual(ev.garbageIn, 2);
  const bottom = g.board.slice(-2);
  bottom.forEach(row => assert.strictEqual(row.filter(v => !v).length, 1));
  assert.strictEqual(bottom[0].indexOf(null), bottom[1].indexOf(null)); // clean garbage: same hole
});

test('garbage that is too fresh waits', () => {
  const g = new E.Game({ seed: 1 });
  g.receive(2);
  const ev = g.hardDrop();
  assert.strictEqual(ev.garbageIn, 0);
  assert.strictEqual(g.incomingTotal(), 2);
});

test('hold swaps once per piece', () => {
  const g = new E.Game({ seed: 3 });
  const first = g.cur.p, second = g.queue[0].p;
  assert.ok(g.doHold());
  assert.strictEqual(g.hold.p, first);
  assert.strictEqual(g.cur.p, second);
  assert.ok(!g.doHold());
  g.hardDrop();
  assert.ok(g.doHold());
  assert.strictEqual(g.cur.p, first);
});

test('gravity drops one row per second at 1 G', () => {
  const g = new E.Game({ seed: 5 });
  const y0 = g.cur.y;
  g.tick(1000);
  assert.strictEqual(g.cur.y, y0 + 1);
});

test('lock delay locks a resting piece after 500 ms', () => {
  const g = new E.Game({ seed: 5, rules: { gravity: 0 } });
  g.softDropToFloor();
  const n = g.stats.pieces;
  g.tick(499); assert.strictEqual(g.stats.pieces, n);
  g.tick(2); assert.strictEqual(g.stats.pieces, n + 1);
});

test('bag tracker lists the rest of the bag being dealt', () => {
  const g = new E.Game({ seed: 9 });
  const snap = g.snapshot();
  assert.strictEqual(snap.bag.position, 1);
  assert.strictEqual(snap.bag.remaining.length, 6);
  assert.ok(!snap.bag.remaining.includes(g.cur.p));
});

test('kickTests lists every test: wall-blocked, used, then not tried', () => {
  const tests = E.kickTests(E.emptyBoard(), 'I', 1, 1, -2, 36);
  assert.deepStrictEqual(tests.map(t => t.test), [1, 2, 3, 4, 5]);
  assert.ok(!tests[0].fits && tests[0].blocked.every(([x]) => x < 0), 'test 1 is blocked by the left wall only');
  assert.ok(!tests[1].fits);
  assert.ok(tests[2].used && tests[2].x === 0 && tests[2].blocked.length === 0);
  assert.ok(tests.slice(3).every(t => !t.tried && !t.used));
  assert.strictEqual(tests.filter(t => t.used).length, 1);
});

test('rotate() always lands where kickTests says (random positions)', () => {
  const rand = E.rng(99);
  const board = E.emptyBoard();
  for (let y = 30; y < E.H; y++) for (let x = 0; x < E.W; x++) if (rand() < 0.45) board[y][x] = 'G';
  let kicked = 0; // rotations that needed test 2 or later
  for (let i = 0; i < 3000; i++) {
    const p = E.PIECES[Math.floor(rand() * 7)], r = Math.floor(rand() * 4), x = Math.floor(rand() * 12) - 2, y = 26 + Math.floor(rand() * 13);
    const dir = [1, -1, 2][Math.floor(rand() * 3)];
    if (E.collides(board, p, r, x, y)) continue;
    const g = new E.Game({ seed: 1, board });
    g.cur = { p, r, x, y, bag: 0, pos: 0 };
    const k = E.kickTests(board, p, r, dir, x, y).find(t => t.used);
    assert.strictEqual(g.rotate(dir), !!k);
    if (k) { assert.deepStrictEqual([g.cur.r, g.cur.x, g.cur.y, g.lastKick.test], [k.to, k.x, k.y, k.test]); if (k.test > 1) kicked++; }
  }
  assert.ok(kicked > 50, 'the random boards should exercise real kicks');
});

// The SRS lab presets (lab.js) rely on these.
test('lab preset: T-spin triple uses kick test 5', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['X.........', 'XX........', 'X.........', 'X.XXXXXXXX', 'X..XXXXXXX', 'X.XXXXXXXX']) });
  g.cur = { p: 'T', r: 0, x: 1, y: 35, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 5);
  assert.strictEqual(g.lock().kind, 'T-spin triple');
});

test('lab preset: test 5 upgrades a mini (one front corner) to a full T-spin double', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['X.........', 'XX........', 'X.........', 'X.XXXXXXXX', 'X..XXXXXXX', 'X..XXXXXXX']) });
  g.cur = { p: 'T', r: 0, x: 1, y: 35, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 5);
  const t = E.tCorners(g.board, g.cur.r, g.cur.x, g.cur.y);
  assert.strictEqual(t.count, 3);
  assert.strictEqual(t.front, 1);
  assert.strictEqual(g.lock().kind, 'T-spin double');
});

test('lab preset: T-spin double needs no kick', () => {
  const g = new E.Game({ seed: 1, board: boardFrom(['...X......', 'XXX...XXXX', 'XXXX.XXXXX']) });
  g.cur = { p: 'T', r: 1, x: 3, y: 37, bag: 0, pos: 0 };
  assert.ok(g.rotate(1));
  assert.strictEqual(g.lastKick.test, 1);
  assert.strictEqual(g.lock().kind, 'T-spin double');
});

test('map strings round-trip and reject bad input', () => {
  const b = boardFrom(['..........', 'XXXX.XXXXX']);
  b[E.H - 2][2] = 'T'; // piece letters are kept, not turned into garbage
  const map = E.boardToMap(b);
  assert.strictEqual(map, 'GGGG.GGGGG/..T.......');
  assert.deepStrictEqual(E.mapToBoard(map), b);
  assert.deepStrictEqual(E.mapToBoard(''), E.emptyBoard());
  assert.strictEqual(E.mapToBoard('GGGG.GGGG'), null);   // 9 wide
  assert.strictEqual(E.mapToBoard('GGGG.GGGGx'), null);  // unknown cell
});

test('bot survives 300 pieces with no garbage', () => {
  const g = new E.Game({ seed: 11, rules: { gravity: 0, lockDelay: 1e12 } });
  for (let i = 0; i < 300 && !g.dead; i++) B.execute(g, B.bestMove(g));
  assert.ok(!g.dead, 'bot died');
  assert.ok(g.stats.lines > 100);
});

test('bot survives steady garbage for 150 pieces', () => {
  const g = new E.Game({ seed: 12, rules: { gravity: 0, lockDelay: 1e12, garbageDelay: 0 } });
  for (let i = 0; i < 150 && !g.dead; i++) {
    if (i % 5 === 0) g.receive(1);
    B.execute(g, B.bestMove(g));
  }
  assert.ok(!g.dead, 'bot died under light garbage');
});

console.log(`\n${passed} tests passed`);
