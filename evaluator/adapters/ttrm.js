/* TETR.IO replay adapter: Tetra League .ttrm replays -> MatchTimelines. Runs in Node and in the browser (review.html).
   Replays store inputs, not boards, so each round is replayed with Triangle.js's engine
   (@haelp/teto/engine, pinned in package.json) and checked against the replay's own stats.
   In Node the engine comes from node_modules; in the browser from vendor/teto-engine.js (window.TetoEngine), a bundle
   of the same files made by evaluator/bundle-engine.js.
   The record format is described at the top of evaluator/timeline.js.
   checkReplay(json) is the check to run before anything else on a file from someone else: format, game mode, players,
   rules and size limits. startRound() is rebuildRound() in slices of frames, so the page can show progress.

   How the fields are filled:
   - Boards are all 40 rows (rows 0..39, top first), so a stack over 20 high loses nothing.
   - attack, sent, cancelled, b2b and combo come from the engine, never from clearType:
     attack = the placement's garbage before cancelling (includes surge and the garbage multiplier),
     sent = what was left after cancelling, cancelled = lines removed from the pending queue
     (the engine's garbage.cancel events). In the opener phase that can be up to twice attack - sent.
   - clearType: T-spins use tss/tsd/tst/tsms/tsmd. Spins by other pieces (all-mini+) use the plain
     line type ('single'..'quad'); spin and allSpin carry the spin.
   - surge = the charge held after the placement, before the multiplier:
     b2b >= b2bcharge_at ? b2b - b2bcharge_at + b2bcharge_base + 1 : 0 (the engine's own formula).
   - surgeReleased = the engine's own released amount (falling.lock's `surge`): floor(charge * garbage multiplier),
     so after the multiplier starts rising (garbagemargin) it can be more than the previous record's surge.
   - players[i].end: a loser who topped out or was pushed out by garbage ends at TETR.IO's stored finaltime (frame =
     finaltime rounded down to a frame). That's usually their last placement's t, but can be a few frames later
     (no stored finaltime: the last placement). Anyone else (the winner, a disconnect) ends at the replay's frame count.
     Reasons: winner, topout, garbagesmash -> 'garbage', disconnect; anything else -> null.
   - pendingBefore.readyFrame = confirm frame + garbagespeed. Garbage not confirmed yet uses the frame it
     arrived + garbagespeed: the earliest it could enter.
   - GarbageEvent.readyFrame = send frame + garbagespeed: the earliest; the real arrival depends on the network.
   - opp is read from the other player's engine at the same frame. Within one frame player 0 ticks first.
   - Players keep the leaderboard order in every round. timeline.round is 1-based; the `r` arguments are 0-based.
   - Opt-in (rebuildRound's { paths: true }, used by make-review.js): each record also gets `path`, the falling piece
     from spawn to lock, one entry per frame in which it changed: [frame, x, y, r] with x, y as in the record (top-left
     of the SRS box, engine.js coordinates) and r the rotation index (0..3, engine.js ROT). The first entry (the
     spawn) and each hold swap add the piece, the hold and the next queue as they were then: [frame, x, y, r, piece,
     hold ('' if none), next (string)]. The last entry is where it locked. (A record's own `next` is the queue at the
     lock, which a hold from an empty hold has already moved on by one piece; the spawn entry has the queue before.)

   Received garbage is counted two ways, and both are checked:
   - the engine counts lines when they arrive (an `interaction` event), so
     its total = garbageIn + cancelled + still pending at the end;
   - TETR.IO's stored total counts, for each incoming garbage, only the lines still pending when its
     `interaction_confirm` is processed (lines cancelled before the confirm don't count).

   Rounds use whatever rules their options say (the replays seen so far use Season 2 rules: B2B charging, all-mini+). */
