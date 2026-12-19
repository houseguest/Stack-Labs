/* Stack lab adapter: turns two Stack lab games (engine.js event logs) into a MatchTimeline.
   The record format is described at the top of evaluator/timeline.js; load that file first in a page.

   What Stack lab can't fill, or fills differently:
   - surge and surgeReleased are null (Stack lab has no surge); allSpin is always false (only T-spins are detected).
   - players[i].end needs the game's clock (`time`). A dead player's reason is always 'topout': engine.js doesn't
     record why a game died, so 'topout' covers both topping out on your own stack and being pushed out by garbage.
   - frame is derived from Stack lab's millisecond clock; these aren't real game frames.
   - round and winner come from the caller (or from Game.dead in fromGames); the event log doesn't know them.
   - attack, b2b and combo follow Stack lab's guideline-style RULES, not TETR.IO's Season 1 values.
   - opp can be one placement out of date when both players lock in the same millisecond. */
(function (root) {
  'use strict';
  const T = root.StackTimeline || (typeof require !== 'undefined' ? require('../timeline.js') : null);

  const EMPTY_BOARD = Array(T.BOARD_ROWS).fill('..........');
  const total = queue => queue.reduce((s, g) => s + g.lines, 0);

  // One engine.js event -> a PlacementRecord. `opp` is filled in later, once both players are merged.
  function toRecord(ev, player, round, boardBefore, garbageDelay) {
    return {
      round, player, n: ev.n, t: ev.t, frame: T.msToFrame(ev.t),
      piece: ev.piece, rot: ev.rot, x: ev.x, y: ev.y, cells: ev.cells.map(c => c.slice()),
      hold: ev.hold, next: ev.next.slice(),
      spin: ev.spin, allSpin: false, lines: ev.lines,
      clearType: T.clearTypeOf(ev.spin, ev.lines), allClear: !!ev.pc,
      attack: ev.attack, sent: ev.sent, cancelled: ev.cancelled, garbageIn: ev.garbageIn,
      b2b: ev.b2b, combo: ev.combo, surge: null, surgeReleased: null,
      boardBefore: boardBefore.slice(), boardAfter: ev.board.slice(),
      pendingBefore: ev.pendingBefore.map(g => ({ lines: g.lines, readyFrame: T.msToFrame(g.t + garbageDelay) })),
      opp: null
    };
  }

  function endFor(p, i, winner) {
    if (typeof p.time !== 'number') return null;
    return { frame: T.msToFrame(p.time), t: p.time, reason: p.dead ? 'topout' : winner === i ? 'winner' : null };
  }

  // log = { rules, round = 1, winner = null, players: [{ name, events, startBoard, time, dead }, { ... }] }
  // events = a Game's `events`; startBoard = 22 row strings like Game.boardRows() (empty if left out);
  // time = the Game's clock in ms when the round ended, dead = Game.dead. Without time, end is null.
  // Both players are assumed to use the same garbageDelay, as in app.js.
  function fromStackLab(log) {
    const players = log.players;
    if (!Array.isArray(players) || players.length !== 2) throw new Error('fromStackLab needs exactly two players');
    if (!log.rules || typeof log.rules.garbageDelay !== 'number') throw new Error('fromStackLab needs rules with a garbageDelay');
    const round = log.round != null ? log.round : 1;
    const winner = log.winner === 0 || log.winner === 1 ? log.winner : null;
    const delay = log.rules.garbageDelay;
    const startBoards = players.map(p => (p.startBoard || EMPTY_BOARD).slice());

    // boardBefore is the previous placement's boardAfter: garbage only enters during a placement in Stack lab.
    const lists = players.map((p, i) => {
      let before = startBoards[i];
      return p.events.map(ev => {
        if (!ev.pendingBefore) throw new Error(`player ${i}, piece ${ev.n}: no pendingBefore (log from an older Stack lab version)`);
        const r = toRecord(ev, i, round, before, delay);
        before = r.boardAfter;
        return r;
      });
    });
    const placements = T.mergeByTime(lists[0], lists[1]);

    // Walk the merged list keeping what each player looks like to the other.
    const view = startBoards.map(b => ({ height: T.stackHeight(b), pending: 0, b2b: -1, surge: null }));
    const garbage = [];
    for (const r of placements) {
      const me = r.player, other = 1 - me;
      r.opp = Object.assign({}, view[other]);
      view[me] = { height: T.stackHeight(r.boardAfter), pending: total(r.pendingBefore) - r.cancelled - r.garbageIn, b2b: r.b2b, surge: r.surge };
      if (r.sent > 0) {
        view[other].pending += r.sent;
        garbage.push({ t: r.t, frame: r.frame, from: me, to: other, lines: r.sent, readyFrame: T.msToFrame(r.t + delay) });
      }
    }

    return {
      version: T.VERSION, source: 'stacklab', round,
      rules: JSON.parse(JSON.stringify(log.rules)),
      players: players.map((p, i) => ({ name: p.name || `player ${i + 1}`, startBoard: startBoards[i], end: endFor(p, i, winner) })),
      winner,
      placements, garbage
    };
  }

  // Convenience for a live player-vs-bot round (app.js): a = the player's Game, b = the bot's Game.
  // opts = { round, names: [a, b], startBoard } (startBoard as in fromStackLab, shared like app.js's #map=).
  function fromGames(a, b, opts = {}) {
    const names = opts.names || ['player', 'bot'];
    return fromStackLab({
      rules: a.rules, round: opts.round,
      winner: a.dead !== b.dead ? (a.dead ? 1 : 0) : null,
      players: [
        { name: names[0], events: a.events, startBoard: opts.startBoard, time: a.time, dead: a.dead },
        { name: names[1], events: b.events, startBoard: opts.startBoard, time: b.time, dead: b.dead }
      ]
    });
  }

  const api = { fromStackLab, fromGames };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackLabAdapter = api;
})(typeof window !== 'undefined' ? window : globalThis);
