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
     (killTest) is worth 1.

   Switches in config.js grading. The default is
   twoJudges at depth 1 (chosen by the one-time test); config.js gradingOld is the grader before the fix:
   - plausible > 0 (L): the strong-player model (policy.js, config.js policy) keeps, at the root and at every
     look-ahead step, only the fewest moves whose probabilities add up to `plausible`; the played move and killing
     moves are always kept at the root. The suggestion is the best of those by the eval, as before.
   - opponentActs (S1): time moves on at the mover's own pace during a line (framesPerPiece); the opponent's attack
     over that time (their rate over the last 10 s) first cancels what the line has sent; the mover's garbage that
     was ready by the line's previous placement has entered and can't be cancelled (still scored as incoming).
   - noNonTSpin (S2): no non-T spins after the first placement, unless the player made a non-T spin clear earlier
     in the match.
   - depth (S3): placements per line, as before. With plausible on and depth 1 or 2 this is L-short.
   - twoJudges: the full model and the eval must both prefer a move: only moves the model rates at least as likely
     as the played move are valued (at cfg.depth). Qualifying moves are those with a higher value than the played
     move; among the qualifying moves within cutoffs.excellent (0.02) of the best value, the one the model rates
     highest is the suggestion, and loss = its value - the played move's. None qualifies: the played move is Best.
     Its playedRank is the full model's own rank of the played move among all live moves (doesn't depend on values);
     the old rank (moves ahead on both judges) is kept as bothRank/bothTies ("no complaint rate"). */
'use strict';
const M = require('./moves.js');
const E = require('./eval.js');
const S = require('./stats.js');
const T = require('./timeline.js');
const TT = require('./adapters/ttrm.js');
const CONFIG = require('./config.js');
const PO = require('./policy.js');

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
  return { tl: res.timeline, items, json, r };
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

// The mover's time per piece and the opponent's attack per frame over the last 10 s before placement i (S1).
function paceAt(tl, i) {
  const rec = tl.placements[i], win = 600;
  let mine = 0, oppAttack = 0;
  for (let j = 0; j < i; j++) {
    const r = tl.placements[j];
    if (r.frame <= rec.frame - win) continue;
    if (r.player === rec.player) mine++; else oppAttack += r.attack;
  }
  return { framesPerPiece: Math.min(120, win / Math.max(1, mine)), oppAttackPerFrame: oppAttack / win };
}

const isNonTSpinClear = r => r.spin && r.piece !== 'T' && r.lines > 0;
// Per replay: for each round, whether each player made a non-T spin clear in it (filled lazily, earlier rounds only).
const nonTSpinRounds = new WeakMap();
// Did the mover make a non-T spin clear before placement i: earlier in this round or in an earlier round (S2)?
function nonTSpinBefore(prep, i) {
  const rec = prep.tl.placements[i];
  for (let j = 0; j < i; j++) { const r = prep.tl.placements[j]; if (r.player === rec.player && isNonTSpinClear(r)) return true; }
  if (!prep.json) return false;
  let cache = nonTSpinRounds.get(prep.json);
  if (!cache) { cache = []; nonTSpinRounds.set(prep.json, cache); }
  for (let k = 0; k < prep.r; k++) {
    if (!cache[k]) {
      const t = TT.rebuildRound(prep.json, k).timeline;
      cache[k] = [0, 1].map(p => t.placements.some(r => r.player === p && isNonTSpinClear(r)));
    }
    if (cache[k][rec.player]) return true;
  }
  return false;
}

// Everything gradePlacement needs for placement i of a prepared round.
function contextAt(prep, i, evalCfg = EVAL_CFG, opts = {}) {
  const { record, cap, position } = prep.items[i];
  const cfg = opts.grading || CONFIG.grading;
  return {
    position, base: baseBefore(prep.tl, i, evalCfg), mover: record.player, t: record.t,
    played: { piece: record.piece, cells: record.cells, spin: record.spin },
    boardBefore: record.boardBefore, opp: cap.opp || null,
    pace: paceAt(prep.tl, i),
    nonTSpinBefore: cfg.noNonTSpin ? nonTSpinBefore(prep, i) : false
  };
}

// ---- Applying moves and scoring positions ----

