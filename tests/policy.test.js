// The strong-player move model (evaluator/policy.js) and the strong split (evaluator/split-strong.js).
// Run with: node tests/policy.test.js
const assert = require('assert');
const PO = require('../evaluator/policy.js');
const SS = require('../evaluator/split-strong.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

const rows40 = rows => Array(40 - rows.length).fill('..........').concat(rows);

test('measures: covered cells, dirty rows, height and well', () => {
  const b = rows40(['X.........', '.XXXXXXXX.', 'XXXXXXXXX.']);
  const m = PO.measures(b, -1);
  assert.strictEqual(m.covered, 1);        // the cell under the top-left block
  assert.strictEqual(m.dirty, 1);
  assert.strictEqual(m.height, 3);
  assert.strictEqual(m.well, 1);           // column 9: only the bottom row is full except it, row 2 has two gaps
});

test('featuresOf: a move that covers a hole and one that clears a T-spin double', () => {
  const before = PO.measures(rows40(['XX..XXXXXX', 'XXX.XXXXXX']), -1);
  // An O over column 3's gap (the top row is then full: no clear is counted here, only the cover)
  const after = rows40(['XXXXXXXXXX', 'XXX.XXXXXX']);
  const fx = PO.featuresOf(before, { board: after, meas: PO.measures(after, -1),
    incoming: 2, attack: 0, sent: 0, lines: 0, piece: 'O', spin: null, fromHold: false, cells: [[3, 38], [4, 38], [3, 37], [4, 37]], combo: -1, p: 0.5 });
  const F = Object.fromEntries(PO.ONEPLY.map((f, j) => [f, fx[j]]));
  assert.strictEqual(F.dirtyAdded, 1);
  assert.strictEqual(F.coveredAdded, 1);
  assert.strictEqual(F.safeRows, 20 - 2 - 2);
  assert.strictEqual(F.clear1 + F.clear2 + F.clear3 + F.clear4, 0);
  assert.strictEqual(F.p1, 0);
  const tx = PO.featuresOf(before, { board: rows40([]), meas: PO.measures(rows40([]), 1), incoming: 0, attack: 4, sent: 4, lines: 2, piece: 'T', spin: 'full',
    fromHold: true, cells: [[2, 38], [3, 38], [3, 39], [4, 38]], combo: 0, p: 0.7 });
  const T = Object.fromEntries(PO.ONEPLY.map((f, j) => [f, tx[j]]));
  assert.strictEqual(T.clear2, 1);
  assert.strictEqual(T.tspinFull, 1);
  assert.strictEqual(T.nonTSpin, 0);
  assert.strictEqual(T.allClear, 1);
  assert.strictEqual(T.b2bUp, 1);
  assert.strictEqual(T.hold, 1);
});

test('plausible: the fewest moves, best first, adding up to at least p', () => {
  assert.deepStrictEqual(PO.plausible([0, 0, 0, 0], 0.5), [0, 1]);
  assert.deepStrictEqual(PO.plausible([0, 0, 0, 0], 0.51), [0, 1, 2]);
  assert.deepStrictEqual(PO.plausible([5, 0, 0], 0.9), [0]);
  assert.deepStrictEqual(PO.plausible([0, 3, 1], 1), [1, 2, 0]);
});

test('fit: recovers known weights from simulated choices', () => {
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const truth = [1.5, -2, 0.5], d = 3, data = [];
  for (let c = 0; c < 4000; c++) {
    const n = 6, X = new Float64Array(n * d);
    for (let i = 0; i < n * d; i++) X[i] = rand() * 2 - 1;
    const s = []; for (let i = 0; i < n; i++) s.push(truth.reduce((a, w, j) => a + w * X[i * d + j], 0));
    const p = PO.softmax(s);
    let u = rand(), y = 0; while (y < n - 1 && (u -= p[y]) > 0) y++;
    data.push({ X, n, y, w: 1 });
  }
  const beta = PO.fit(data, d, 1e-5);
  beta.forEach((b, j) => assert.ok(Math.abs(b - truth[j]) < 0.15, `weight ${j}: ${b} vs ${truth[j]}`));
  console.log(`    (fitted ${beta.map(b => b.toFixed(2)).join(', ')} for ${truth.join(', ')})`);
});

test('score: standardised weights', () => {
  assert.strictEqual(PO.score({ mean: [1, 0], sd: [2, 1], w: [4, -1] }, [3, 2]), 4 * 1 - 2);
});

test('strong split: final/top players excluded, test share, no group on both sides', () => {
  const m = (file, players) => ({ file, replayId: file, players, rounds: 3 });
  const matches = [m('a', ['p1', 'p2']), m('b', ['p3', 'p4']), m('c', ['p5', 'p6']), m('d', ['p1', 'p7']), m('e', ['p8', 'p9']), m('f', ['top1', 'x'])];
  const s = SS.makeStrongSplit(matches, new Set(['top1']), 1 / 3);
  const side = Object.fromEntries(s.files.map(f => [f.file, f.side]));
  assert.strictEqual(side.f, 'excluded');
  assert.strictEqual(side.a, side.d);                                   // linked by p1
  assert.strictEqual(s.files.filter(f => f.side === 'test').length <= s.target, true);
  assert.strictEqual(s.target, 2);
  assert.deepStrictEqual(SS.makeStrongSplit(matches, new Set(['top1']), 1 / 3), s);   // same input, same split
  // one big group (more than 2/3 of the matches) is split into single matches
  const chain = [m('a', ['p', 'q']), m('b', ['q', 'r']), m('c', ['r', 's']), m('d', ['s', 't'])];
  const s2 = SS.makeStrongSplit(chain, new Set(), 1 / 3);
  assert.ok(s2.bigGroupSplit);
  assert.strictEqual(new Set(s2.files.map(f => f.group)).size, 4);
});

console.log(`\n${passed} tests passed`);