(function (root) {
'use strict';
const { Engine } = root.TetoEngine || require('@haelp/teto/engine');
const T = root.StackTimeline || require('../timeline.js');
const E = root.StackEngine || require('../../js/engine.js');
const S = root.StackStats || require('../stats.js');

const ROWS = 40;
const SPIN = { normal: 'full', mini: 'mini' };
const RULE_KEYS = ['version', 'kickset', 'spinbonuses', 'combotable', 'b2bchaining', 'b2bcharging', 'b2bcharge_at',
  'b2bcharge_base', 'allclears', 'allclear_garbage', 'allclear_b2b', 'garbagespecialbonus', 'openerphase', 'garbagecap',
  'garbagecapincrease', 'garbagecapmax', 'garbagemultiplier', 'garbageincrease', 'garbagemargin', 'garbageblocking',
  'passthrough', 'garbageholesize', 'messiness_change', 'messiness_inner', 'garbagespeed', 'roundmode', 'bagtype',
  'nextcount', 'g', 'gincrease', 'gmargin', 'locktime', 'lockresets'];

const REASONS = { winner: 'winner', topout: 'topout', garbagesmash: 'garbage', disconnect: 'disconnect' };

const sum = (list, f = x => x) => list.reduce((s, x) => s + f(x), 0);
const letter = m => (/^[ijlostz]$/.test(m) ? m.toUpperCase() : 'G');
const endEvent = p => p.replay.events.find(e => e.type === 'end');

// Full option set for one player's round. The end event has every option, but its garbagemultiplier is the value
// reached by the end of the round, so the starting value comes from the initial options (default 1).
function optionsOf(p) {
  const end = endEvent(p);
  if (!end) throw new Error(`${p.username}: round has no end event`);
  const init = p.replay.options || {};
  const o = Object.assign({}, end.data.options, init);
  if (!('garbagemultiplier' in init)) o.garbagemultiplier = 1;
  return o;
}

const rulesOf = o => Object.fromEntries(RULE_KEYS.map(k => [k, o[k]]));

// A round's two player entries in leaderboard order (the order inside a round can change between rounds).
function playersOf(json, r) {
  const round = json.replay.rounds[r];
  return json.replay.leaderboard.map(l => {
    const p = round.find(x => x.id === l.id);
    if (!p) throw new Error(`round ${r + 1}: no entry for player ${l.username}`);
    return p;
  });
}

// Rounds, players and options, without running the engine.
function readReplay(json) {
  if (!json || !json.replay || !Array.isArray(json.replay.rounds) || !Array.isArray(json.replay.leaderboard)) {
    throw new Error('not a .ttrm replay (no replay.rounds / replay.leaderboard)');
  }
  return {
    id: json.id, ts: json.ts,
    players: json.replay.leaderboard.map(l => ({ id: l.id, name: l.username })),
    rounds: json.replay.rounds.map((_, r) => {
      const ps = playersOf(json, r);
      const opts = ps.map(optionsOf);
      const alive = ps.map(p => !!p.alive);
      return {
        index: r, round: r + 1,
        winner: alive[0] !== alive[1] ? (alive[0] ? 0 : 1) : null,
        rules: rulesOf(opts[0]),
        players: ps.map((p, i) => ({
          name: p.username, gameid: opts[i].gameid, frames: p.replay.frames, alive: alive[i],
          gameoverreason: p.replay.results ? p.replay.results.gameoverreason : null,
          stats: p.replay.results ? p.replay.results.stats : null, options: opts[i]
        }))
      };
    })
  };
}

// Same mapping as Triangle.js's Game.createEngine, with the replay's date (the engine picks garbage rules by date).
function engineParams(o, opponentGameid, date) {
  return {
    multiplayer: { opponents: [opponentGameid], passthrough: o.passthrough },
    board: { width: o.boardwidth, height: o.boardheight, buffer: 20 },
    kickTable: o.kickset,
    options: {
      comboTable: o.combotable, garbageBlocking: o.garbageblocking, clutch: o.clutch,
      garbageTargetBonus: o.garbagetargetbonus, spinBonuses: o.spinbonuses, stock: o.stock
    },
    queue: { minLength: 31, seed: o.seed, type: o.bagtype },
    garbage: {
      cap: { absolute: o.garbageabsolutecap, increase: o.garbagecapincrease, max: o.garbagecapmax, value: o.garbagecap, marginTime: o.garbagecapmargin },
      multiplier: { value: o.garbagemultiplier, increase: o.garbageincrease, marginTime: o.garbagemargin },
      boardWidth: o.boardwidth,
      garbage: { speed: o.garbagespeed, holeSize: o.garbageholesize },
      messiness: { change: o.messiness_change, nosame: o.messiness_nosame, timeout: o.messiness_timeout, within: o.messiness_inner, center: o.messiness_center ?? false },
      bombs: o.usebombs, seed: o.seed, rounding: o.roundmode, openerPhase: o.openerphase, specialBonus: o.garbagespecialbonus
    },
    pc: o.allclears ? { garbage: o.allclear_garbage, b2b: o.allclear_b2b } : false,
    b2b: { chaining: o.b2bchaining, charging: o.b2bcharging ? { at: o.b2bcharge_at, base: o.b2bcharge_base } : false },
    gravity: { value: o.g, increase: o.gincrease, marginTime: o.gmargin },
    misc: {
      movement: { infinite: o.infinite_movement, lockResets: o.lockresets, lockTime: o.locktime, may20G: o.gravitymay20g ?? false },
      allowed: { spin180: o.allow180, hardDrop: o.allow_harddrop, hold: o.display_hold, undo: o.can_undo, retry: o.can_retry },
      infiniteHold: o.infinite_hold, stride: o.stride, username: o.username, date
    },
    handling: o.handling
  };
}

// Engine board (row 0 = bottom) -> 40 row strings, top first.
function rowsOf(state) {
  const out = [];
  for (let y = ROWS - 1; y >= 0; y--) out.push(state[y].map(t => (t ? letter(t.mino) : '.')).join(''));
  return out;
}
// Replay board (as in the full and end events: top first, null or a mino name) -> 40 row strings.
const replayRows = board => board.map(row => row.map(c => (c ? letter(c) : '.')).join(''));

// Engine piece -> rot, x, y (top-left of the SRS box, engine.js coordinates) and cells.
function placementOf(piece, rotation, absBlocks) {
  const cells = absBlocks.map(([x, y]) => [x, ROWS - 1 - y]);
  const order = (a, b) => a[1] - b[1] || a[0] - b[0];
  const got = cells.slice().sort(order), shape = E.ROT[piece][rotation].slice().sort(order);
  const x = got[0][0] - shape[0][0], y = got[0][1] - shape[0][1];
  if (!got.every((c, k) => c[0] === shape[k][0] + x && c[1] === shape[k][1] + y)) {
    throw new Error(`piece ${piece} rotation ${rotation}: cells ${JSON.stringify(cells)} don't match engine.js ROT`);
  }
  return { rot: E.ROT_NAMES[rotation], x, y, cells };
}

const surgeOf = (b2b, o) => (o.b2bcharging && b2b >= o.b2bcharge_at ? b2b - o.b2bcharge_at + o.b2bcharge_base + 1 : 0);
const clearTypeFor = (piece, spin, lines) => T.clearTypeOf(piece === 'T' ? spin : null, lines) || T.clearTypeOf(null, lines);

// Opt-in (rebuildRound's { positions: true }): for every piece, two engine snapshots the move finder
// (evaluator/moves.js) builds its position from. Wraps methods on this engine instance only, not the library.
// - spawn: when a piece appears from the queue (not from hold), before any hold: piece in play, hold, queue.
// - pre: inside the lock, at its first step (connect), before the board changes: garbage queue, frame and
//   subframe, garbage multiplier, RNG, stats. hard = the piece was hard dropped (false = locked by lock delay).
// - opp: the opponent at that moment, for the grader's kill test (evaluator/grade.js): their latest spawn snapshot
//   (piece in play, hold, queue) and their engine now (board, garbage queue). Within a frame player 0 ticks first,
//   so for player 0's lock the opponent's engine is still at the end of the previous frame.
function capturePositions(s) {
  const engine = s.engine;
  s.positions = [];
  s.spawnSnap = engine.snapshot();   // the first piece spawned in the constructor, before any listener existed
  let hard = false;
  engine.events.on('falling.new', e => { if (!e.isHold) s.spawnSnap = engine.snapshot(); });
  const hardDrop = engine.hardDrop;
  engine.hardDrop = function () { hard = true; return hardDrop.apply(this, arguments); };
  const connect = engine.connect;
  engine.connect = function () {
    const o = s.other;
    const opp = o && o.spawnSnap
      ? { spawn: o.spawnSnap, now: o.engine.snapshot(), toppedOut: o.engine.toppedOut, options: o.opts, initializer: o.engine.initializer }
      : null;
    s.positions.push({ spawn: s.spawnSnap, pre: engine.snapshot(), hard, options: s.opts, initializer: engine.initializer, opp });
    hard = false;
    return connect.apply(this, arguments);
  };
}

// Opt-in (rebuildRound's { paths: true }): the falling piece's path for each record (format at the top of this file).
// Order inside a lock: falling.lock.pre (piece placed), then the next piece spawns (falling.new), then falling.lock,
// so the path is closed at lock.pre and attached to the record at falling.lock.
function capturePaths(s) {
  const engine = s.engine;
  const queueText = () => Array.from(engine.queue).slice(0, 5).map(letter).join('');
  const where = () => {
    const f = engine.falling, piece = letter(f.symbol);
    const pos = placementOf(piece, f.rotation, f.absoluteBlocks);
    return { piece, x: pos.x, y: pos.y, r: f.rotation };
  };
  let lastFrame = 0;
  // full: also the piece, hold and next queue (at a spawn or a hold swap).
  const entry = (full) => {
    const w = where();
    lastFrame = Math.max(lastFrame, engine.frame);
    const e = [lastFrame, w.x, w.y, w.r];
    if (full) e.push(w.piece, engine.held ? letter(engine.held) : '', queueText());
    return e;
  };
  const same = (e, f) => e[1] === f[1] && e[2] === f[2] && e[3] === f[3];
  s.path = [entry(true)];   // the first piece spawned in the constructor
  s.donePath = null;
  engine.events.on('falling.new', e => {
    if (e.isHold) { if (s.path) s.path.push(entry(true)); }
    else s.path = [entry(true)];
  });
  engine.events.on('falling.lock.pre', () => {
    const e = entry();
    if (s.path && !same(s.path[s.path.length - 1], e)) s.path.push(e);
    s.donePath = s.path;
    s.path = null;
  });
  // Called after every tick: one entry for each frame the piece moved or turned.
  s.afterTick = () => {
    if (!s.path || !engine.falling || engine.toppedOut) return;
    const e = entry();
    if (!same(s.path[s.path.length - 1], e)) s.path.push(e);
  };
}

// One player's engine plus everything the records need that the engine doesn't keep.
function makeSim(p, i, o, opponentGameid, date, round, withPositions = false, withPaths = false) {
  const engine = new Engine(engineParams(o, opponentGameid, date));
  const full = p.replay.events.find(e => e.type === 'full');
  const s = {
    engine, opts: o, frames: p.replay.frames, buckets: [], done: false, other: null,
    records: [], tanks: [], board: full ? replayRows(full.data.game.board) : Array(ROWS).fill('..........'),
    pending: [], arrived: new Map(), receivedAtConfirm: 0, lockCancel: 0, lockTanks: [], pre: null
  };
  s.startBoard = s.board;
  if (withPositions) capturePositions(s);
  if (withPaths) capturePaths(s);
  for (const ev of p.replay.events) (s.buckets[ev.frame] = s.buckets[ev.frame] || []).push(ev);
  const speed = o.garbagespeed;

  // pendingBefore can't be read at lock time (cancelling and tanking already happened), so keep a copy
  // that's refreshed whenever the queue changes outside a lock, and after each lock.
  const copyQueue = () => {
    s.pending = engine.garbageQueue.queue.filter(g => g.amount > 0).map(g => ({
      lines: g.amount,
      readyFrame: (g.confirmed ? g.frame : s.arrived.get(g.cid)) + speed
    }));
  };
  const ev = engine.events;
  ev.on('garbage.receive', g => { s.arrived.set(g.iid, engine.frame); copyQueue(); });
  ev.on('garbage.confirm', g => {
    const q = engine.garbageQueue.queue.find(x => x.cid === g.iid && x.gameid === g.gameid);
    s.receivedAtConfirm += q ? q.amount : 0;
    copyQueue();
  });
  ev.on('garbage.cancel', c => { s.lockCancel += c.amount; });
  ev.on('garbage.tank', t => { s.lockTanks.push({ column: t.column, amount: t.amount, size: t.size }); });
  // Fires after the piece is placed, lines cleared and garbage tanked, while engine.falling is still the placed piece.
  ev.on('falling.lock.pre', () => {
    const f = engine.falling, o2 = s.other.engine;
    s.pre = {
      piece: letter(f.symbol), rotation: f.rotation, abs: f.absoluteBlocks,
      hold: engine.held ? letter(engine.held) : null,
      next: Array.from(engine.queue).slice(0, 5).map(letter),
      boardAfter: rowsOf(engine.board.state), allClear: engine.board.perfectClear,
      frame: engine.frame, subframe: engine.subframe,
      pendingBefore: s.pending.map(g => Object.assign({}, g)),
      opp: { height: T.stackHeight(rowsOf(o2.board.state)), pending: o2.garbageQueue.size, b2b: o2.stats.b2b, surge: surgeOf(o2.stats.b2b, s.other.opts) }
    };
  });
  ev.on('falling.lock', res => {
    const pre = s.pre;
    const pos = placementOf(pre.piece, pre.rotation, pre.abs);
    const spin = SPIN[res.spin] || null;
    s.records.push({
      round, player: i, n: s.records.length + 1,
      t: (pre.frame + pre.subframe) * 1000 / 60, frame: pre.frame,
      piece: pre.piece, rot: pos.rot, x: pos.x, y: pos.y, cells: pos.cells,
      hold: pre.hold, next: pre.next,
      spin, allSpin: !!spin && pre.piece !== 'T', lines: res.lines,
      clearType: clearTypeFor(pre.piece, spin, res.lines), allClear: pre.allClear && res.lines > 0,
      attack: sum(res.rawGarbage), sent: sum(res.garbage), cancelled: s.lockCancel,
      garbageIn: sum(s.lockTanks, g => g.amount),
      b2b: res.stats.b2b, combo: res.stats.combo, surge: surgeOf(res.stats.b2b, o), surgeReleased: res.surge,
      boardBefore: s.board, boardAfter: pre.boardAfter,
      pendingBefore: pre.pendingBefore, opp: pre.opp
    });
    if (s.donePath) { s.records[s.records.length - 1].path = s.donePath; s.donePath = null; }
    s.board = pre.boardAfter;
    s.tanks.push(s.lockTanks);
    s.lockTanks = [];
    s.lockCancel = 0;
    copyQueue();
  });
  return s;
}

const storedTotals = st => ({
  pieces: st.piecesplaced, lines: st.lines, attack: st.garbage.attack, sent: st.garbage.sent,
  cleared: st.garbage.cleared, received: st.garbage.received
});

// Replays round r (0-based) and returns the timeline plus everything needed to check it against the replay.
// opts.positions: also return, for each player, one position per placement (see capturePositions).
// opts.paths: also give every record its falling piece's `path` (see capturePaths).
function rebuildRound(json, r, opts = {}) {
  const job = startRound(json, r, opts);
  job.step(Infinity);
  return job.finish();
}

// rebuildRound in slices: job.step(n) runs the next n frames, job.done says when every frame has run, and
// job.finish() gives what rebuildRound returns. Slicing only splits the frame loop, so the result is the same.
function startRound(json, r, opts = {}) {
  const info = readReplay(json).rounds[r];
  if (!info) throw new Error(`no round ${r + 1}`);
  const ps = playersOf(json, r);
  const date = new Date(json.ts);
  const round = r + 1;
  const sims = ps.map((p, i) => makeSim(p, i, info.players[i].options, info.players[1 - i].gameid, date, round, !!opts.positions, !!opts.paths));
  sims[0].other = sims[1];
  sims[1].other = sims[0];

  // Lockstep, one tick per frame, through the last frame + 1 (as Triangle.js's own replay test does).
  const last = Math.max(...sims.map(s => s.frames)) + 1;
  let f = 0;
  return {
    frames: last + 1,
    get frame() { return f; },
    get done() { return f > last; },
    step(n) {
      const stop = Math.min(last, f + n - 1);
      for (; f <= stop; f++) {
        for (const s of sims) {
          if (s.done || f > s.frames + 1) continue;
          s.engine.tick(s.buckets[f] || []);
          if (s.afterTick) s.afterTick();
          if (s.engine.toppedOut) s.done = true;
        }
      }
    },
    finish() {
      if (f <= last) throw new Error('finish() before every frame has run');
      return finishRound(json, ps, info, sims, opts);
    }
  };
}

function finishRound(json, ps, info, sims, opts) {
  const round = info.round;
  const placements = T.mergeByTime(sims[0].records, sims[1].records);
  const garbage = placements.filter(p => p.sent > 0).map(p => ({
    t: p.t, frame: p.frame, from: p.player, to: 1 - p.player, lines: p.sent,
    readyFrame: p.frame + info.players[1 - p.player].options.garbagespeed
  }));
  const ends = sims.map((s, i) => {
    const reason = REASONS[info.players[i].gameoverreason] || null;
    const last = s.records[s.records.length - 1];
    if ((reason === 'topout' || reason === 'garbage') && last) {
      // TETR.IO's stored end time. It's usually the last piece's lock, but in a few rounds the game ends some frames
      // later without another lock (seen: 7-76 frames), so the last piece alone would end the round early.
      const ft = info.players[i].stats && info.players[i].stats.finaltime;
      if (typeof ft === 'number') return { frame: Math.max(last.frame, Math.floor(ft * 60 / 1000 + 1e-6)), t: Math.max(last.t, ft), reason };
      return { frame: last.frame, t: last.t, reason };
    }
    const frames = info.players[i].frames;
    return { frame: frames, t: frames * 1000 / 60, reason };
  });
  const timeline = {
    version: T.VERSION, source: 'tetrio', round, rules: info.rules,
    players: sims.map((s, i) => ({ name: info.players[i].name, startBoard: s.startBoard, end: ends[i] })),
    winner: info.winner, placements, garbage
  };

  const rebuilt = sims.map(s => {
    const st = s.engine.stats, g = st.garbage;
    return {
      pieces: st.pieces, lines: st.lines, attack: g.attack, sent: g.sent, cleared: g.cleared, received: g.receive,
      receivedIdentity: sum(s.records, x => x.garbageIn) + sum(s.records, x => x.cancelled) + s.engine.garbageQueue.size,
      receivedAtConfirm: s.receivedAtConfirm,
      recordAttack: sum(s.records, x => x.attack), recordSent: sum(s.records, x => x.sent), records: s.records.length
    };
  });
  const finalBoard = sims.map((s, i) => {
    const end = endEvent(ps[i]).data.game;
    const stored = end ? replayRows(end.board) : null;
    const mine = rowsOf(s.engine.board.state);
    return { rebuilt: mine, stored, match: !!stored && mine.every((row, k) => row === stored[k]) };
  });

  return {
    timeline, rebuilt, finalBoard,
    positions: opts.positions ? sims.map(s => s.positions) : undefined,
    stored: ps.map(p => storedTotals(p.replay.results.stats)),
    storedStats: ps.map(p => p.replay.results.stats),
    storedAggregate: ps.map(p => p.replay.results.aggregatestats),
    tanks: sims.map(s => s.tanks),
    pendingEnd: sims.map(s => s.engine.garbageQueue.size)
  };
}

// Every hard check for one rebuilt round. Returns a list of problems (empty if it all matches).
function checkRound(res) {
  const bad = [];
  res.rebuilt.forEach((m, i) => {
    const st = res.stored[i];
    for (const k of ['pieces', 'lines', 'attack', 'sent', 'cleared']) {
      if (m[k] !== st[k]) bad.push(`player ${i}: ${k} rebuilt ${m[k]}, stored ${st[k]}`);
    }
    if (!res.finalBoard[i].match) bad.push(`player ${i}: final board differs from the replay's`);
    if (m.receivedIdentity !== m.received) bad.push(`player ${i}: garbageIn + cancelled + pending = ${m.receivedIdentity}, engine received ${m.received}`);
    if (m.receivedAtConfirm !== st.received) bad.push(`player ${i}: received counted at confirm ${m.receivedAtConfirm}, stored ${st.received}`);
    if (m.records !== m.pieces) bad.push(`player ${i}: ${m.records} records for ${m.pieces} pieces`);
    if (m.recordAttack !== m.attack) bad.push(`player ${i}: records' attack adds up to ${m.recordAttack}, engine ${m.attack}`);
    if (m.recordSent !== m.sent) bad.push(`player ${i}: records' sent adds up to ${m.recordSent}, engine ${m.sent}`);
  });
  for (const p of T.validateTimeline(res.timeline)) bad.push(`timeline: ${p}`);
  return bad;
}

// TETR.IO's stored stats for one player, rebuilt from the timeline's stats (stats.js) with TETR.IO's names.
// TETR.IO files clears by spin type and lines whatever the piece: an L-spin mini single is a "minitspinsingle",
// and stats.tspins counts every spin by any piece, with or without lines. topbtb/topcombo/btb/combo count clears
// (record value + 1).
function asStored(st) {
  const { none, full, mini } = st.bySpin;
  return {
    piecesplaced: st.pieces, tspins: full.concat(mini).reduce((s, x) => s + x, 0),
    topbtb: st.topB2b + 1, topcombo: st.topCombo + 1, btb: st.endB2b + 1, combo: st.endCombo + 1,
    'clears.singles': none[1], 'clears.doubles': none[2], 'clears.triples': none[3], 'clears.quads': none[4], 'clears.pentas': 0,
    'clears.realtspins': full[0], 'clears.minitspins': mini[0],
    'clears.tspinsingles': full[1], 'clears.tspindoubles': full[2], 'clears.tspintriples': full[3], 'clears.tspinquads': full[4], 'clears.tspinpentas': 0,
    'clears.minitspinsingles': mini[1], 'clears.minitspindoubles': mini[2], 'clears.minitspintriples': mini[3], 'clears.minitspinquads': mini[4],
    'clears.allclear': st.allClears,
    'garbage.attack': st.attack, 'garbage.cleared': st.garbageCleared, 'garbage.maxspike': st.maxSpike
  };
}
const storedValue = (stats, key) => key.split('.').reduce((o, k) => o[k], stats);

// Compares the timeline's labels and stats (stats.js) with the replay's stored stats. Returns a list of problems.
// Some replay files store numbers rounded to 7 digits (103.30932), so the non-integer ones can't be compared exactly:
// - APM/PPS/VS against aggregatestats: relative 1e-6 (their integer inputs are all checked exactly, here and in checkRound);
// - end frame = stored finaltime rounded down to a frame, after moving it at most 0.01 frame either way.
// Exact: every key in asStored.
// Surge (nothing is stored for it): surgeReleased > 0 exactly where a charged B2B broke, and while the garbage
// multiplier is still at its starting 1 it equals the charge held before.
function compareStats(res) {
  const bad = [];
  const tl = res.timeline;
  const rules = tl.rules;
  S.roundStats(tl).forEach((st, i) => {
    const stored = res.storedStats[i], agg = res.storedAggregate[i];
    const mine = asStored(st);
    for (const k of Object.keys(mine)) {
      const want = storedValue(stored, k);
      if (mine[k] !== want) bad.push(`player ${i}: ${k} from the timeline ${mine[k]}, stored ${want}`);
    }
    const exact = stored.finaltime * 60 / 1000;
    if (st.end.frame !== Math.floor(exact - 0.01) && st.end.frame !== Math.floor(exact + 0.01)) {
      bad.push(`player ${i}: end frame ${st.end.frame}, stored finaltime is frame ${Math.floor(exact + 0.01)}`);
    }
    for (const [k, key] of [['apm', 'apm'], ['pps', 'pps'], ['vs', 'vsscore']]) {
      const a = st[k], b = agg[key];
      if (!(Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)))) bad.push(`player ${i}: ${k} from the timeline ${a}, stored ${b}`);
    }
    const recs = tl.placements.filter(r => r.player === i);
    recs.forEach((r, k) => {
      const before = k ? recs[k - 1].surge : 0;
      const shouldRelease = before > 0 && r.b2b === -1;
      if ((r.surgeReleased > 0) !== shouldRelease) bad.push(`player ${i} piece ${r.n}: surgeReleased ${r.surgeReleased} but charge before ${before}, b2b after ${r.b2b}`);
      const multiplierStillOne = rules.garbagemultiplier === 1 && (!rules.garbageincrease || r.frame < rules.garbagemargin);
      if (shouldRelease && multiplierStillOne && r.surgeReleased !== before) bad.push(`player ${i} piece ${r.n}: released ${r.surgeReleased}, charge before ${before}`);
    });
  });
  return bad;
}

