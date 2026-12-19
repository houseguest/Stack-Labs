/* Stack Lab evaluator: the data model every source turns into (Stack lab games now, TETR.IO replays later).
   A MatchTimeline is both players' placements merged in time order, plus garbage events.
   No DOM and no engine code, so any adapter, tool or test can use it.

   Conventions (the same as engine.js):
   - Board 10 x 40, y grows downward, visible rows 20..39. x, y = top-left of the piece's SRS box
     (engine.js ROT); cells = the piece's 4 cells as absolute [x, y].
   - Boards are at least 22 strings (rows 18..39), top row first: '.' empty, a piece letter or 'G' filled.
   - b2b: -1 = no chain, 0 = after the first difficult clear, n = the n-th back-to-back in a row.
     combo: -1 = no combo, 0 = the first clear, n = the n-th clear in a row after that.
   - null means "this source doesn't have it" (for example surge in Stack lab).

   PlacementRecord, one per piece placed:
   {
     round, player, n,          // player = 0 | 1 (index into timeline.players); n = that player's piece number, from 1
     t, frame,                  // ms since the round started; frame = floor(t * 60 / 1000)
     piece, rot, x, y, cells,   // rot '0' | 'R' | '2' | 'L'
     hold, next,                // piece in hold AFTER this placement (or null); the next pieces, next[0] comes next
     spin, allSpin, lines,      // spin null | 'full' | 'mini'; allSpin = a spin by a piece other than T
     clearType, allClear,       // see CLEAR_TYPES; allClear is its own flag because it always comes with a clear type
     attack, sent, cancelled,   // attack made; the part sent after cancelling; pending lines it cancelled
     garbageIn,                 // garbage rows that entered after this placement
     b2b, combo, surge,         // state after the placement; surge = the charge held, before the garbage multiplier
     surgeReleased,             // surge this placement released (after the multiplier, before cancelling), 0 if none
     boardBefore,               // before the piece lands
     boardAfter,                // after line clears AND after the garbageIn rows entered
     pendingBefore,             // [{ lines, readyFrame }], oldest first, before this placement cancels any
     opp                        // { height, pending, b2b, surge }: the opponent just before this placement
   }
   GarbageEvent, one per placement that sent garbage: { t, frame, from, to, lines, readyFrame }
   MatchTimeline: { version, source, round, rules, players: [{ name, startBoard, end }], winner, placements, garbage }
     winner = 0 | 1 | null (unknown or draw). placements and garbage are ordered by t.
     end = { frame, t, reason } when that player's game ended, or null if the source doesn't know.
       reason = 'winner' | 'topout' (own stack) | 'garbage' (pushed out by garbage) | 'disconnect' | null.

   Version 1 timelines (before end and surgeReleased) still validate; both read as null. Use endOf() to get
   a player's end: it falls back to their last placement when end is null. */
