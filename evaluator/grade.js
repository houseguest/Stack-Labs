/* Move grading (M4, second half; Node only, TETR.IO replays only).

   For each placement after the first 20 s: every move the move finder lists (moves.js) is applied at the played
   lock's moment, then the visible queue is played out with a beam search, and every position is scored with the
   fitted eval (config.js evalFitted, unchanged). loss = P(win) after the best move found - P(win) after the played
   move, both for the player who moved, both after the look-ahead.

   - Position after a move: the mover's side from the engine; the opponent's side is the timeline's position just
     before this placement (eval.js positionAfter, at this frame), plus everything the mover's line sent as one new
     incoming chunk. The opponent doesn't move during a line, and time is frozen at the lock.
   - No luck from garbage holes: moves are applied with the garbage queue's tank switched off, so garbage that
     would enter stays incoming (the eval's space term counts it the same); whether a move tops out at the root is
     taken from a normal apply (M.applyMove), with the garbage really entering.
   - Lines: exactly cfg.depth (5) placements, the most every line can make with visible pieces whatever it does with
     hold. The piece in play is always visible; at the end of a line an unseen piece in play or in hold is hidden
     from the eval, and the top-out check of an unseen piece's spawn is ignored.
   - Two passes: width cfg.width on the cfg.screen best moves by their 2-piece score plus the played move; then, for
     a placement graded Inaccuracy or worse, every candidate again at cfg.recheckWidth, with the played move's near
     neighbours and the bigger-attack moves added. The second result is final.
   - Terminal outcomes override the eval: a move that tops out the mover is worth 0, a move that forces a kill
     (killTest) is worth 1. */
'use strict';
const M = require('./moves.js');
const E = require('./eval.js');
const S = require('./stats.js');
const T = require('./timeline.js');
const TT = require('./adapters/ttrm.js');
const CONFIG = require('./config.js');

const VERSION = 1;
const EVAL_CFG = E.withWeights(CONFIG, 'fitted');
const GRADES = ['Best', 'Excellent', 'Good', 'Inaccuracy', 'Mistake', 'Blunder'];
const sum = list => list.reduce((a, b) => a + b, 0);

function gradeOf(loss, c) {
  if (loss <= 1e-12) return 'Best';
  if (loss <= c.excellent) return 'Excellent';
  if (loss <= c.good) return 'Good';
  if (loss <= c.inaccuracy) return 'Inaccuracy';
  if (loss <= c.mistake) return 'Mistake';
  return 'Blunder';
}

// Lichess's published per-move formula, loss as a fraction (0..1).
const accuracyOf = loss => Math.min(100, Math.max(0, 103.1668 * Math.exp(-4.354 * loss) - 3.1669));

// ---- Rounds and positions ----

// Rebuilds round r (0-based): { tl, items: [{ record, cap, position }] } in timeline order.
function prepareRound(json, r) {
  const res = TT.rebuildRound(json, r, { positions: true });
  const k = [0, 0];
  const items = res.timeline.placements.map(record => {
    const cap = res.positions[record.player][k[record.player]++];
    if (!cap) throw new Error(`round ${r + 1} player ${record.player} piece ${record.n}: no captured position`);
    return { record, cap, position: M.makePosition(cap) };
  });
  return { tl: res.timeline, items };
}

// The eval position just before placement i, at its frame: placements 0..i-1, with the last-10-s output counted
// at this frame (positionAfter counts it at placement i-1's frame).
function baseBefore(tl, i, evalCfg = EVAL_CFG) {
  const pos = E.positionAfter(tl, i - 1, evalCfg);
  const frame = tl.placements[i].frame, win = evalCfg.eval.pace.windowFrames;
  const out = [0, 0], pieces = [0, 0];
  for (let j = 0; j < i; j++) {
    const r = tl.placements[j];
    if (r.frame > frame - win) { out[r.player] += r.attack + S.garbageRowsCleared(r); pieces[r.player]++; }
  }
  pos.frame = frame;
  pos.players.forEach((ps, p) => { ps.recentOutput = out[p]; ps.recentPieces = pieces[p]; });
  return pos;
}

// Everything gradePlacement needs for placement i of a prepared round.
function contextAt(prep, i, evalCfg = EVAL_CFG) {
  const { record, cap, position } = prep.items[i];
  return {
    position, base: baseBefore(prep.tl, i, evalCfg), mover: record.player, t: record.t,
    played: { piece: record.piece, cells: record.cells, spin: record.spin },
    boardBefore: record.boardBefore, opp: cap.opp || null
  };
}

// ---- Applying moves and scoring positions ----

