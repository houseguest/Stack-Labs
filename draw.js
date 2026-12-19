/* Stack Lab canvas helpers, shared by the game (app.js) and the SRS lab (lab.js).
   Drawing only: no rules, no input. */
(function (root) {
  'use strict';
  const E = root.StackEngine;

  const COLORS = { I: '#31c7ef', O: '#f7d308', T: '#b15bd8', S: '#42b642', Z: '#ef2029', J: '#3f6fe0', L: '#ef7921', G: '#6b6f78' };

  function mino(ctx, x, y, s, col) {
    const edge = Math.max(2, s * 0.15);
    ctx.fillStyle = col; ctx.fillRect(x + 0.5, y + 0.5, s - 1, s - 1);
    ctx.fillStyle = 'rgba(255,255,255,0.25)'; ctx.fillRect(x + 0.5, y + 0.5, s - 1, edge);
    ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.fillRect(x + 0.5, y + s - 0.5 - edge, s - 1, edge);
  }
  function ghostCell(ctx, x, y, s, col) {
    ctx.globalAlpha = 0.22; ctx.fillStyle = col; ctx.fillRect(x + 1, y + 1, s - 2, s - 2);
    ctx.globalAlpha = 0.7; ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.strokeRect(x + 1.5, y + 1.5, s - 3, s - 3);
    ctx.globalAlpha = 1;
  }
  function box(ctx, x, y, w, h) {
    ctx.fillStyle = '#0d0f13'; ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
  function miniPiece(ctx, p, x, y, w, h, c, col) {
    const cells = E.ROT[p][0], xs = cells.map(a => a[0]), ys = cells.map(a => a[1]);
    const minx = Math.min(...xs), miny = Math.min(...ys), s = c * 0.8;
    const pw = (Math.max(...xs) - minx + 1) * s, ph = (Math.max(...ys) - miny + 1) * s;
    const ox = x + (w - pw) / 2, oy = y + (h - ph) / 2;
    for (const [cx, cy] of cells) mino(ctx, ox + (cx - minx) * s, oy + (cy - miny) * s, s, col || COLORS[p]);
  }

  // Well background, grid and locked cells. Board row y is drawn at top + (y - VISIBLE_TOP) * c,
  // so the two buffer rows (18-19) show just above the field.
  function well(ctx, board, bx, top, c) {
    ctx.fillStyle = '#08090b'; ctx.fillRect(bx, top, 10 * c, 20 * c);
    ctx.strokeStyle = 'rgba(255,255,255,0.045)'; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 10; i++) { ctx.moveTo(bx + i * c + 0.5, top); ctx.lineTo(bx + i * c + 0.5, top + 20 * c); }
    for (let i = 1; i < 20; i++) { ctx.moveTo(bx, top + i * c + 0.5); ctx.lineTo(bx + 10 * c, top + i * c + 0.5); }
    ctx.stroke();
    for (let y = E.SPAWN_Y; y < E.H; y++) for (let x = 0; x < E.W; x++) {
      const v = board[y][x];
      if (v) mino(ctx, bx + x * c, top + (y - E.VISIBLE_TOP) * c, c, COLORS[v]);
    }
  }
  function wellBorder(ctx, bx, top, c) {
    ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(bx - 1, top); ctx.lineTo(bx - 1, top + 20 * c + 1); ctx.lineTo(bx + 10 * c + 1, top + 20 * c + 1); ctx.lineTo(bx + 10 * c + 1, top);
    ctx.stroke();
  }

  // Dashed bounding box and rotation-center dot for piece p, with its box corner at pixel (x0, y0).
  function centerMark(ctx, p, x0, y0, c) {
    const n = E.SHAPES[p].n, [ox, oy] = E.CENTER[p];
    ctx.save();
    ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, n * c - 1, n * c - 1);
    ctx.setLineDash([]);
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x0 + ox * c, y0 + oy * c, Math.max(3, c * 0.17), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  root.StackDraw = { COLORS, mino, ghostCell, box, miniPiece, well, wellBorder, centerMark };
})(window);
