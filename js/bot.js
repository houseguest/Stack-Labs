/* Stack Lab practice bot. It looks at every drop position for the current piece
   (and the hold piece), scores the resulting board, and picks the best one.
   This is a simple opponent for testing, not a strong player: it never spins. */
(function (root) {
  'use strict';
  const E = root.StackEngine || (typeof require !== 'undefined' ? require('./engine.js') : null);

  // Classic hand-tuned weights for survival play (aggregate height, lines, holes, bumpiness).
  const WEIGHTS = { height: -0.510066, lines: 0.760666, holes: -0.35663, bump: -0.184483 };

  function features(board) {
    const heights = [];
    let holes = 0;
    for (let x = 0; x < E.W; x++) {
      let top = E.H;
      for (let y = 0; y < E.H; y++) if (board[y][x]) { top = y; break; }
      heights.push(E.H - top);
      for (let y = top + 1; y < E.H; y++) if (!board[y][x]) holes++;
    }
    let bump = 0;
    for (let x = 0; x < E.W - 1; x++) bump += Math.abs(heights[x] - heights[x + 1]);
    return { height: heights.reduce((a, b) => a + b, 0), holes, bump, maxHeight: Math.max(...heights) };
  }

  function place(board, p, r, x, y) {
    const b = board.map(row => row.slice());
    for (const [cx, cy] of E.ROT[p][r]) b[y + cy][x + cx] = p;
    const kept = b.filter(row => !row.every(v => v));
    const lines = E.H - kept.length;
    while (kept.length < E.H) kept.unshift(Array(E.W).fill(null));
    return { board: kept, lines };
  }

  function score(board, lines, w = WEIGHTS) {
    const f = features(board);
    let s = w.height * f.height + w.lines * lines + w.holes * f.holes + w.bump * f.bump;
    if (f.maxHeight > 14) s -= (f.maxHeight - 14) * 2; // panic when the stack gets tall
    return s;
  }

  // Best placement for this game's current state: { hold, p, r, x, y, score } or null.
  function bestMove(game, w = WEIGHTS) {
    if (game.dead) return null;
    const options = [{ hold: false, p: game.cur.p }];
    if (!game.holdUsed) options.push({ hold: true, p: game.hold ? game.hold.p : game.queue[0].p });
    let best = null;
    for (const o of options) {
      const rots = o.p === 'O' ? 1 : 4;
      for (let r = 0; r < rots; r++) {
        for (let x = -3; x < E.W; x++) {
          if (E.collides(game.board, o.p, r, x, E.SPAWN_Y)) continue;
          let y = E.SPAWN_Y;
          while (!E.collides(game.board, o.p, r, x, y + 1)) y++;
          const res = place(game.board, o.p, r, x, y);
          const s = score(res.board, res.lines, w);
          if (!best || s > best.score) best = { hold: o.hold, p: o.p, r, x, y, score: s };
        }
      }
    }
    return best;
  }

  // Put the piece where the plan says and hard drop it.
  function execute(game, m) {
    if (!m || game.dead) return null;
    if (m.hold) game.doHold();
    if (game.dead) return null;
    const c = game.cur;
    if (E.collides(game.board, c.p, m.r, m.x, E.SPAWN_Y)) { game.dead = true; return null; }
    c.r = m.r; c.x = m.x; c.y = E.SPAWN_Y;
    game.lastAction = 'drop';
    return game.hardDrop();
  }

  const api = { WEIGHTS, features, place, score, bestMove, execute };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackBot = api;
})(typeof window !== 'undefined' ? window : globalThis);