// Places `move` with the engine's own lock, with the garbage queue's tank switched off (nothing enters).
// Returns the scratch engine (holding the result) and the lock result.
function applyHeld(position, snap, move) {
  const eng = M.engineFor(position);
  eng.fromSnapshot(snap);
  if (move.fromHold && !eng.hold()) throw new Error('hold is not available in this position');
  M.writeState(eng, move.state);
  const q = eng.garbageQueue, tank = q.tank;
  q.tank = () => [];
  let res;
  try { res = eng.hardDrop(); } finally { q.tank = tank; }
  return { eng, res };
}

// The mover's side of the eval position, from the engine. Unseen pieces are hidden.
function moverSide(sc, eng, board, acc, known) {
  const b = sc.base.players[sc.mover];
  return {
    board,
    queue: eng.garbageQueue.queue.filter(g => g.amount > 0).map(g => ({ lines: g.amount, readyFrame: g.frame + sc.speed, estimated: false })),
    hold: known.holdKnown && eng.held ? TT.letter(eng.held) : null,
    next: [known.inPlayKnown ? TT.letter(eng.falling.symbol) : null],
    b2b: eng.stats.b2b, combo: eng.stats.combo, surge: TT.surgeOf(eng.stats.b2b, sc.position.options),
    attack: b.attack + acc.attack, recentOutput: b.recentOutput + acc.output, recentPieces: b.recentPieces + acc.pieces
  };
}

// Both sides: the opponent gets everything the line sent as one new incoming chunk.
function positionFor(sc, ps, acc) {
  const o = sc.base.players[1 - sc.mover];
  const opp = acc.sent ? Object.assign({}, o, { queue: o.queue.concat([{ lines: acc.sent, readyFrame: sc.base.frame + sc.oppSpeed, estimated: true }]) }) : o;
  return { frame: sc.base.frame, players: sc.mover === 0 ? [ps, opp] : [opp, ps] };
}

const health = (sc, ps) => {
  const v = E.features(ps, sc.base.frame, sc.evalCfg.eval).values;
  return v.space + v.dirtyRows + v.bumpiness;
};

// One child of `node`: `move` placed, scored. known tracks which pieces the player could see:
// pulled = how many pieces of the original queue have come out (into play or hold).
function child(sc, node, move, npos) {
  const { eng, res } = applyHeld(npos, node.snap, move);
  const known = Object.assign({}, node.known);
  if (move.fromHold) {
    if (node.holdEmpty) known.pulled++;   // hold from empty pulls the next queued piece into play
    known.holdKnown = node.known.inPlayKnown;
  }
  known.inPlayKnown = known.pulled < sc.nextcount;   // the piece that spawns after this lock
  known.pulled++;
  const attack = sum(res.rawGarbage), sent = sum(res.garbage);
  const acc = { attack: node.acc.attack + attack, sent: node.acc.sent + sent, output: node.acc.output + attack + res.garbageCleared, pieces: node.acc.pieces + 1 };
  // A top-out at the spawn of a piece the player couldn't see is ignored (the eval scores a full stack anyway).
  const dead = !!res.topout && known.inPlayKnown;
  const board = TT.rowsOf(eng.board.state);
  const depth = node.depth + 1;
  let p = 0, ps = null;
  if (!dead) {
    ps = moverSide(sc, eng, board, acc, known);
    p = E.evaluate(positionFor(sc, ps, acc), sc.evalCfg).p[sc.mover];
  }
  const kid = {
    move, p, dead, acc, known, holdEmpty: !eng.held, attack, sent, lines: res.lines, spin: res.spin || null, depth,
    key: dead ? null : [board.join(''), eng.held, eng.falling.symbol, eng.stats.b2b, eng.stats.combo, eng.garbageQueue.size,
      acc.attack, acc.sent, acc.output, +known.inPlayKnown, +known.holdKnown, known.pulled, depth].join('|')
  };
  if (depth === 1) { kid.board = board; kid.health = ps ? health(sc, ps) : -Infinity; }
  return kid;
}

// Every child of a node (its snapshot must exist). Children depend only on the node's state, so they're cached
// by its key for the rest of this placement (both passes, every candidate).
function expand(sc, node) {
  const cached = node.key ? sc.cache.get(node.key) : null;
  if (cached) return cached.map(t => Object.assign({ parent: node }, t));
  sc.expansions++;
  const npos = Object.assign({}, sc.position, { snapshot: node.snap });
  const mv = M.findMoves(npos);
  let list = node.known.inPlayKnown ? mv.current : [];
  if (mv.hold && (node.holdEmpty ? node.known.pulled < sc.nextcount : node.known.holdKnown)) list = list.concat(mv.hold);
  const kids = list.map(m => Object.assign(child(sc, node, m, npos), { parent: node }));
  if (node.key) sc.cache.set(node.key, kids.map(k => { const t = Object.assign({}, k); delete t.parent; delete t.snap; return t; }));
  return kids;
}