// Places `move` with the engine's own lock, with the garbage queue's tank switched off (nothing enters).
// S1: chunks ready by frame `enteredBy` have entered: they're taken out of the queue first (so this move can't
// cancel them) and counted in `dropped`. Returns the scratch engine (holding the result), the lock result, dropped.
function applyHeld(position, snap, move, enteredBy = null, speed = 0) {
  const eng = M.engineFor(position);
  eng.fromSnapshot(snap);
  if (move.fromHold && !eng.hold()) throw new Error('hold is not available in this position');
  M.writeState(eng, move.state);
  const q = eng.garbageQueue, tank = q.tank;
  let dropped = 0;
  if (enteredBy !== null) {
    q.queue = q.queue.filter(g => { if (g.frame + speed <= enteredBy) { dropped += g.amount; return false; } return true; });
  }
  q.tank = () => [];
  let res;
  try { res = eng.hardDrop(); } finally { q.tank = tank; }
  return { eng, res, dropped };
}

// S1: placement `depth` of a line (1 = the move itself) is made at base frame + (depth - 1) * framesPerPiece;
// garbage ready by the previous placement has entered.
const enteredByFor = (sc, depth) => (sc.oppActs && depth >= 2 ? sc.base.frame + (depth - 2) * sc.fpp : null);

// The mover's side of the eval position, from the engine. Unseen pieces are hidden.
function moverSide(sc, eng, board, acc, known, entered = 0) {
  const b = sc.base.players[sc.mover];
  const queue = eng.garbageQueue.queue.filter(g => g.amount > 0).map(g => ({ lines: g.amount, readyFrame: g.frame + sc.speed, estimated: false }));
  if (entered > 0) queue.unshift({ lines: entered, readyFrame: sc.base.frame, estimated: false });   // entered, still scored as incoming
  return {
    board,
    queue,
    hold: known.holdKnown && eng.held ? TT.letter(eng.held) : null,
    next: [known.inPlayKnown ? TT.letter(eng.falling.symbol) : null],
    b2b: eng.stats.b2b, combo: eng.stats.combo, surge: TT.surgeOf(eng.stats.b2b, sc.position.options),
    attack: b.attack + acc.attack, recentOutput: b.recentOutput + acc.output, recentPieces: b.recentPieces + acc.pieces
  };
}

// Both sides: the opponent gets everything the line sent as one new incoming chunk.
// S1: what the opponent's attack over the line's time (placement acc.pieces) cancels of what the line sent.
const oppCancel = (sc, acc) => (sc.oppActs ? sc.oppRate * Math.max(0, acc.pieces - 1) * sc.fpp : 0);
function positionFor(sc, ps, acc) {
  const o = sc.base.players[1 - sc.mover];
  const sent = Math.max(0, acc.sent - oppCancel(sc, acc));
  const opp = sent > 0 ? Object.assign({}, o, { queue: o.queue.concat([{ lines: sent, readyFrame: sc.base.frame + sc.oppSpeed, estimated: true }]) }) : o;
  return { frame: sc.base.frame, players: sc.mover === 0 ? [ps, opp] : [opp, ps] };
}

const health = (sc, ps) => {
  const v = E.features(ps, sc.base.frame, sc.evalCfg.eval).values;
  return v.space + v.dirtyRows + v.bumpiness;
};

// One child of `node`: `move` placed, scored. known tracks which pieces the player could see:
// pulled = how many pieces of the original queue have come out (into play or hold).
function child(sc, node, move, npos) {
  const { eng, res, dropped } = applyHeld(npos, node.snap, move, enteredByFor(sc, node.depth + 1), sc.speed);
  const entered = (node.entered || 0) + dropped;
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
    ps = moverSide(sc, eng, board, acc, known, entered);
    p = E.evaluate(positionFor(sc, ps, acc), sc.evalCfg).p[sc.mover];
  }
  const kid = {
    move, p, dead, acc, known, holdEmpty: !eng.held, attack, sent, lines: res.lines, spin: res.spin || null, depth, entered,
    key: dead ? null : [board.join(''), eng.held, eng.falling.symbol, eng.stats.b2b, eng.stats.combo, eng.garbageQueue.size,
      acc.attack, acc.sent, acc.output, +known.inPlayKnown, +known.holdKnown, known.pulled, depth, entered].join('|')
  };
  if (depth === 1) { kid.board = board; kid.health = ps ? health(sc, ps) : -Infinity; }
  // The model's features (policy.js): from this move's result, against the board it was placed on.
  if (sc.features && !dead) {
    kid.meas = PO.measures(board, eng.stats.b2b);
    const x = PO.featuresOf(node.meas, { board, meas: kid.meas, incoming: sum(ps.queue.map(g => g.lines)), attack, sent, lines: res.lines,
      piece: move.piece, spin: move.spin, fromHold: move.fromHold, cells: move.cells, combo: eng.stats.combo, p });
    if (depth === 1) kid.feat = x;
    kid.pol = sc.policy ? PO.score(sc.policy.oneply, x) : 0;
  }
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
  if (sc.noNonTSpin && node.depth >= 1) list = list.filter(m => !(m.piece !== 'T' && m.spin));
  const kids = list.map(m => Object.assign(child(sc, node, m, npos), { parent: node }));
  if (node.key) sc.cache.set(node.key, kids.map(k => { const t = Object.assign({}, k); delete t.parent; delete t.snap; return t; }));
  return kids;
}