(function (root) {
  'use strict';

  const VERSION = 2;
  const VERSIONS = [1, 2];
  const BOARD_ROWS = 22;
  const CLEAR_TYPES = ['single', 'double', 'triple', 'quad', 'tss', 'tsd', 'tst', 'tsms', 'tsmd'];
  const END_REASONS = ['winner', 'topout', 'garbage', 'disconnect', null];
  const FIELDS = ['round', 'player', 'n', 't', 'frame', 'piece', 'rot', 'x', 'y', 'cells', 'hold', 'next',
    'spin', 'allSpin', 'lines', 'clearType', 'allClear', 'attack', 'sent', 'cancelled', 'garbageIn',
    'b2b', 'combo', 'surge', 'surgeReleased', 'boardBefore', 'boardAfter', 'pendingBefore', 'opp'];
  const NEW_IN_V2 = ['surgeReleased'];
  const ROTS = ['0', 'R', '2', 'L'];

  const msToFrame = t => Math.floor(t * 60 / 1000);

  // null when nothing was cleared: a T-spin with no lines has spin 'full' but clearType null.
  function clearTypeOf(spin, lines) {
    if (!lines) return null;
    if (spin === 'full') return ['tss', 'tsd', 'tst'][lines - 1] || null;
    if (spin === 'mini') return ['tsms', 'tsmd'][lines - 1] || null;
    return ['single', 'double', 'triple', 'quad'][lines - 1] || null;
  }

  // Rows from the bottom up to the highest filled cell (0 for an empty board).
  function stackHeight(rows) {
    const top = rows.findIndex(r => /[^.]/.test(r));
    return top < 0 ? 0 : rows.length - top;
  }

  // Merge two lists of records (each already in time order) by t. Each list keeps its own order,
  // and at the same t the record from `a` comes first.
  function mergeByTime(a, b) {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (j >= b.length || (i < a.length && a[i].t <= b[j].t)) out.push(a[i++]);
      else out.push(b[j++]);
    }
    return out;
  }

  const isInt = v => Number.isInteger(v);
  const isCount = v => Number.isInteger(v) && v >= 0;
  const isPiece = v => typeof v === 'string' && /^[IJLOSTZ]$/.test(v);
  const isBoard = rows => Array.isArray(rows) && rows.length >= BOARD_ROWS && rows.every(r => typeof r === 'string' && /^[.IJLOSTZG]{10}$/.test(r));

  // Returns a list of problems with one PlacementRecord (empty if it's fine).
  // version = the timeline's version: version 1 records may lack the fields added in version 2.
  function validateRecord(r, version = VERSION) {
    if (!r || typeof r !== 'object') return ['not an object'];
    const required = version === 1 ? FIELDS.filter(f => !NEW_IN_V2.includes(f)) : FIELDS;
    const bad = required.filter(f => !(f in r)).map(f => `missing ${f}`);
    if (bad.length) return bad;
    const check = (ok, msg) => { if (!ok) bad.push(msg); };
    check(r.player === 0 || r.player === 1, 'player must be 0 or 1');
    check(isInt(r.n) && r.n >= 1, 'n must be an integer from 1');
    check(typeof r.t === 'number' && r.t >= 0, 't must be a number >= 0');
    check(isCount(r.frame), 'frame must be an integer >= 0');
    check(isPiece(r.piece), 'piece must be one of IJLOSTZ');
    check(ROTS.includes(r.rot), "rot must be '0', 'R', '2' or 'L'");
    check(isInt(r.x) && isInt(r.y), 'x and y must be integers');
    check(Array.isArray(r.cells) && r.cells.length === 4 && r.cells.every(c => Array.isArray(c) && c.length === 2 && isInt(c[0]) && isInt(c[1])), 'cells must be 4 [x, y] pairs');
    check(r.hold === null || isPiece(r.hold), 'hold must be a piece or null');
    check(Array.isArray(r.next) && r.next.every(isPiece), 'next must be a list of pieces');
    check(r.spin === null || r.spin === 'full' || r.spin === 'mini', "spin must be null, 'full' or 'mini'");
    check(typeof r.allSpin === 'boolean', 'allSpin must be true or false');
    check(isCount(r.lines) && r.lines <= 4, 'lines must be 0-4');
    check(r.clearType === null || CLEAR_TYPES.includes(r.clearType), 'clearType must be null or one of ' + CLEAR_TYPES.join(', '));
    check(r.lines > 0 || r.clearType === null, 'clearType must be null when no lines were cleared');
    check(typeof r.allClear === 'boolean' && (!r.allClear || r.lines > 0), 'allClear must be true or false, and true only with a line clear');
    for (const f of ['attack', 'sent', 'cancelled', 'garbageIn']) check(isCount(r[f]), `${f} must be an integer >= 0`);
    check(!(r.sent > r.attack), 'sent can be at most attack');
    check(isInt(r.b2b) && r.b2b >= -1, 'b2b must be an integer >= -1');
    check(isInt(r.combo) && r.combo >= -1, 'combo must be an integer >= -1');
    check(r.surge === null || isCount(r.surge), 'surge must be null or an integer >= 0');
    check(r.surgeReleased == null || isCount(r.surgeReleased), 'surgeReleased must be null or an integer >= 0');
    for (const f of ['boardBefore', 'boardAfter']) check(isBoard(r[f]), `${f} must be at least ${BOARD_ROWS} rows of 10 cells`);
    const queueOk = Array.isArray(r.pendingBefore) && r.pendingBefore.every(g => g && isInt(g.lines) && g.lines > 0 && isCount(g.readyFrame));
    check(queueOk, 'pendingBefore must be a list of { lines > 0, readyFrame }');
    if (queueOk) check(r.cancelled <= r.pendingBefore.reduce((s, g) => s + g.lines, 0), 'cancelled can be at most the pending lines');
    const o = r.opp;
    check(!!o && isCount(o.height) && isCount(o.pending) && isInt(o.b2b) && o.b2b >= -1 && (o.surge === null || isCount(o.surge)),
      'opp must be { height, pending, b2b, surge }');
    return bad;
  }

  // Returns a list of problems with a MatchTimeline (empty if it's fine).
  function validateTimeline(tl) {
    if (!tl || typeof tl !== 'object') return ['not an object'];
    const bad = [];
    const check = (ok, msg) => { if (!ok) bad.push(msg); };
    check(VERSIONS.includes(tl.version), `version must be one of ${VERSIONS.join(', ')}`);
    const playersOk = Array.isArray(tl.players) && tl.players.length === 2 && tl.players.every(p => p && typeof p.name === 'string' && isBoard(p.startBoard));
    check(playersOk, 'players must be two { name, startBoard, end }');
    if (playersOk) {
      tl.players.forEach((p, i) => {
        if (tl.version === 1 && !('end' in p)) return;
        const e = p.end;
        check('end' in p, `player ${i}: missing end`);
        check(e === null || e === undefined || (isCount(e.frame) && typeof e.t === 'number' && e.t >= 0 && END_REASONS.includes(e.reason)),
          `player ${i}: end must be null or { frame, t, reason } with reason one of ${END_REASONS.join(', ')}`);
      });
    }
    check(tl.winner === 0 || tl.winner === 1 || tl.winner === null, 'winner must be 0, 1 or null');
    if (!Array.isArray(tl.placements) || !Array.isArray(tl.garbage)) return bad.concat('placements and garbage must be lists');
    const lastN = [0, 0];
    tl.placements.forEach((r, i) => {
      for (const p of validateRecord(r, tl.version)) bad.push(`placement ${i}: ${p}`);
      if (i > 0 && r.t < tl.placements[i - 1].t) bad.push(`placement ${i}: out of time order`);
      if (r.round !== tl.round) bad.push(`placement ${i}: round ${r.round} is not the timeline's round ${tl.round}`);
      if (r.player === 0 || r.player === 1) {
        if (r.n !== lastN[r.player] + 1) bad.push(`placement ${i}: player ${r.player} piece ${r.n} should be ${lastN[r.player] + 1}`);
        lastN[r.player] = r.n;
      }
    });
    tl.garbage.forEach((g, i) => {
      const ok = g && (g.from === 0 || g.from === 1) && g.to === 1 - g.from && isInt(g.lines) && g.lines > 0 &&
        typeof g.t === 'number' && isCount(g.frame) && isCount(g.readyFrame);
      if (!ok) bad.push(`garbage ${i}: must be { t, frame, from, to, lines > 0, readyFrame }`);
      if (i > 0 && g.t < tl.garbage[i - 1].t) bad.push(`garbage ${i}: out of time order`);
    });
    return bad;
  }

  // Each player's latest placement at or before `frame` ([player 0, player 1], null if none yet).
  function stateAt(tl, frame) {
    const latest = [null, null];
    for (const r of tl.placements) {
      if (r.frame > frame) break;
      latest[r.player] = r;
    }
    return latest;
  }

  // When a player's game ended: { frame, t, reason, fromLastPiece }. Uses players[i].end when there is one.
  // Otherwise (version 1, or a source that doesn't know) it falls back to the player's last placement
  // (frame 0 with none), with reason 'winner' for the known winner and null for anyone else.
  function endOf(tl, player) {
    const e = tl.players[player] && tl.players[player].end;
    if (e) return { frame: e.frame, t: e.t, reason: e.reason, fromLastPiece: false };
    let last = null;
    for (const r of tl.placements) if (r.player === player) last = r;
    return { frame: last ? last.frame : 0, t: last ? last.t : 0, reason: tl.winner === player ? 'winner' : null, fromLastPiece: true };
  }

  const api = { VERSION, VERSIONS, BOARD_ROWS, CLEAR_TYPES, END_REASONS, FIELDS, msToFrame, clearTypeOf, stackHeight, mergeByTime, validateRecord, validateTimeline, stateAt, endOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackTimeline = api;
})(typeof window !== 'undefined' ? window : globalThis);
