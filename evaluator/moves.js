/* Move finder (M4, first half; Node only, TETR.IO replays only).

   A position is one placement's moment in a replay, built from the two engine snapshots that
   rebuildRound(json, r, { positions: true }) captures (adapters/ttrm.js, capturePositions):
   the lock-moment snapshot, with the piece in play, hold and queue taken from the spawn snapshot.

   findMoves(position): every final position reachable with the piece in play and, when hold is available,
   with the piece hold gives. Breadth-first search over (column, row, rotation). Moves, rotations (SRS+ kicks,
   180s) and spin detection are Triangle.js's own engine calls. Two small pieces of bookkeeping copy what the
   engine does on its key-input path, because its public calls skip them (both are checked against the real
   input path in tests/moves.test.js):
   - fall one row: the engine's collision check, then what its gravity step does (clear the spin, reset the
     lock counters on reaching a new lowest row); the engine has no public one-row fall;
   - a successful left/right move counts one lock reset, as the engine's key handler does.
   The 15 lock-reset limit is enforced: a piece on the ground that has used them all locks where it is.
   Gravity and lock delay are ignored: the player is assumed to have time for any input sequence.

   applyMove(position, move): restores the position into a scratch engine, puts the piece where the move ends,
   and locks it with the engine's own lock, at the played lock's frame and subframe and the same way
   (hard drop or lock delay), so attack, cancelling, garbage and surge follow the replay's rules exactly. */
'use strict';
const { Engine, legal } = require('@haelp/teto/engine');
const TT = require('./adapters/ttrm.js');

const ROWS = TT.ROWS;
const SPIN = { normal: 'full', mini: 'mini' };
const spinName = s => SPIN[s] || null;
const sum = list => list.reduce((a, b) => a + b, 0);

// One scratch engine per player's engine settings, reused for every position of that player.
const scratch = new WeakMap();
function engineFor(position) {
  let eng = scratch.get(position.initializer);
  if (!eng) {
    eng = new Engine(position.initializer);
    eng.__counts = { cancelled: 0, garbageIn: 0 };
    eng.events.on('garbage.cancel', c => { eng.__counts.cancelled += c.amount; });
    eng.events.on('garbage.tank', t => { eng.__counts.garbageIn += t.amount; });
    scratch.set(position.initializer, eng);
  }
  return eng;
}

// A position from one capture (see adapters/ttrm.js capturePositions).
function makePosition(cap) {
  const { spawn, pre, initializer, options } = cap;
  const snapshot = Object.assign({}, pre, {
    hold: spawn.hold, holdLocked: false, queue: spawn.queue, _queue: spawn._queue,
    falling: spawn.falling, lastSpin: null, state: spawn.state
  });
  const movement = initializer.misc.movement;
  return {
    frame: pre.frame, subframe: pre.subframe, hard: cap.hard,
    piece: TT.letter(spawn.falling.symbol), hold: spawn.hold ? TT.letter(spawn.hold) : null,
    next: spawn.queue.value.slice(0, options.nextcount).map(TT.letter),   // only what the player could see
    allow180: !!initializer.misc.allowed.spin180, holdAllowed: !!initializer.misc.allowed.hold,
    lockResets: movement.infinite ? Infinity : movement.lockResets,
    snapshot, options, initializer
  };
}

// Rebuilds round r (0-based) and returns { res, items }: one { record, position } per placement, in timeline order.
function replayPositions(json, r) {
  const res = TT.rebuildRound(json, r, { positions: true });
  const k = [0, 0];
  const items = res.timeline.placements.map(record => {
    const cap = res.positions[record.player][k[record.player]++];
    if (!cap) throw new Error(`round ${r + 1} player ${record.player} piece ${record.n}: no captured position`);
    return { record, position: makePosition(cap) };
  });
  res.positions.forEach((list, p) => {
    if (list.length !== k[p]) throw new Error(`round ${r + 1} player ${p}: ${list.length} positions for ${k[p]} placements`);
  });
  return { res, items };
}

// The falling piece's state, as the search stores it.
function readState(eng) {
  const f = eng.falling;
  return { loc: [f.location[0], f.location[1]], rotation: f.rotation, lockResets: f.lockResets, rotResets: f.rotResets,
    totalRotations: f.totalRotations, highestY: f.highestY, lastSpin: eng.lastSpin };
}
function writeState(eng, st) {
  const f = eng.falling;
  f.location = [st.loc[0], st.loc[1]];
  f.rotation = st.rotation;
  f.lockResets = st.lockResets;
  f.rotResets = st.rotResets;
  f.totalRotations = st.totalRotations;
  f.highestY = st.highestY;
  eng.lastSpin = st.lastSpin;
}

const canFall = eng => legal(eng.falling.absoluteAt({ y: eng.falling.location[1] - 1 }), eng.board.state);

// One row of gravity: the engine's collision check, then what its gravity step (#__internal_fall) does.
function fallOne(eng) {
  if (!canFall(eng)) return false;
  const f = eng.falling, low = f.highestY;
  f.location[1] -= 1;
  eng.lastSpin = null;
  const row = Math.floor(f.location[1]);
  if (row < low) { f.highestY = row; f.lockResets = 0; f.rotResets = 0; }
  return true;
}

// Left/right through the engine; a successful move counts a lock reset, as the engine's key handler does.
function shift(eng, dir) {
  if (!(dir < 0 ? eng.moveLeft() : eng.moveRight())) return false;
  if (eng.falling.lockResets < 31) eng.falling.lockResets++;
  return true;
}

const ACTIONS = {
  left: eng => shift(eng, -1),
  right: eng => shift(eng, 1),
  cw: eng => eng.rotateCW(),
  ccw: eng => eng.rotateCCW(),
  180: eng => eng.rotate180(),
  fall: fallOne
};