function materialize(sc, c) {
  if (!c.snap) c.snap = applyHeld(sc.position, c.parent.snap, c.move).eng.snapshot();
  return c;
}

// Best first; the same state only once (stable, so ties keep their order).
function dedupe(kids) {
  const seen = new Set();
  return kids.slice().sort((a, b) => b.p - a.p).filter(k => (k.key === null || !seen.has(k.key)) && (k.key === null || seen.add(k.key)));
}

// A root move's value: the best win chance after cfg.depth placements, keeping `width` boards per step.
function lineValue(sc, c, width) {
  if (c.kills) return { v: 1, leaf: c };
  if (c.dead) return { v: 0, leaf: c };
  if (sc.cfg.depth <= 1) return { v: c.p, leaf: c };
  let beam = [materialize(sc, c)];
  for (let d = 2; d <= sc.cfg.depth; d++) {
    const kids = dedupe([].concat(...beam.map(n => expand(sc, n))));
    if (!kids.length) return { v: 0, leaf: beam[0] };
    if (d === sc.cfg.depth) return { v: kids[0].p, leaf: kids[0] };
    beam = kids.filter(k => !k.dead).slice(0, width).map(k => materialize(sc, k));
    if (!beam.length) return { v: 0, leaf: kids[0] };
  }
  throw new Error('unreachable');
}

// ---- The kill test ----

// Would `lines` more incoming garbage, arriving now, top out the opponent whatever they do with their next two
// pieces? Their first placement is at this frame (the new chunk isn't ready yet, but their attack can cancel it);
// their second is garbagespeed frames later (the chunk is ready and enters, up to the cap). Uses only pieces the
// opponent could see. Cached per amount (the opponent's state is fixed for this placement).
function killTest(sc, lines) {
  if (sc.killCache.has(lines)) return sc.killCache.get(lines);
  const opp = sc.opp;
  let kill = false;
  if (opp && !opp.toppedOut) {
    const base = M.makePosition({ spawn: opp.spawn, pre: opp.now, hard: true, options: opp.options, initializer: opp.initializer });
    const F = sc.position.frame, speed = opp.options.garbagespeed;
    const g = base.snapshot.garbage;
    const chunk = { frame: F, amount: lines, size: opp.options.garbageholesize || 1, cid: -1, gameid: -1, confirmed: true };
    const queue = g.queue.map(x => Object.assign({}, x)).concat(lines > 0 ? [chunk] : []);
    const snap1 = Object.assign({}, base.snapshot, { frame: F, garbage: Object.assign({}, g, { queue }) });
    const p1 = Object.assign({}, base, { snapshot: snap1, frame: F, hard: true });
    const first = M.findMoves(p1);
    kill = true;
    outer: for (const m1 of first.current.concat(first.hold || [])) {
      if (M.applyMove(p1, m1).topout) continue;
      const snap2 = M.engineFor(p1).snapshot();
      snap2.frame = F + speed;
      const p2 = Object.assign({}, base, { snapshot: snap2, frame: F + speed, hard: true });
      const second = M.findMoves(p2);
      for (const m2 of second.current.concat(second.hold || [])) {
        if (!M.applyMove(p2, m2).topout) { kill = false; break outer; }
      }
    }
  }
  sc.killCache.set(lines, kill);
  return kill;
}

// ---- Grading one placement ----

const leftCol = m => Math.min(...m.cells.map(c => c[0]));
const isNear = (a, p) => a !== p && a.move.piece === p.move.piece && a.move.fromHold === p.move.fromHold &&
  ((a.move.rot === p.move.rot && Math.abs(a.move.x - p.move.x) === 1) || (a.move.rot !== p.move.rot && Math.abs(leftCol(a.move) - leftCol(p.move)) <= 1));

// The played board is damaged where the near move's isn't (boards right after the placement, no look-ahead).
function damaged(played, near) {
  if (E.dirtyRows(played) > E.dirtyRows(near)) return true;
  const wn = E.wellRows(near);
  if (wn >= 2 && E.wellRows(played) < wn) return true;
  if (E.tsdSlot(near) && !E.tsdSlot(played)) return true;
  return E.quadWell(near) && !E.quadWell(played);
}