// Every round as a MatchTimeline.
function fromTtrm(json) {
  return json.replay.rounds.map((_, r) => rebuildRound(json, r).timeline);
}

// ---- Checking a file before replaying it (review.html opens files from anyone) ----

// The game version and Season 2 Tetra League rules every replay so far was played with (all 63 in replays/). The eval
// was fitted and tested on these, and the checks were built on them.
const KNOWN_VERSION = 19;
const SEASON2_RULES = {
  kickset: 'SRS+', spinbonuses: 'all-mini+', combotable: 'multiplier', b2bchaining: false, b2bcharging: true,
  b2bcharge_at: 4, b2bcharge_base: 3, allclears: true, allclear_garbage: 5, allclear_b2b: 1, garbagespecialbonus: true,
  openerphase: 14
};
// Limits for files from anyone: far above any real Tetra League match (the longest round seen is about 17,600 frames,
// the most rounds 13), low enough that a made-up file can't keep the page busy for long.
const LIMITS = { rounds: 30, frames: 60 * 60 * 60, eventsPerRound: 400000 };
const SINGLE_PLAYER = { '40l': '40 Lines', blitz: 'Blitz', zenith: 'Quick Play', zenithex: 'Expert Quick Play', zen: 'Zen' };

const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const shortText = (x, n = 30) => String(x).slice(0, n);