// Absolute cells in engine.js coordinates (y down, rows 0..39).
const cellsOf = eng => eng.falling.absoluteBlocks.map(([x, y]) => [x, ROWS - 1 - y]);
const cellKey = cells => cells.map(c => c[0] + ',' + c[1]).sort().join(' ');

// Every final position of the piece now falling in `eng`. Each (cells, spin) pair once, in the order found.
function search(eng, position, fromHold) {
  const names = ['left', 'right', 'cw', 'ccw'].concat(position.allow180 ? ['180'] : [], ['fall']);
  const limit = position.lockResets;
  const piece = TT.letter(eng.falling.symbol);
  const start = { st: readState(eng), parent: null, input: null };
  const moves = [];
  if (!legal(eng.falling.absoluteBlocks, eng.board.state)) return moves;   // blocked at spawn: no move
  // Per (column, row, rotation): states already queued, kept only if no other has used fewer lock resets
  // while having a lowest row at least as high (so it can't reach anything that other state can't).
  const seen = new Map();
  const finals = new Set();
  const keyOf = st => st.loc[0] + ',' + Math.floor(st.loc[1]) + ',' + st.rotation;
  const isNew = st => {
    const k = keyOf(st), front = seen.get(k) || [];
    if (front.some(o => o.lockResets <= st.lockResets && o.highestY >= st.highestY)) return false;
    seen.set(k, front.filter(o => !(st.lockResets <= o.lockResets && st.highestY >= o.highestY)).concat([st]));
    return true;
  };
  const inputsOf = node => { const out = []; for (let n = node; n.parent; n = n.parent) out.push(n.input); return out.reverse(); };
  const record = node => {   // eng holds node's state
    if (canFall(eng)) return;
    const cells = cellsOf(eng), spin = spinName(node.st.lastSpin);
    const k = cellKey(cells) + '|' + spin;
    if (finals.has(k)) return;
    finals.add(k);
    const pos = TT.placementOf(piece, node.st.rotation, eng.falling.absoluteBlocks);
    moves.push({ piece, fromHold, cells, rot: pos.rot, x: pos.x, y: pos.y, spin, inputs: inputsOf(node), state: node.st });
  };

  isNew(start.st);
  writeState(eng, start.st);
  record(start);
  const queue = [start];
  for (let qi = 0; qi < queue.length; qi++) {
    const node = queue[qi];
    writeState(eng, node.st);
    if (node.st.lockResets >= limit && !canFall(eng)) continue;   // the engine locks it here on its next step
    for (const name of names) {
      writeState(eng, node.st);
      if (!ACTIONS[name](eng)) continue;
      const next = { st: readState(eng), parent: node, input: name };
      record(next);
      if (isNew(next.st)) queue.push(next);
    }
  }
  return moves;
}

// { current, hold }: hold is null when hold isn't available.
function findMoves(position) {
  let eng = engineFor(position);
  eng.fromSnapshot(position.snapshot);
  const current = search(eng, position, false);
  let hold = null;
  if (position.holdAllowed) {
    eng.fromSnapshot(position.snapshot);
    if (eng.hold()) hold = search(eng, position, true);
  }
  return { current, hold };
}

// Places `move` with the engine's own lock and returns the result.
function applyMove(position, move) {
  const eng = engineFor(position);
  eng.fromSnapshot(position.snapshot);
  if (move.fromHold && !eng.hold()) throw new Error('hold is not available in this position');
  if (TT.letter(eng.falling.symbol) !== move.piece) throw new Error(`move is for ${move.piece}, piece is ${TT.letter(eng.falling.symbol)}`);
  writeState(eng, move.state);
  if (canFall(eng)) throw new Error('move does not end where the piece rests');
  // Lock the same way the played piece did: the only difference between a hard drop and a lock-delay lock
  // is the garbage queue's `hard` flag (lock-delay locks let garbage in one frame later).
  const q = eng.garbageQueue, tank = q.tank;
  q.tank = (frame, cap) => tank.call(q, frame, cap, position.hard);
  eng.__counts.cancelled = 0;
  eng.__counts.garbageIn = 0;
  let res;
  try { res = eng.hardDrop(); } finally { q.tank = tank; }
  const spin = spinName(res.spin);
  return {
    boardAfter: TT.rowsOf(eng.board.state), lines: res.lines,
    clearType: res.lines ? TT.clearTypeFor(move.piece, spin, res.lines) : null, spin,
    attack: sum(res.rawGarbage), sent: sum(res.garbage),
    cancelled: eng.__counts.cancelled, garbageIn: eng.__counts.garbageIn,
    b2b: res.stats.b2b, combo: res.stats.combo, surge: TT.surgeOf(res.stats.b2b, position.options),
    surgeReleased: res.surge, topout: res.topout
  };
}

// Where the played placement is in findMoves' result: { list: 'current' | 'hold', index } or null.
function findPlayed(moves, record) {
  const want = cellKey(record.cells);
  for (const list of ['current', 'hold']) {
    const ms = moves[list] || [];
    const index = ms.findIndex(m => m.piece === record.piece && m.spin === record.spin && cellKey(m.cells) === want);
    if (index >= 0) return { list, index };
  }
  return null;
}

// The fields applyMove returns that a PlacementRecord also has.
const RESULT_FIELDS = ['boardAfter', 'lines', 'clearType', 'spin', 'attack', 'sent', 'cancelled', 'garbageIn', 'b2b', 'combo', 'surge', 'surgeReleased'];

module.exports = { makePosition, replayPositions, findMoves, applyMove, findPlayed, engineFor, readState, writeState,
  fallOne, canFall, ACTIONS, cellKey, RESULT_FIELDS };