const moveOut = m => ({ piece: m.piece, fromHold: m.fromHold, rot: m.rot, x: m.x, y: m.y, spin: m.spin, cells: m.cells });
function lineOf(leaf) {
  const out = [];
  for (let n = leaf; n && n.move; n = n.parent) out.push({ piece: n.move.piece, fromHold: n.move.fromHold, rot: n.move.rot, x: n.move.x, spin: n.move.spin, attack: n.attack });
  return out.reverse();
}

// ctx = { position, base, mover, t, played: { piece, cells, spin }, boardBefore, opp }. opts.grading overrides
// config.js grading (tests use small widths). Returns { state, ... }.
function gradePlacement(ctx, opts = {}) {
  const cfg = opts.grading || CONFIG.grading;
  const evalCfg = opts.evalCfg || EVAL_CFG;
  if (ctx.t < cfg.earlySeconds * 1000) return { state: 'early' };
  const { position, base, mover } = ctx;
  const sc = {
    cfg, evalCfg, position, base, mover, opp: ctx.opp, nextcount: position.options.nextcount,
    speed: position.options.garbagespeed, oppSpeed: ctx.opp ? ctx.opp.options.garbagespeed : position.options.garbagespeed,
    cache: new Map(), killCache: new Map(), expansions: 0
  };
  const pBefore = E.evaluate(base, evalCfg).p[mover];
  const root = {
    snap: position.snapshot, depth: 0, key: null, acc: { attack: 0, sent: 0, output: 0, pieces: 0 },
    known: { inPlayKnown: true, holdKnown: position.hold !== null, pulled: 0 }, holdEmpty: position.hold === null
  };
  const kids = expand(sc, root);
  for (const k of kids) {
    if (M.applyMove(position, k.move).topout) { k.dead = true; k.p = 0; }   // with the garbage really entering
  }
  const want = M.cellKey(ctx.played.cells);
  const played = kids.find(k => k.move.piece === ctx.played.piece && k.move.spin === ctx.played.spin && M.cellKey(k.move.cells) === want);
  if (!played) throw new Error('the played move is not in the move list');
  const playedDirtyAdded = E.dirtyRows(played.board) - E.dirtyRows(ctx.boardBefore);

  const alive = kids.filter(k => !k.dead);
  if (!alive.length) return { state: 'lost', reason: 'every move tops out', pBefore, expansions: sc.expansions };
  if (kids.length === 1 || (alive.length === 1 && alive[0] === played)) return { state: 'forced', pBefore, expansions: sc.expansions };

  // Kill test, only where the opponent would be nearly out of room (cheap pre-check on the timeline's position).
  const o = base.players[1 - mover];
  const oppRoom = 20 - T.stackHeight(o.board) - sum(o.queue.map(q => q.lines));
  for (const k of alive) if (k.sent > 0 && oppRoom - k.sent <= cfg.kill.preSafeRows) k.kills = killTest(sc, k.sent);
  // If the opponent tops out even with no new garbage, no move gets the kill (every move would).
  if (alive.some(k => k.kills) && killTest(sc, 0)) for (const k of alive) k.kills = false;

  // 2-piece score for every move (its best follow-up with the next piece).
  for (const k of kids) {
    if (k.dead) k.v2 = 0;
    else if (k.kills) k.v2 = 1;
    else if (cfg.depth <= 1) k.v2 = k.p;
    else { const g = expand(sc, materialize(sc, k)); k.v2 = g.length ? Math.max(...g.map(x => x.p)) : 0; }
  }
  const top = new Set(kids.slice().sort((a, b) => b.v2 - a.v2).slice(0, cfg.screen));
  const inFirst = k => top.has(k) || k === played || k.kills;

  const runPass = (list, width) => {
    const vals = new Map();
    for (const c of list) vals.set(c, lineValue(sc, c, width));
    let best = -1, bestKid = null;
    for (const c of list) if (vals.get(c).v > best) { best = vals.get(c).v; bestKid = c; }
    if (vals.get(played).v === best) bestKid = played;
    return { list, vals, best, bestKid, loss: best - vals.get(played).v, width };
  };
  let pass = runPass(kids.filter(inFirst), cfg.width);
  let firstPass = null;
  if (pass.loss > cfg.cutoffs.good) {
    firstPass = { loss: pass.loss, grade: gradeOf(pass.loss, cfg.cutoffs) };
    const inSecond = k => inFirst(k) || isNear(k, played) || k.attack >= played.attack + cfg.missedAttack.lines;
    pass = runPass(kids.filter(inSecond), cfg.recheckWidth);
  }
  const { vals, best, bestKid, loss } = pass;
  const v = c => vals.get(c).v;
  const summary = c => ({ move: moveOut(c.move), value: v(c), attack: c.attack, sent: c.sent, lines: c.lines, spin: c.spin,
    topout: c.dead, kills: !!c.kills, line: lineOf(vals.get(c).leaf) });
  const common = { pBefore, width: pass.width, searched: pass.list.length, expansions: sc.expansions, firstPass,
    played: summary(played), best: summary(bestKid), playedDirtyAdded };
  if (best < cfg.lostBelow) return Object.assign({ state: 'lost', reason: 'best move under the lost threshold' }, common);

  const grade = gradeOf(loss, cfg.cutoffs);
  const labels = [];
  if (kids.some(k => k.kills) && !played.kills) labels.push({ kind: 'missedKill' });
  if (loss > cfg.cutoffs.inaccuracy) {
    const near = pass.list.filter(k => isNear(k, played) && best - v(k) <= cfg.misdrop.nearLoss && v(k) - v(played) >= cfg.misdrop.gap && damaged(played.board, k.board));
    if (near.length) {
      const n = near.reduce((a, b) => (v(b) > v(a) ? b : a));
      labels.push({ kind: 'likelyMisdrop', near: moveOut(n.move), value: v(n) });
    }
  }
  if (loss > cfg.cutoffs.good) {
    const more = pass.list.filter(k => k.attack >= played.attack + cfg.missedAttack.lines && k.health >= played.health && v(k) - v(played) >= cfg.cutoffs.good);
    if (more.length) {
      const a = more.reduce((x, y) => (v(y) > v(x) ? y : x));
      labels.push({ kind: 'missedAttack', lines: a.attack - played.attack, move: moveOut(a.move) });
    }
  }
  if (loss <= cfg.great.within && pass.list.length > 1 && pass.list.every(k => k === played || v(k) <= best - cfg.great.gap)) labels.push({ kind: 'great' });
  return Object.assign({ state: 'graded', loss, grade, accuracy: accuracyOf(loss), labels }, common);
}