// Checks a parsed .ttrm before it's replayed. Returns { error, warnings }: error is null or { kind, message } (the
// file can't be reviewed), warnings are messages to show next to the review. Messages are plain text, never HTML.
// kind: notReplay, singlePlayer, oldFormat, formatVersion, mode, players, olderRules, differentRules, board, tooBig, broken.
function checkReplay(json) {
  const fail = (kind, message) => ({ error: { kind, message }, warnings: [] });
  if (!isObj(json)) return fail('notReplay', "This isn't a TETR.IO replay.");
  const replay = json.replay;
  const oldFormat = 'endcontext' in json || ('data' in json && !replay);
  if (json.ismulti === false || (isObj(replay) && Array.isArray(replay.events) && !replay.rounds)) {
    const mode = SINGLE_PLAYER[json.gamemode] || SINGLE_PLAYER[json.gametype];
    return fail('singlePlayer', `This is a single-player replay${mode ? ` (${mode})` : ''}. This page reviews Tetra League matches (.ttrm files).`);
  }
  if (oldFormat) {
    return fail('oldFormat', "This replay is in TETR.IO's older replay format, from before Season 2 (July 2024). This page reads Season 2 Tetra League replays only.");
  }
  if (!isObj(replay) || !Array.isArray(replay.rounds) || !Array.isArray(replay.leaderboard)) {
    return fail('notReplay', "This isn't a TETR.IO match replay: it has no rounds or players.");
  }
  if (json.version !== 1) {
    return fail('formatVersion', json.version === undefined
      ? "This replay doesn't say which replay format version it uses. This page reads version 1, the Season 2 format."
      : `This replay uses replay format version ${shortText(json.version, 12)}. This page only reads version 1 (the Season 2 format), so it may be newer than this page.`);
  }
  if (json.gamemode !== 'league') {
    const mode = typeof json.gamemode === 'string' && json.gamemode ? `a "${shortText(json.gamemode)}" replay` : 'not a Tetra League replay (probably a custom room)';
    return fail('mode', `This is ${mode}. This page reviews Tetra League matches only: the win chance was fitted and tested on Tetra League games.`);
  }
  if (replay.leaderboard.length !== 2 || !replay.leaderboard.every(l => isObj(l) && typeof l.username === 'string' && l.id !== undefined)) {
    return fail('players', 'This replay doesn\'t have exactly two players. Tetra League matches are one against one.');
  }
  if (!replay.rounds.length) return fail('broken', 'This replay has no rounds.');
  if (replay.rounds.length > LIMITS.rounds) return fail('tooBig', `This replay has ${replay.rounds.length} rounds; the limit is ${LIMITS.rounds}.`);
  const warnings = [];
  const newer = new Set();
  for (let r = 0; r < replay.rounds.length; r++) {
    const round = replay.rounds[r];
    const where = `Round ${r + 1}`;
    if (!Array.isArray(round) || round.length !== 2) return fail('broken', `${where} doesn't have two players' games, so the file is damaged or not a 1v1 match.`);
    for (const p of round) {
      const ok = isObj(p) && isObj(p.replay) && Array.isArray(p.replay.events) && Number.isInteger(p.replay.frames) && p.replay.frames >= 0 &&
        isObj(p.replay.results) && isObj(p.replay.results.stats);
      if (!ok) return fail('broken', `${where}: a player's game is missing its inputs or results, so the file is damaged.`);
      if (p.replay.frames > LIMITS.frames) return fail('tooBig', `${where} is longer than ${LIMITS.frames / 3600} minutes, which this page doesn't replay.`);
      if (p.replay.events.length > LIMITS.eventsPerRound) return fail('tooBig', `${where} has more inputs than this page replays.`);
      if (!replay.leaderboard.some(l => l.id === p.id)) return fail('broken', `${where} has a game by a player who isn't in the match.`);
      const end = p.replay.events.find(e => isObj(e) && e.type === 'end');
      if (!end || !isObj(end.data) || !isObj(end.data.options)) return fail('broken', `${where}: a player's game has no end, so the file is damaged or cut short.`);
      const o = Object.assign({}, end.data.options, isObj(p.replay.options) ? p.replay.options : {});
      if (typeof o.version !== 'number') return fail('broken', `${where} doesn't say which game version it was played on.`);
      if (o.boardwidth !== 10 || o.boardheight !== 20) return fail('board', `${where} wasn't played on a 10 × 20 board.`);
      const differ = Object.keys(SEASON2_RULES).filter(k => o[k] !== SEASON2_RULES[k]);
      if (o.version < KNOWN_VERSION) {
        return fail('olderRules', `This match was played under older TETR.IO rules (game version ${o.version}; Season 2 is version ${KNOWN_VERSION}). This page reviews Season 2 Tetra League matches only.`);
      }
      if (o.version === KNOWN_VERSION && differ.length) {
        return fail('differentRules', `${where} wasn't played with Season 2 Tetra League rules (different: ${differ.join(', ')}). This page reviews matches played with those rules only.`);
      }
      if (o.version > KNOWN_VERSION) newer.add(`${o.version}${differ.length ? ` (rules changed: ${differ.join(', ')})` : ''}`);
    }
  }
  if (newer.size) {
    warnings.push(`This match was played on a newer TETR.IO game version (${[...newer].join(', ')}) than this page has been tested on (${KNOWN_VERSION}). ` +
      "Every round is still checked against the replay's own results, but the win chance wasn't tested on these rules.");
  }
  return { error: null, warnings };
}

const api = { readReplay, rebuildRound, startRound, checkRound, compareStats, fromTtrm, optionsOf, checkReplay, ROWS,
  KNOWN_VERSION, SEASON2_RULES, LIMITS, letter, rowsOf, placementOf, surgeOf, clearTypeFor };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.StackTtrm = api;
})(typeof window !== 'undefined' ? window : globalThis);
