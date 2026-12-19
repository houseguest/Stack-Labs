const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Engine, performKick } = require('@haelp/teto/engine');
const M = require('../evaluator/moves.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// One anonymized Tetra League round (see tests/ttrm.test.js).
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8'));
const { res, items } = M.replayPositions(fixture, 0);
const allMoves = items.map(it => M.findMoves(it.position));
const listOf = moves => moves.current.concat(moves.hold || []);
const yDown = cells => cells.map(([x, y]) => [x, 39 - y]);   // hand-written cells use y = rows from the bottom
const spinOf = s => (s === 'normal' ? 'full' : s === 'mini' ? 'mini' : null);

// ---- the hard checks, on every placement of the fixture ----

test('the played move is in the list and applying it gives exactly the recorded result', () => {
  const bad = [];
  items.forEach(({ record: rec, position }, i) => {
    const played = M.findPlayed(allMoves[i], rec);
    if (!played) { bad.push(`player ${rec.player} piece ${rec.n}: not found`); return; }
    const got = M.applyMove(position, allMoves[i][played.list][played.index]);
    for (const k of M.RESULT_FIELDS) {
      if (JSON.stringify(got[k]) !== JSON.stringify(rec[k])) bad.push(`player ${rec.player} piece ${rec.n}: ${k}`);
    }
  });
  assert.deepStrictEqual(bad, []);
  console.log(`    (${items.length} placements, ${items.filter(it => !it.position.hard).length} locked by lock delay)`);
});

test('topout is true exactly on the loser\'s last placement (pushed out by garbage here)', () => {
  const tl = res.timeline;
  const last = [-1, -1];
  items.forEach((it, i) => { last[it.record.player] = i; });
  const loser = 1 - tl.winner;
  assert.strictEqual(tl.players[loser].end.reason, 'garbage');
  items.forEach(({ record: rec, position }, i) => {
    const played = M.findPlayed(allMoves[i], rec);
    const got = M.applyMove(position, allMoves[i][played.list][played.index]);
    assert.strictEqual(got.topout, i === last[loser], `player ${rec.player} piece ${rec.n}`);
  });
});

// ---- every listed move is possible: its inputs, played through the engine's real key path ----

// A separate engine per settings, driven only through tick() with key events, as a replay drives it.
const realEngines = new WeakMap();
function realEngine(position) {
  let eng = realEngines.get(position.initializer);
  if (!eng) {
    eng = new Engine(position.initializer);
    eng.__lock = null;
    eng.events.on('falling.lock.pre', () => { eng.__lock = { cells: eng.falling.absoluteBlocks.map(c => c.slice()) }; });
    eng.events.on('falling.lock', r => { eng.__lock.spin = spinOf(r.spin); });
    realEngines.set(position.initializer, eng);
  }
  eng.fromSnapshot(position.snapshot);
  const inp = eng.input;
  for (const s of [inp.lShift, inp.rShift]) { s.held = false; s.das = 0; s.arr = 0; }
  for (const k of Object.keys(inp.keys)) inp.keys[k] = false;
  eng.__lock = null;
  return eng;
}
const KEY = { left: 'moveLeft', right: 'moveRight', cw: 'rotateCW', ccw: 'rotateCCW', 180: 'rotate180', hold: 'hold' };
function press(eng, key, gravity = 0) {
  eng.dynamic.gravity.set(gravity);
  const ev = type => ({ type, frame: eng.frame, data: { key, subframe: 0 } });
  eng.tick(key ? [ev('keydown'), ev('keyup')] : []);
}
// Waits for gravity (the engine's own step) to take the piece down one row. Returns false if it locked instead.
function gravityRow(eng, gravity) {
  const row = eng.falling.y, pieces = eng.stats.pieces;
  for (let t = 0; t < 100000; t++) {
    press(eng, null, gravity);
    if (eng.stats.pieces !== pieces) return false;
    if (eng.falling.y !== row) return true;
  }
  throw new Error('gravity never moved the piece');
}
const stateOf = eng => {
  const f = eng.falling;
  return { x: f.location[0], row: f.y, rotation: f.rotation, lockResets: f.lockResets, rotResets: f.rotResets,
    highestY: f.highestY, totalRotations: f.totalRotations, spin: spinOf(eng.lastSpin), piece: f.symbol };
};

test('every listed move, replayed key by key from spawn through the real engine, ends in the same cells with the same spin', () => {
  let moves = 0, steps = 0;
  const bad = [];
  items.forEach(({ record: rec, position }, i) => {
    for (const move of listOf(allMoves[i])) {
      moves++;
      const real = realEngine(position);
      const glue = M.engineFor(position);
      glue.fromSnapshot(position.snapshot);
      for (let t = 0; t < 8; t++) press(real, null);   // let a carried-over safe-lock run out (gravity off: nothing moves)
      if (move.fromHold) { press(real, 'hold'); glue.hold(); }
      const pieces = real.stats.pieces;
      const where = `player ${rec.player} piece ${rec.n} move [${move.inputs.join(' ')}]`;
      let ok = true;
      for (const input of move.inputs) {
        steps++;
        if (input === 'fall') { if (!gravityRow(real, 1)) { bad.push(`${where}: locked instead of falling`); ok = false; break; } }
        else press(real, KEY[input]);
        assert.ok(M.ACTIONS[input](glue), `${where}: search step ${input} failed on replay`);
        if (real.stats.pieces !== pieces) { bad.push(`${where}: locked early at ${input}`); ok = false; break; }
        // Compare the search's state with the real engine's after every step (the fall and the move counter are
        // the two pieces of bookkeeping in moves.js; everything else is the same engine call).
        const a = stateOf(real), b = stateOf(glue);
        if (JSON.stringify(a) !== JSON.stringify(b)) { bad.push(`${where}: after ${input} real ${JSON.stringify(a)} search ${JSON.stringify(b)}`); ok = false; break; }
      }
      if (!ok) continue;
      press(real, 'hardDrop');
      const lock = real.__lock;
      if (!lock) { bad.push(`${where}: hard drop didn't lock`); continue; }
      if (M.cellKey(yDown(lock.cells)) !== M.cellKey(move.cells) || lock.spin !== move.spin) {
        bad.push(`${where}: locked ${JSON.stringify(yDown(lock.cells))} spin ${lock.spin}, listed ${JSON.stringify(move.cells)} spin ${move.spin}`);
      }
    }
  });
  assert.deepStrictEqual(bad.slice(0, 10), []);
  console.log(`    (${moves} moves, ${steps} inputs)`);
});

test('the search\'s one-row fall matches the engine\'s real gravity at the replay\'s own gravity, row by row', () => {
  let falls = 0, starts = 0;
  for (const { position } of items) {
    const gravity = position.snapshot.dynamic.gravity.value;
    for (const fromHold of [false, true]) {
      for (const first of [null, 'left', 'right', 'cw', 'ccw', '180']) {
        const real = realEngine(position);
        const glue = M.engineFor(position);
        glue.fromSnapshot(position.snapshot);
        for (let t = 0; t < 8; t++) press(real, null);
        if (fromHold) { press(real, 'hold'); if (!glue.hold()) continue; }
        if (first) { press(real, KEY[first]); M.ACTIONS[first](glue); }
        assert.deepStrictEqual(stateOf(real), stateOf(glue));
        starts++;
        for (;;) {
          const g = M.fallOne(glue);
          const r = gravityRow(real, gravity);
          assert.strictEqual(r, g, 'both fall, or both stop on the same row');
          if (!g) break;
          falls++;
          assert.deepStrictEqual(stateOf(real), stateOf(glue));
        }
      }
    }
  }
  console.log(`    (${starts} starts, ${falls} one-row falls, gravity ${items[0].position.snapshot.dynamic.gravity.value})`);
});

// ---- nothing uses what the player couldn't see ----

const sameOutput = (pa, pb) => {
  const a = M.findMoves(pa), b = M.findMoves(pb);
  assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  for (const m of listOf(a)) assert.deepStrictEqual(M.applyMove(pb, m), M.applyMove(pa, m));
};

test('no peeking: changing every queued piece after the visible ones changes no move and no result', () => {
  const PIECES = ['i', 'j', 'l', 'o', 's', 't', 'z'];
  items.forEach(({ position }, i) => {
    const s = position.snapshot, seen = position.options.nextcount;
    const other = items[(i + 37) % items.length].position.snapshot;
    const scramble = (q, bagFrom) => ({
      value: q.value.map((p, k) => (k < seen ? p : PIECES[(PIECES.indexOf(p) + 1 + (k % 6)) % 7])),
      bag: bagFrom.bag
    });
    const swapped = Object.assign({}, position, {
      snapshot: Object.assign({}, s, { queue: scramble(s.queue, other.queue), _queue: scramble(s._queue, other._queue) })
    });
    assert.notDeepStrictEqual(swapped.snapshot.queue.value, s.queue.value);
    sameOutput(position, swapped);
  });
});

test('no peeking: rebuilding from a replay cut right after each lock gives the same moves and results', () => {
  items.forEach(({ record: rec, position }) => {
    const cut = JSON.parse(JSON.stringify(fixture));
    for (const p of cut.replay.rounds[0]) {
      p.replay.events = p.replay.events.filter(e => !['keydown', 'keyup', 'ige'].includes(e.type) || e.frame <= position.frame);
    }
    const again = M.replayPositions(cut, 0).items.find(it => it.record.player === rec.player && it.record.n === rec.n);
    sameOutput(position, again.position);
  });
});

// ---- hand-built boards (on the fixture's first position: no garbage, no B2B) ----

const base = items[0].position;
// rows: the bottom rows of the board, top first ('X' = filled).
function boardPosition(rows, piece, extra = {}) {
  const eng = new Engine(base.initializer);
  eng.fromSnapshot(base.snapshot);
  const st = eng.board.state;
  for (const row of st) row.fill(null);
  rows.slice().reverse().forEach((r, y) => { for (let x = 0; x < 10; x++) if (r[x] === 'X') st[y][x] = { mino: 'gb', connections: 0 }; });
  eng.initiatePiece(piece.toLowerCase());
  return Object.assign({}, base, { snapshot: eng.snapshot(), piece, hold: null, holdAllowed: false }, extra);
}
const at = (moves, cells) => moves.filter(m => M.cellKey(m.cells) === M.cellKey(yDown(cells)));

test('TSD slot: found as a full T-spin, and applying it clears 2 lines as a TSD', () => {
  const pos = boardPosition(['XXXX......', 'XXX...XXXX', 'XXXX.XXXXX'], 'T');
  const hits = at(M.findMoves(pos).current, [[3, 1], [4, 1], [5, 1], [4, 0]]);
  assert.deepStrictEqual(hits.map(m => m.spin), ['full']);   // the overhang means it can't be dropped in
  const r = M.applyMove(pos, hits[0]);
  assert.strictEqual(r.lines, 2);
  assert.strictEqual(r.clearType, 'tsd');
});

test('TST slot: reached with the TST kick, full spin, clears 3 lines', () => {
  const pos = boardPosition(['XX........', 'X.........', 'X.XXXXXXXX', 'X..XXXXXXX', 'X.XXXXXXXX'], 'T');
  const hits = at(M.findMoves(pos).current, [[1, 0], [1, 1], [1, 2], [2, 1]]);
  assert.deepStrictEqual(hits.map(m => m.spin), ['full']);
  const move = hits[0];
  assert.strictEqual(move.inputs[move.inputs.length - 1], 'cw');
  // Replay all but the last input, then ask the engine's kick code which kick the last rotation used.
  const eng = M.engineFor(pos);
  eng.fromSnapshot(pos.snapshot);
  for (const input of move.inputs.slice(0, -1)) M.ACTIONS[input](eng);
  const f = eng.falling;
  const kick = performKick(eng.kickTableName, f.symbol, f.location, [f.aox, f.aoy], false, f.states[(f.rotation + 1) % 4], f.rotation, (f.rotation + 1) % 4, eng.board.state);
  assert.deepStrictEqual(kick.kick, [-1, -2]);   // the TST/fin kick the engine upgrades to a full spin
  const r = M.applyMove(pos, move);
  assert.strictEqual(r.lines, 3);
  assert.strictEqual(r.clearType, 'tst');
});

test('S tuck under an overhang is found (fall, then slide)', () => {
  const pos = boardPosition(['XXXXX.....', '..........', '..........'], 'S');
  const hits = at(M.findMoves(pos).current, [[0, 0], [1, 0], [1, 1], [2, 1]]);
  assert.strictEqual(hits.length, 1);
  const ins = hits[0].inputs;
  assert.ok(ins.lastIndexOf('left') > ins.indexOf('fall'), ins.join(' '));
});

test('the 15 lock-reset limit: a spot one grounded move past the limit is not listed', () => {
  // O drops into a 2-high corridor at the left wall, then slides right along the floor (each slide = 1 reset).
  const rows = ['..XXXXXXXX', '..........', '..........'];
  const o = x => [[x, 0], [x + 1, 0], [x, 1], [x + 1, 1]];
  const list = limit => M.findMoves(boardPosition(rows, 'O', { lockResets: limit })).current;
  assert.strictEqual(at(list(7), o(7)).length, 1);   // 7 slides
  assert.strictEqual(at(list(7), o(8)).length, 0);   // would need an 8th
  assert.strictEqual(at(list(8), o(8)).length, 1);
  assert.strictEqual(base.lockResets, 15);           // the replay's own limit is what findMoves uses by default
});

test('same cells by a plain drop and by a spin are separate moves with different results', () => {
  let cases = 0;
  items.forEach(({ position }, i) => {
    for (const list of [allMoves[i].current, allMoves[i].hold || []]) {
      const byCells = new Map();
      for (const m of list) byCells.set(M.cellKey(m.cells), (byCells.get(M.cellKey(m.cells)) || []).concat([m]));
      for (const group of byCells.values()) {
        const plain = group.find(m => m.spin === null), spun = group.find(m => m.spin !== null);
        if (!plain || !spun) continue;
        cases++;
        assert.strictEqual(M.applyMove(position, plain).spin, null);
        assert.strictEqual(M.applyMove(position, spun).spin, spun.spin);
        assert.notStrictEqual(spun.inputs[spun.inputs.length - 1], 'fall');
      }
    }
  });
  assert.ok(cases > 0);
  console.log(`    (${cases} cases)`);
});

test('spins by pieces other than T are always minis (all-mini+)', () => {
  const spins = allMoves.flatMap(listOf).filter(m => m.piece !== 'T' && m.spin);
  assert.ok(spins.length > 0);
  assert.ok(spins.every(m => m.spin === 'mini'));
});

test('180s: listed moves use them, and with 180 turned off none do and some spots disappear', () => {
  let lost = 0, used = 0;
  items.forEach(({ position }, i) => {
    const on = listOf(allMoves[i]);
    used += on.filter(m => m.inputs.includes('180')).length;
    const off = listOf(M.findMoves(Object.assign({}, position, { allow180: false })));
    assert.ok(off.every(m => !m.inputs.includes('180')));
    const keys = new Set(off.map(m => M.cellKey(m.cells) + m.spin));
    lost += on.filter(m => !keys.has(M.cellKey(m.cells) + m.spin)).length;
  });
  assert.ok(used > 0 && lost > 0);
  console.log(`    (${lost} moves need a 180)`);
});

test('hold: with hold empty it gives next[0]; with hold not allowed there is no hold list', () => {
  const first = items[0].position;
  assert.strictEqual(first.hold, null);
  assert.ok(allMoves[0].hold.length > 0 && allMoves[0].hold.every(m => m.piece === first.next[0] && m.fromHold));
  assert.strictEqual(M.findMoves(Object.assign({}, first, { holdAllowed: false })).hold, null);
  assert.strictEqual(first.next.length, first.options.nextcount);
});

test('a lock-delay lock lets in garbage one frame later than a hard drop', () => {
  // One 2-line garbage that becomes ready exactly at this lock's frame.
  const speed = base.options.garbagespeed;
  const garbage = Object.assign({}, base.snapshot.garbage, {
    queue: [{ frame: base.frame - speed, amount: 2, size: 1, cid: 99, gameid: 1, confirmed: true }]
  });
  const pos = hard => Object.assign({}, base, { hard, snapshot: Object.assign({}, base.snapshot, { garbage }) });
  const move = M.findMoves(pos(true)).current.find(m => M.applyMove(pos(true), m).lines === 0);
  assert.strictEqual(M.applyMove(pos(true), move).garbageIn, 2);
  assert.strictEqual(M.applyMove(pos(false), move).garbageIn, 0);
});

console.log(`\n${passed} tests passed`);