// Placement i of a prepared round, with its position in the round.
function gradeAt(prep, i, opts = {}) {
  const { record } = prep.items[i];
  const head = { i, player: record.player, n: record.n, t: record.t };
  const cfg = opts.grading || CONFIG.grading;
  if (record.t < cfg.earlySeconds * 1000) return Object.assign(head, { state: 'early' });
  return Object.assign(head, gradePlacement(contextAt(prep, i, opts.evalCfg || EVAL_CFG), opts));
}

// ---- Per player ----

// Opener numbers (never graded): time of the 14th placement, PPS over those 14, attack and sent by piece 14.
function openerOf(tl, player) {
  const recs = tl.placements.filter(r => r.player === player).slice(0, 14);
  if (recs.length < 14) return null;
  const seconds = recs[13].t / 1000;
  return { seconds, pps: seconds > 0 ? 14 / seconds : null, attack: sum(recs.map(r => r.attack)), sent: sum(recs.map(r => r.sent)) };
}

// Accuracy, grade and label counts per player from one round's placement results.
function summarize(tl, results) {
  return [0, 1].map(p => {
    const mine = results.filter(r => r && r.player === p);
    const graded = mine.filter(r => r.state === 'graded');
    const grades = Object.fromEntries(GRADES.map(g => [g, graded.filter(r => r.grade === g).length]));
    const labels = {};
    for (const r of graded) for (const l of r.labels) labels[l.kind] = (labels[l.kind] || 0) + 1;
    const states = {};
    for (const r of mine) states[r.state] = (states[r.state] || 0) + 1;
    return {
      player: p, graded: graded.length, states, grades, labels,
      accuracy: graded.length ? sum(graded.map(r => r.accuracy)) / graded.length : null,
      meanLoss: graded.length ? sum(graded.map(r => r.loss)) / graded.length : null,
      opener: openerOf(tl, p)
    };
  });
}

// Every placement of round r (0-based), in one process. opts.only = a Set of placement indices to grade (others
// are 'skipped'). For many placements use grade-pool.js, which gives the same results.
function gradeRound(json, r, opts = {}) {
  const prep = prepareRound(json, r);
  const results = prep.items.map((it, i) => (opts.only && !opts.only.has(i)
    ? { i, player: it.record.player, n: it.record.n, t: it.record.t, state: 'skipped' }
    : gradeAt(prep, i, opts)));
  return { version: VERSION, round: r + 1, settings: opts.grading || CONFIG.grading, placements: results, players: summarize(prep.tl, results) };
}

module.exports = {
  VERSION, GRADES, EVAL_CFG, gradeOf, accuracyOf, prepareRound, baseBefore, contextAt, applyHeld, gradePlacement, gradeAt,
  killTest, summarize, openerOf, gradeRound, damaged, isNear
};