function materialize(sc, c) {
  if (!c.snap) c.snap = applyHeld(sc.position, c.parent.snap, c.move, enteredByFor(sc, c.depth), sc.speed).eng.snapshot();
  return c;
}

// Best first; the same state only once (stable, so ties keep their order).
function dedupe(kids) {
  const seen = new Set();
  return kids.slice().sort((a, b) => b.p - a.p).filter(k => (k.key === null || !seen.has(k.key)) && (k.key === null || seen.add(k.key)));
}

// L: a node's children that the model finds plausible (dead ones aren't scored; if every child is dead, all of them).
function plausibleKids(sc, kids) {
  if (!sc.plausible) return kids;
  const alive = kids.filter(k => !k.dead);
  if (!alive.length) return kids;
  return PO.plausible(alive.map(k => k.pol), sc.plausible).map(i => alive[i]);
}

// A root move's value: the best win chance after cfg.depth placements, keeping `width` boards per step.
function lineValue(sc, c, width) {
  if (c.kills) return { v: 1, leaf: c };
  if (c.dead) return { v: 0, leaf: c };
  if (sc.cfg.depth <= 1) return { v: c.p, leaf: c };
  let beam = [materialize(sc, c)];
  for (let d = 2; d <= sc.cfg.depth; d++) {
    const kids = dedupe([].concat(...beam.map(n => plausibleKids(sc, expand(sc, n)))));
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
  for (let n = leaf; n && n.move; n = n.parent) out.push({ piece: n.move.piece, fromHold: n.move.fromHold, rot: n.move.rot, x: n.move.x, spin: n.move.spin, attack: n.attack, lines: n.lines });
  return out.reverse();
}

// The root of one placement: the scope, every move with its own result (topping out with the garbage really
// entering), the played move, and, unless the position is lost or forced, the kill test and every move's 2-piece
// score. Shared by gradePlacement and the model's features (fit-policy.js, with opts.features).
function rootOf(ctx, opts = {}) {
  const cfg = opts.grading || CONFIG.grading;
  const evalCfg = opts.evalCfg || EVAL_CFG;
  const { position, base, mover } = ctx;
  const plausibleOn = cfg.plausible > 0;
  const modelOn = plausibleOn || !!cfg.twoJudges;
  const policy = modelOn ? (opts.policy || CONFIG.policy) : null;
  if (modelOn && !policy) throw new Error('grading.plausible and grading.twoJudges need a fitted model (config.js policy)');
  const pace = ctx.pace || { framesPerPiece: 60, oppAttackPerFrame: 0 };
  const sc = {
    cfg, evalCfg, position, base, mover, opp: ctx.opp, nextcount: position.options.nextcount,
    speed: position.options.garbagespeed, oppSpeed: ctx.opp ? ctx.opp.options.garbagespeed : position.options.garbagespeed,
    cache: new Map(), killCache: new Map(), expansions: 0,
    features: modelOn || !!opts.features, policy, twoJudges: !!cfg.twoJudges, plausible: plausibleOn ? cfg.plausible : 0,
    oppActs: !!cfg.opponentActs, fpp: pace.framesPerPiece, oppRate: pace.oppAttackPerFrame,
    noNonTSpin: !!cfg.noNonTSpin && !ctx.nonTSpinBefore
  };
  const pBefore = E.evaluate(base, evalCfg).p[mover];
  const root = {
    snap: position.snapshot, depth: 0, key: null, acc: { attack: 0, sent: 0, output: 0, pieces: 0 }, entered: 0,
    known: { inPlayKnown: true, holdKnown: position.hold !== null, pulled: 0 }, holdEmpty: position.hold === null
  };
  if (sc.features) {
    const eng = M.engineFor(position);
    eng.fromSnapshot(position.snapshot);
    root.meas = PO.measures(TT.rowsOf(eng.board.state), eng.stats.b2b);
  }
  const kids = expand(sc, root);
  for (const k of kids) {
    if (M.applyMove(position, k.move).topout) { k.dead = true; k.p = 0; }   // with the garbage really entering
  }
  const want = M.cellKey(ctx.played.cells);
  const played = kids.find(k => k.move.piece === ctx.played.piece && k.move.spin === ctx.played.spin && M.cellKey(k.move.cells) === want);
  if (!played) throw new Error('the played move is not in the move list');
  const alive = kids.filter(k => !k.dead);
  const out = { sc, cfg, evalCfg, pBefore, kids, played, alive, state: null };
  if (!alive.length) { out.state = 'lost'; return out; }
  if (kids.length === 1 || (alive.length === 1 && alive[0] === played)) { out.state = 'forced'; return out; }

  // Kill test, only where the opponent would be nearly out of room (cheap pre-check on the timeline's position).
  const o = base.players[1 - mover];
  const oppRoom = 20 - T.stackHeight(o.board) - sum(o.queue.map(q => q.lines));
  for (const k of alive) if (k.sent > 0 && oppRoom - k.sent <= cfg.kill.preSafeRows) k.kills = killTest(sc, k.sent);
  // If the opponent tops out even with no new garbage, no move gets the kill (every move would).
  if (alive.some(k => k.kills) && killTest(sc, 0)) for (const k of alive) k.kills = false;

  // 2-piece score for every move (its best follow-up with the next piece, over every child: never pruned).
  for (const k of kids) {
    if (k.dead) k.v2 = 0;
    else if (k.kills) k.v2 = 1;
    else if (cfg.depth <= 1 && !sc.features) k.v2 = k.p;   // the model's features need the real 2-piece score
    else { const g = expand(sc, materialize(sc, k)); k.v2 = g.length ? Math.max(...g.map(x => x.p)) : 0; }
  }
  // L: the full model's score for every live move of the piece in play (features plus the 2-piece score).
  if (policy) for (const k of alive) k.full = PO.score(policy.full, k.feat.concat([PO.logit(k.v2)]));
  return out;
}

// ctx = { position, base, mover, t, played: { piece, cells, spin }, boardBefore, opp, pace, nonTSpinBefore }.
// opts.grading overrides config.js grading (tests use small widths); opts.policy overrides config.js policy.
// Returns { state, ... }.
function gradePlacement(ctx, opts = {}) {
  const cfg = opts.grading || CONFIG.grading;
  if (ctx.t < cfg.earlySeconds * 1000) return { state: 'early' };
  const R = rootOf(ctx, opts);
  const { sc, pBefore, kids, played, alive } = R;
  if (R.state === 'lost') return { state: 'lost', reason: 'every move tops out', pBefore, expansions: sc.expansions };
  if (R.state === 'forced') return { state: 'forced', pBefore, expansions: sc.expansions };
  const dirtyAdded = k => E.dirtyRows(k.board) - E.dirtyRows(ctx.boardBefore);
  const playedDirtyAdded = dirtyAdded(played);

  // The moves the method considers: the screen (best by 2-piece score), or for L the model's plausible moves.
  // Two judges: the moves the model rates at least as likely as the played move.
  const modelOrder = k => (k.full === undefined ? -Infinity : k.full);
  const considered = sc.twoJudges
    ? new Set(alive.filter(k => played.dead || k.full >= played.full - 1e-12))
    : sc.plausible
      ? new Set(PO.plausible(alive.map(k => k.full), sc.plausible).map(i => alive[i]))
      : new Set(kids.slice().sort((a, b) => b.v2 - a.v2).slice(0, cfg.screen));
  const inFirst = k => considered.has(k) || k === played || k.kills;

  const runPass = (list, width) => {
    const vals = new Map();
    for (const c of list) vals.set(c, lineValue(sc, c, width));
    let best = -1, bestKid = null;
    for (const c of list) if (vals.get(c).v > best) { best = vals.get(c).v; bestKid = c; }
    if (vals.get(played).v === best) bestKid = played;
    if (sc.twoJudges) {
      // Near-ties on value (within the Excellent cutoff) go to the move the model rates highest.
      const pv = vals.get(played).v;
      const near = list.filter(c => c !== played && vals.get(c).v > pv + 1e-12 && vals.get(c).v >= best - cfg.cutoffs.excellent - 1e-12);
      bestKid = played;
      for (const c of near) if (bestKid === played || modelOrder(c) > modelOrder(bestKid)) bestKid = c;
      return { list, vals, best, bestKid, loss: vals.get(bestKid).v - pv, width };
    }
    return { list, vals, best, bestKid, loss: best - vals.get(played).v, width };
  };
  let pass = runPass(kids.filter(inFirst), cfg.width);
  let firstPass = null;
  if (pass.loss > cfg.cutoffs.good) {
    firstPass = { loss: pass.loss, grade: gradeOf(pass.loss, cfg.cutoffs) };
    // L keeps to the plausible moves; otherwise the near neighbours and bigger-attack moves join (for the labels).
    const inSecond = sc.plausible || sc.twoJudges ? inFirst : k => inFirst(k) || isNear(k, played) || k.attack >= played.attack + cfg.missedAttack.lines;
    pass = runPass(kids.filter(inSecond), cfg.recheckWidth);
  }
  const { vals, best, bestKid, loss } = pass;
  const v = c => vals.get(c).v;

  // The method's own rank of the played move: by value among the moves it
  // searched, if it would have searched the played move anyway; otherwise after all of them, then by its own order
  // (2-piece score, or for L the model's probability) among the moves it didn't search. playedRank counts only the
  // moves strictly ahead; playedTies the other moves level with it (measures break ties at random: see
  // compare-graders.js topCredit).
  const others = pass.list.filter(k => k !== played);
  const order = k => (sc.plausible || sc.twoJudges ? modelOrder(k) : k.v2);
  const inList = considered.has(played) || played.kills;
  const rest = inList ? others : kids.filter(k => k !== played && !pass.list.includes(k));
  const key = inList ? v : order;
  let playedRank = (inList ? 1 : 1 + others.length) + rest.filter(k => key(k) > key(played) + 1e-12).length;
  let playedTies = rest.filter(k => Math.abs(key(k) - key(played)) <= 1e-12).length;
  let both = null;
  if (sc.twoJudges) {
    // Move match without knowing the played move: the full model's own rank among all live moves.
    both = { bothRank: playedRank, bothTies: playedTies };
    const pk = modelOrder(played), other = kids.filter(k => k !== played);
    playedRank = 1 + other.filter(k => modelOrder(k) > pk + 1e-12).length;
    playedTies = other.filter(k => Math.abs(modelOrder(k) - pk) <= 1e-12).length;
  }
  const cleanNear = (c, d) => dirtyAdded(c) > 0 && pass.list.some(k => k !== c && !k.dead && dirtyAdded(k) <= 0 && v(k) >= v(c) - d - 1e-12);
  const dirty = { best: dirtyAdded(bestKid), bestCleanNear02: cleanNear(bestKid, 0.02), bestCleanNear05: cleanNear(bestKid, 0.05),
    played: playedDirtyAdded, playedCleanNear02: cleanNear(played, 0.02) };

  const summary = c => ({ move: moveOut(c.move), value: v(c), attack: c.attack, sent: c.sent, lines: c.lines, spin: c.spin,
    topout: c.dead, kills: !!c.kills, line: lineOf(vals.get(c).leaf) });
  const common = { pBefore, width: pass.width, searched: pass.list.length, expansions: sc.expansions, firstPass,
    played: summary(played), best: summary(bestKid), playedDirtyAdded, playedRank, playedTies, dirty };
  if (sc.plausible) common.plausible = considered.size;
  if (both) Object.assign(common, both);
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
  return Object.assign(head, gradePlacement(contextAt(prep, i, opts.evalCfg || EVAL_CFG, opts), opts));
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
  VERSION, GRADES, EVAL_CFG, gradeOf, accuracyOf, prepareRound, baseBefore, contextAt, paceAt, nonTSpinBefore, applyHeld, rootOf,
  gradePlacement, gradeAt, killTest, summarize, openerOf, gradeRound, damaged, isNear, oppCancel, positionFor
};
