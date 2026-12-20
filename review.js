/* Stack Lab match review page (review.html): opens a TETR.IO .ttrm or a review file (evaluator/review-data.js) and
   plays a match back. A .ttrm is rebuilt and checked here, in the browser, with the same code make-review.js uses
   (evaluator/build-review.js, the engine from vendor/teto-engine.js); nothing is uploaded. A round that fails its
   checks gets a warning instead of a review.
   Labels, stats, key moments and the eval are computed here with the evaluator's own code (labels.js, stats.js,
   eval.js, review-data.js, explain.js), so the page always agrees with the command-line tools.
   Files can come from anyone: names and titles are cleaned and only ever shown as text.
   No move grades: they failed blind review. Notes are kept in localStorage, per match, and can be exported. */
(function () {
  'use strict';
  const D = window.StackDraw, ENG = window.StackEngine, L = window.StackLabels, S = window.StackStats;
  const E = window.StackEval, RD = window.StackReviewData, X = window.StackExplain, CONFIG = window.StackEvalConfig;
  const BR = window.StackBuildReview;

  const MAX_MB = 30;                                   // real Tetra League replays are 0.5–3.5 MB
  const ANON = ['Player A', 'Player B'];
  const HIDE_KEY = 'stacklab.review.hideNames';

  const EARLY_MS = CONFIG.grading.earlySeconds * 1000; // the eval isn't shown reliable before this
  const WHY_PIECES = CONFIG.review.whyPieces;
  const EVAL_NAME = 'M6 fitted';
  const EVAL_VERSION = RD.evalVersion(CONFIG.evalFitted);
  const COL = ['#2aa3cc', '#e2722c'];                  // player A, player B (validated pair on the dark background)
  const INK = '#eef0f4', MUTED = '#a2a8b3';
  const MARKS = { good: 'Good', bad: 'Bad', evalWrong: 'Eval is wrong here', evalRight: 'Eval is right here' };
  const MARK_KEYS = { 1: 'good', 2: 'bad', 3: 'evalWrong', 4: 'evalRight' };
  const $ = id => document.getElementById(id);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const pct = p => `${Math.round(100 * p)}%`;
  const secs = t => (t / 1000).toFixed(1);
  const signed = (x, d = 1) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(d);

  const state = {
    match: null, key: '', r: 0, round: null, cur: -1, t: 0, playing: false, speed: 1, lastTs: null,
    why: 'seven', range: null,          // range = { t0, t1 } in ms, picked on the graph
    statsView: 'round', scope: 'move', notes: {}, storageOk: true,
    hideNames: false, loadSeq: 0        // loadSeq: bumped to cancel a .ttrm still being rebuilt
  };
  let rounds = [];
  const layout = [null, null];
  let sideKey = '';                     // what the side panels last showed; redrawn only when it changes

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  // ---------- Per-round data ----------

  function prepare(tl) {
    const ps = tl.placements, n = ps.length;
    const lab = L.labelRound(tl);
    const ev = E.evalRound(tl);
    const endT = Math.max(lab.ends[0].t, lab.ends[1].t, n ? ps[n - 1].t : 0);
    // lastIdx[p][i]: player p's latest placement at or before i (-1 if none).
    // nextIdx[p][i + 1]: player p's first placement after i (-1 if none); i = -1 is the round start.
    const lastIdx = [new Int32Array(n), new Int32Array(n)];
    const nextIdx = [new Int32Array(n + 1).fill(-1), new Int32Array(n + 1).fill(-1)];
    const last = [-1, -1];
    ps.forEach((r, i) => { last[r.player] = i; lastIdx[0][i] = last[0]; lastIdx[1][i] = last[1]; });
    const next = [-1, -1];
    for (let i = n - 1; i >= -1; i--) {
      nextIdx[0][i + 1] = next[0]; nextIdx[1][i + 1] = next[1];
      if (i >= 0) next[ps[i].player] = i;
    }
    return {
      tl, lab, ev, endT, lastIdx, nextIdx, positions: new Map(),
      stats: S.roundStats(tl), moments: RD.keyMoments(tl, lab, ev, CONFIG)
    };
  }

  function roundData(k) {
    if (!rounds[k]) rounds[k] = prepare(state.match.rounds[k]);
    return rounds[k];
  }

  function positionAt(R, i) {
    if (!R.positions.has(i)) R.positions.set(i, E.positionAfter(R.tl, i));
    return R.positions.get(i);
  }

  // Timeline rows ('.' = empty) -> the 40 x 10 grid draw.js expects (null = empty).
  const grids = new WeakMap();
  function grid(rows) {
    let g = grids.get(rows);
    if (!g) {
      g = [];
      for (let k = rows.length; k < 40; k++) g.push(Array(10).fill(null));
      for (const row of rows) g.push(row.split('').map(ch => (ch === '.' ? null : ch)));
      grids.set(rows, g);
    }
    return g;
  }

  const cellsOf = (piece, r, x, y) => ENG.ROT[piece][r].map(([cx, cy]) => [cx + x, cy + y]);
  const blocked = (g, cells) => cells.some(([x, y]) => x < 0 || x >= 10 || y >= 40 || (y >= 0 && g[y][x]));

  // Player p's falling piece at the current time, from the next placement's recorded path; null if none.
  // Returns { piece, cells, ghost, hold, next } (hold/next only when the path says, after a hold or at the start).
  function fallingAt(R, p, board) {
    const j = R.nextIdx[p][state.cur + 1];
    if (j < 0) return null;
    const path = R.tl.placements[j].path;
    if (!path || !path.length) return null;
    const frame = Math.floor(state.t * 60 / 1000);
    if (path[0][0] > frame) return null;
    let piece = null, hold, next, e = path[0];
    for (const x of path) {
      if (x[0] > frame) break;
      e = x;
      if (x.length > 4) piece = x[4];
      if (x.length > 5) { hold = x[5] || null; next = x[6].split(''); }
    }
    const cells = cellsOf(piece, e[3], e[1], e[2]);
    const g = grid(board);
    let drop = 0;
    while (!blocked(g, cells.map(([x, y]) => [x, y + drop + 1]))) drop++;
    return { piece, cells, ghost: drop > 0 ? cells.map(([x, y]) => [x, y + drop]) : null, hold, next, nextRec: R.tl.placements[j] };
  }

  // ---------- Text ----------

  function tagText(tag) {
    switch (tag.kind) {
      case 'clear': return tag.name.charAt(0).toUpperCase() + tag.name.slice(1);
      case 'allClear': return 'All Clear';
      case 'b2b':
        if (tag.what === 'break') return tag.from ? `B2B broken (was ×${tag.from})` : 'B2B lost';
        if (tag.what === 'start' && !tag.level) return 'B2B on';
        return `B2B ×${tag.level}`;
      case 'surge': return tag.what === 'release' ? `surge released ${tag.amount}` : `surge ${tag.level}`;
      case 'combo': return `combo ${tag.level}`;
      case 'cancel': return `cancelled ${tag.lines}`;
      case 'garbageIn': return `took ${tag.lines} garbage`;
      case 'spike': return `spike ${tag.lines}${tag.kill ? ', kill' : ''}`;
      default: return '';
    }
  }

  function captionFor(R, j) {
    const r = R.tl.placements[j], tags = R.lab.placements[j].tags;
    const parts = tags.filter(t => t.kind === 'clear' || t.kind === 'allClear').map(tagText);
    if (r.sent > 0) parts.push(`sent ${r.sent}`);
    parts.push(...tags.filter(t => t.kind !== 'clear' && t.kind !== 'allClear').map(tagText));
    return `#${r.n} ${r.piece}` + (parts.length ? ' · ' + parts.join(' · ') : '');
  }

  function endText(R, p) {
    const e = R.lab.ends[p], tl = R.tl;
    if (tl.winner === p) return state.t >= R.endT ? 'Won' : null;
    if (state.t < e.t) return null;
    return { topout: 'Topped out', garbage: 'Pushed out', disconnect: 'Disconnected' }[e.reason] || (tl.winner === 1 - p ? 'Lost' : null);
  }

  function momentText(m) {
    const n = state.match.players;
    switch (m.kind) {
      case 'spike': return `${n[m.player]}: spike, ${m.lines} lines in ${m.sends} send${m.sends === 1 ? '' : 's'}`;
      case 'kill': return `${n[m.player]}: kill-spike, ${m.lines} lines`;
      case 'surge': return `${n[m.player]}: surge released, ${m.amount} lines`;
      case 'allClear': return `${n[m.player]}: All Clear`;
      case 'swing': return `Swing to ${n[m.player]}: ${n[0]} ${pct(m.fromP)} → ${pct(m.toP)} in ${secs(m.t - m.startT)} s`;
      case 'end': return `${n[m.player]} ${{ topout: 'topped out', garbage: 'was pushed out by garbage', disconnect: 'disconnected' }[m.reason]}`;
      default: return '';
    }
  }

  // ---------- Marker shapes (graph lane, legend, moments list) ----------

  const KIND_NAMES = { spike: 'Spike', kill: 'Kill-spike', surge: 'Surge release', allClear: 'All Clear', swing: 'Big eval swing', end: 'Round end', note: 'My note' };

  function shapePath(kind, x, y, s) {
    const p = new Path2D();
    if (kind === 'spike' || kind === 'kill') { p.moveTo(x, y - s); p.lineTo(x + s, y + s * 0.8); p.lineTo(x - s, y + s * 0.8); p.closePath(); }
    else if (kind === 'surge') { p.moveTo(x, y - s); p.lineTo(x + s, y); p.lineTo(x, y + s); p.lineTo(x - s, y); p.closePath(); }
    else if (kind === 'allClear') {
      for (let k = 0; k < 10; k++) {
        const a = -Math.PI / 2 + k * Math.PI / 5, rr = k % 2 ? s * 0.45 : s * 1.1;
        k ? p.lineTo(x + rr * Math.cos(a), y + rr * Math.sin(a)) : p.moveTo(x + rr * Math.cos(a), y + rr * Math.sin(a));
      }
      p.closePath();
    } else if (kind === 'end') { p.rect(x - s * 0.8, y - s * 0.8, s * 1.6, s * 1.6); }
    else if (kind === 'note') { p.arc(x, y, s * 0.6, 0, Math.PI * 2); }
    return p;
  }

  function drawShape(ctx, kind, x, y, color, s = 5) {
    ctx.save();
    if (kind === 'swing') {
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, y - s); ctx.lineTo(x, y + s); ctx.stroke();
      for (const dir of [-1, 1]) { ctx.beginPath(); ctx.moveTo(x, y + dir * (s + 1)); ctx.lineTo(x - 3.5, y + dir * (s - 3)); ctx.lineTo(x + 3.5, y + dir * (s - 3)); ctx.closePath(); ctx.fill(); }
    } else {
      const p = shapePath(kind, x, y, s);
      ctx.fillStyle = color; ctx.fill(p);
      ctx.strokeStyle = '#0d0f13'; ctx.lineWidth = 1.5; ctx.stroke(p);
      if (kind === 'kill') { ctx.strokeStyle = INK; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(x, y, s + 3.5, 0, Math.PI * 2); ctx.stroke(); }
    }
    ctx.restore();
  }

  // The same shapes as tiny inline SVG for HTML (legend, moments list).
  function shapeSvg(kind, color) {
    const c = escapeHtml(color);
    const body = {
      spike: `<polygon points="7,2 12,11 2,11" fill="${c}"/>`,
      kill: `<polygon points="7,4 10.5,10 3.5,10" fill="${c}"/><circle cx="7" cy="8" r="5.6" fill="none" stroke="${INK}" stroke-width="1.3"/>`,
      surge: `<polygon points="7,2 12,7 7,12 2,7" fill="${c}"/>`,
      allClear: `<polygon points="7,1.5 8.6,5.4 12.8,5.6 9.5,8.2 10.6,12.3 7,10 3.4,12.3 4.5,8.2 1.2,5.6 5.4,5.4" fill="${c}"/>`,
      swing: `<path d="M7 3v8" stroke="${c}" stroke-width="2"/><polygon points="7,1 10,5 4,5" fill="${c}"/><polygon points="7,13 10,9 4,9" fill="${c}"/>`,
      end: `<rect x="3" y="3" width="8" height="8" fill="${c}"/>`,
      note: `<circle cx="7" cy="7" r="4" fill="${c}"/>`
    }[kind];
    return `<svg class="ic" viewBox="0 0 14 14" aria-hidden="true">${body}</svg>`;
  }

  function renderLegend() {
    $('legend').innerHTML = ['spike', 'kill', 'surge', 'allClear', 'swing', 'end', 'note']
      .map(k => `<span>${shapeSvg(k, k === 'note' ? INK : MUTED)}${KIND_NAMES[k]}</span>`).join('') +
      `<span>colour = whose moment (swing: who gained)</span>`;
  }

  // ---------- Board drawing ----------

  // Wide: hold | meter | well | next (20.2 cells across). Compact (narrow phones): hold and next in a strip above the well.
  function sizeBoard(p) {
    const cv = document.querySelector(`#p${p} canvas`);
    const w = cv.parentElement.clientWidth;
    const wide = w >= 300;
    const units = wide ? 20.2 : 10.9, rowsH = wide ? 22.3 : 24.7;
    const maxH = Math.max(260, window.innerHeight * 0.6);
    const c = Math.max(6, Math.floor(Math.min(w / units, maxH / rowsH, 30)));
    const h = Math.ceil(rowsH * c);
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.height = h + 'px';
    layout[p] = { cv, w, h, c, wide, ox: Math.floor((w - units * c) / 2), dpr };
  }

  function drawBoard(p, v) {
    const Lp = layout[p];
    if (!Lp) return;
    const { cv, c, ox, wide } = Lp;
    const ctx = cv.getContext('2d');
    ctx.setTransform(Lp.dpr, 0, 0, Lp.dpr, 0, 0);
    ctx.clearRect(0, 0, Lp.w, Lp.h);

    let wellX, top, meterX, hold, next, holdCell, nextCell;
    if (wide) {
      top = 2 * c; wellX = ox + 5.4 * c; meterX = ox + 4.7 * c;
      hold = { x: ox, y: top, w: 4.4 * c, h: 3 * c };
      next = { x: ox + 15.8 * c, y: top, w: 4.4 * c, slot: 2.7 * c, dir: 'down' };
      holdCell = nextCell = 0.9 * c;
      ctx.fillStyle = MUTED; ctx.font = `600 ${Math.max(10, 0.6 * c)}px Inter, sans-serif`;
      ctx.fillText('HOLD', hold.x, top - 0.35 * c);
      ctx.fillText('NEXT', next.x, top - 0.35 * c);
    } else {
      top = 4.5 * c; wellX = ox + 0.9 * c; meterX = ox + 0.15 * c;
      hold = { x: ox + 0.9 * c, y: 0, w: 2.3 * c, h: 2.2 * c };
      next = { x: ox + 3.4 * c, y: 0, w: 1.5 * c, slot: 1.5 * c, dir: 'right' };
      holdCell = 0.5 * c; nextCell = 0.42 * c;
    }

    D.box(ctx, hold.x, hold.y, hold.w, hold.h);
    if (v.hold) D.miniPiece(ctx, v.hold, hold.x, hold.y, hold.w, hold.h, holdCell);
    const count = 5;
    if (next.dir === 'down') D.box(ctx, next.x, next.y, next.w, next.slot * count + 0.3 * c);
    else D.box(ctx, next.x, next.y, next.slot * count, hold.h);
    v.next.slice(0, count).forEach((piece, k) => {
      if (next.dir === 'down') D.miniPiece(ctx, piece, next.x, next.y + 0.15 * c + k * next.slot, next.w, next.slot, nextCell);
      else D.miniPiece(ctx, piece, next.x + k * next.slot, next.y, next.slot, hold.h, nextCell);
    });

    D.well(ctx, grid(v.board), wellX, top, c);
    const at = (x, y) => [wellX + x * c, top + (y - 20) * c];
    if (v.falling) {
      const col = D.COLORS[v.falling.piece];
      if (v.falling.ghost) for (const [x, y] of v.falling.ghost) if (y >= 18) D.ghostCell(ctx, ...at(x, y), c, col);
      for (const [x, y] of v.falling.cells) if (y >= 18) D.mino(ctx, ...at(x, y), c, col);
    }
    if (v.outline) {
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
      for (const [x, y] of v.outline) if (y >= 18) { const [px, py] = at(x, y); ctx.strokeRect(px + 1, py + 1, c - 2, c - 2); }
    }
    D.wellBorder(ctx, wellX, top, c);

    // Garbage meter, oldest at the bottom.
    const mw = 0.5 * c;
    ctx.fillStyle = '#0d0f13'; ctx.fillRect(meterX, top, mw, 20 * c);
    let y = top + 20 * c, left = 20;
    for (const g of v.queue) {
      const n = Math.min(g.lines, left);
      if (n <= 0) break;
      ctx.fillStyle = g.readyFrame <= v.frame ? '#ff5747' : '#f5a524';
      ctx.fillRect(meterX, y - n * c + 1, mw, n * c - 1);
      y -= n * c; left -= n;
    }

    if (v.ended) {
      ctx.fillStyle = 'rgba(8,9,11,0.75)'; ctx.fillRect(wellX, top + 8 * c, 10 * c, 3 * c);
      ctx.fillStyle = INK; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `700 ${Math.max(12, 1.1 * c)}px Rubik, Inter, sans-serif`;
      ctx.fillText(v.ended, wellX + 5 * c, top + 9.5 * c);
      ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    }
  }

  // ---------- Graph ----------

  // Top padding: the "A winning" label row, then the key-moment lane (centred at LANE_Y).
  const G = { pad: { l: 38, r: 12, t: 42, b: 36 } };
  const LANE_Y = 29;

  function sizeGraph() {
    const cv = $('graph-cv');
    const w = cv.clientWidth, h = cv.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    Object.assign(G, { cv, w, h, dpr });
  }
  const gx = t => G.pad.l + (t / state.round.endT) * (G.w - G.pad.l - G.pad.r);
  const gy = p0 => G.pad.t + (1 - p0) * (G.h - G.pad.t - G.pad.b);
  const gt = x => clamp((x - G.pad.l) / (G.w - G.pad.l - G.pad.r), 0, 1) * state.round.endT;

  // Everything drawn in the lane, with its position, for hover and click.
  function laneItems() {
    const R = state.round;
    const items = R.moments.map(m => ({ kind: m.kind, t: m.t, color: COL[m.player], text: momentText(m), moment: m }));
    for (const n of notesOfRound(state.r)) items.push({ kind: 'note', t: n.scope === 'move' ? n.move.t : n.range.t1, t0: n.scope === 'range' ? n.range.t0 : null, color: INK, text: noteSummary(n), note: n });
    return items;
  }

  function drawGraph() {
    if (!G.cv || !state.round || !G.w) return;
    const R = state.round, pts = R.ev.points, ctx = G.cv.getContext('2d');
    const x0 = G.pad.l, x1 = G.w - G.pad.r, y0 = G.pad.t, y1 = G.h - G.pad.b, mid = gy(0.5);
    ctx.setTransform(G.dpr, 0, 0, G.dpr, 0, 0);
    ctx.clearRect(0, 0, G.w, G.h);
    ctx.fillStyle = '#0d0f13'; ctx.fillRect(x0, y0, x1 - x0, y1 - y0);

    // First 20 s band.
    const ex = gx(Math.min(EARLY_MS, R.endT));
    ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(x0, y0, ex - x0, y1 - y0);
    ctx.fillStyle = MUTED; ctx.font = '11px Inter, sans-serif';
    if (ex - x0 > 92) { ctx.fillText('first 20 s:', x0 + 5, y1 - 18); ctx.fillText('not shown reliable', x0 + 5, y1 - 5); }
    else if (ex - x0 > 26) ctx.fillText('20 s', x0 + 3, y1 - 5);

    // Picked range.
    if (state.range) {
      const a = gx(state.range.t0), b = gx(state.range.t1);
      ctx.fillStyle = 'rgba(49,199,239,0.14)'; ctx.fillRect(a, y0, Math.max(2, b - a), y1 - y0);
      ctx.strokeStyle = 'rgba(49,199,239,0.7)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(a + 0.5, y0); ctx.lineTo(a + 0.5, y1); ctx.moveTo(b - 0.5, y0); ctx.lineTo(b - 0.5, y1); ctx.stroke();
    }

    // Grid: 25 / 50 / 75%, and the y labels.
    ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = 1;
    for (const p of [0.25, 0.75]) { ctx.beginPath(); ctx.moveTo(x0, Math.round(gy(p)) + 0.5); ctx.lineTo(x1, Math.round(gy(p)) + 0.5); ctx.stroke(); }
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.beginPath(); ctx.moveTo(x0, Math.round(mid) + 0.5); ctx.lineTo(x1, Math.round(mid) + 0.5); ctx.stroke();
    ctx.fillStyle = MUTED; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText('100%', x0 - 4, y0 + 5); ctx.fillText('50%', x0 - 4, mid); ctx.fillText('100%', x0 - 4, y1 - 5);
    ctx.textAlign = 'start';

    const total = R.endT / 1000, step = total <= 60 ? 10 : total <= 180 ? 30 : 60;
    ctx.textBaseline = 'top'; ctx.textAlign = 'center';
    for (let s = 0; s <= total; s += step) ctx.fillText(`${s}s`, clamp(gx(s * 1000), x0 + 8, x1 - 10), y1 + 4);
    ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';

    // Step line: the eval holds its value until the next placement.
    const path = new Path2D();
    path.moveTo(x0, gy(pts[0].p[0]));
    for (let k = 1; k < pts.length; k++) { const x = gx(pts[k].t); path.lineTo(x, gy(pts[k - 1].p[0])); path.lineTo(x, gy(pts[k].p[0])); }
    path.lineTo(gx(R.endT), gy(pts[pts.length - 1].p[0]));
    const area = new Path2D(path);
    area.lineTo(gx(R.endT), mid); area.lineTo(x0, mid); area.closePath();
    for (const [p, yA, yB] of [[0, y0, mid], [1, mid, y1]]) {
      ctx.save(); ctx.beginPath(); ctx.rect(x0, yA, x1 - x0, yB - yA); ctx.clip();
      ctx.fillStyle = COL[p]; ctx.globalAlpha = 0.35; ctx.fill(area); ctx.restore();
    }
    ctx.strokeStyle = INK; ctx.lineWidth = 2;
    ctx.save(); ctx.beginPath(); ctx.rect(x0, 0, ex - x0, G.h); ctx.clip(); ctx.setLineDash([4, 3]); ctx.globalAlpha = 0.6; ctx.stroke(path); ctx.restore();
    ctx.save(); ctx.beginPath(); ctx.rect(ex, 0, x1 - ex, G.h); ctx.clip(); ctx.stroke(path); ctx.restore();

    // Labels outside the plot so they never cover the line.
    const names = state.match.players;
    ctx.font = '600 12px Inter, sans-serif'; ctx.fillStyle = INK;
    ctx.fillText(`▲ ${names[0]} winning`, x0, 13);
    ctx.fillText(`▼ ${names[1]} winning`, x0, y1 + 31);

    // Key-moment lane.
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x0, LANE_Y + 0.5); ctx.lineTo(x1, LANE_Y + 0.5); ctx.stroke();
    for (const it of laneItems()) {
      if (it.kind === 'note' && it.t0 !== null) {
        ctx.fillStyle = 'rgba(238,240,244,0.5)'; ctx.fillRect(gx(it.t0), LANE_Y + 7, Math.max(3, gx(it.t) - gx(it.t0)), 3);
      }
      drawShape(ctx, it.kind, gx(it.t), it.kind === 'note' ? LANE_Y + 8.5 : LANE_Y, it.color, it.kind === 'note' ? 4 : 5);
    }

    // Cursor.
    const cx = gx(state.t), cp = pts[state.cur + 1].p[0];
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(Math.round(cx) + 0.5, y0); ctx.lineTo(Math.round(cx) + 0.5, y1); ctx.stroke();
    ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#0d0f13'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cx, gy(cp), 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }

  function laneHit(x, y) {
    if (y > G.pad.t - 2) return null;
    let best = null, bd = 9;
    for (const it of laneItems()) {
      const d = Math.abs(gx(it.t) - x);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }

  function graphTip(e) {
    if (!state.round) return;
    const rect = G.cv.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const tip = $('tip');
    const hit = laneHit(x, y);
    if (hit) {
      tip.textContent = `${secs(hit.t)} s · ${hit.text}`;
    } else {
      if (x < G.pad.l - 4 || x > G.w - G.pad.r + 4 || y < G.pad.t - 2) { tip.hidden = true; return; }
      const t = gt(x), R = state.round;
      const p = R.ev.points[RD.lastAtOrBefore(R.tl.placements, t) + 1].p;
      const names = state.match.players;
      tip.textContent = `${secs(t)} s · ${names[0]} ${pct(p[0])} · ${names[1]} ${pct(p[1])}${t < EARLY_MS ? ' (first 20 s)' : ''}`;
    }
    tip.style.left = clamp(x, 110, G.w - 110) + 'px';
    tip.hidden = false;
  }

  // ---------- Rendering (every frame) ----------

  function render() {
    const R = state.round;
    if (!R) return;
    const i = state.cur, ps = R.tl.placements;
    const frame = Math.floor(state.t * 60 / 1000);
    const pos = positionAt(R, i);
    for (const p of [0, 1]) {
      const j = i >= 0 ? R.lastIdx[p][i] : -1;
      const rec = j >= 0 ? ps[j] : null;
      const board = rec ? rec.boardAfter : R.tl.players[p].startBoard;
      const ended = endText(R, p);
      const falling = ended ? null : fallingAt(R, p, board);
      const el = $(`p${p}`);
      const badges = [];
      const b2b = rec ? rec.b2b : -1;
      badges.push([b2b >= 0, b2b > 0 ? `B2B ×${b2b}` : b2b === 0 ? 'B2B' : 'B2B –', '']);
      if (!rec || rec.surge !== null) { const s = rec ? rec.surge : 0; badges.push([s > 0, `Surge ${s || '–'}`, 'surge']); }
      const combo = rec ? rec.combo : -1;
      badges.push([combo >= 1, `Combo ${combo >= 1 ? combo : '–'}`, '']);
      const html = badges.map(([on, text, cls]) => `<span class="badge ${cls}${on ? ' on' : ''}">${text}</span>`).join('');
      const be = el.querySelector('.badges');
      if (be.innerHTML !== html) be.innerHTML = html;
      const cap = el.querySelector('.caption');
      const capText = rec ? captionFor(R, j) : '';
      if (cap.textContent !== capText) cap.textContent = capText;
      cap.classList.toggle('now', j === i && i >= 0);
      // While stepping, outline the piece that just locked (its cells moved up if garbage came in under it).
      const outline = !state.playing && j === i && rec && rec.lines === 0 ? rec.cells.map(([x, y]) => [x, y - rec.garbageIn]) : null;
      // Hold and next: the path says after a hold swap (and at the start); otherwise the queue the falling piece's
      // placement saw (unchanged while it falls), or after a lock the record's own.
      let hold = rec ? rec.hold : null, next = rec ? rec.next : [];
      if (falling) {
        if (falling.hold !== undefined) hold = falling.hold;
        next = falling.next || falling.nextRec.next;
      }
      drawBoard(p, { board, hold, next, queue: pos.players[p].queue, frame, outline, ended, falling });
    }

    const p0 = R.ev.points[i + 1].p[0];
    const names = state.match.players;
    $('win-a').textContent = `${names[0]} ${pct(p0)}`;
    $('win-b').textContent = `${pct(1 - p0)} ${names[1]}`;
    $('fa').style.width = `${100 * p0}%`;
    $('fb').style.width = `${100 * (1 - p0)}%`;
    const early = state.t < EARLY_MS;
    $('winbar').classList.toggle('early', early);
    $('early-note').hidden = !early;

    drawGraph();

    const r = i >= 0 ? ps[i] : null;
    $('readout').innerHTML = `<b>${secs(state.t)} s</b> / ${secs(R.endT)} s` +
      (r ? ` · #${r.n} ${escapeHtml(names[r.player])} ${r.piece}` : ' · round start');
    $('b-play').textContent = state.playing ? '⏸' : '▶';
    $('b-play').setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
    renderSide();
  }

  // Side panels change only with the piece, round, range or mode, not every frame.
  function renderSide(force) {
    const k = [state.r, state.cur, state.why, state.range && state.range.t0, state.range && state.range.t1, state.scope, state.statsView].join('|');
    if (!force && k === sideKey) return;
    sideKey = k;
    renderWhy();
    renderMomentsHere();
    renderNoteForm();
  }

  // ---------- Why the odds moved ----------

  // The two eval points to compare, and a description, for the current mode.
  function whyPoints() {
    const R = state.round, pts = R.ev.points, ps = R.tl.placements, i = state.cur, names = state.match.players;
    if (state.why === 'range') {
      if (!state.range) return { none: 'Drag across the graph to pick a range.' };
      const a = RD.lastAtOrBefore(ps, state.range.t0), b = RD.lastAtOrBefore(ps, state.range.t1);
      if (a === b) return { none: 'No piece was placed in that range.' };
      return { a: pts[a + 1], b: pts[b + 1], desc: `${secs(state.range.t0)}–${secs(state.range.t1)} s`, startT: state.range.t0 };
    }
    if (i < 0) return { none: 'Step to a piece to see what changed.' };
    if (state.why === 'last') {
      return { a: pts[i], b: pts[i + 1], desc: `${names[ps[i].player]}'s piece #${ps[i].n} (${ps[i].piece})`, startT: ps[i].t };
    }
    // That player's last WHY_PIECES pieces, up to the current one.
    const p = ps[i].player;
    let j0 = i, count = 1;
    while (count < WHY_PIECES) {
      let k = j0 - 1;
      while (k >= 0 && ps[k].player !== p) k--;
      if (k < 0) break;
      j0 = k; count++;
    }
    return { a: pts[j0], b: pts[i + 1], desc: `${names[p]}'s last ${count} piece${count === 1 ? '' : 's'} (${secs(ps[i].t - (j0 ? ps[j0 - 1].t : 0))} s)`, startT: j0 ? ps[j0 - 1].t : 0 };
  }

  function renderWhy() {
    const names = state.match.players;
    document.querySelectorAll('[data-why]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.why === state.why)));
    $('why-hint').hidden = state.why !== 'range';
    const w = whyPoints();
    const body = $('why-body');
    if (w.none) body.innerHTML = `<p class="note">${escapeHtml(w.none)}</p>`;
    else {
      const ex = X.explainChange(w.a, w.b, names, E.FITTED, state.round.tl.placements);
      const dPts = Math.round(100 * w.b.p[0]) - Math.round(100 * w.a.p[0]);
      let html = `<div class="why-head">Over ${escapeHtml(w.desc)}: ${escapeHtml(names[0])} ${pct(w.a.p[0])} → ${pct(w.b.p[0])} (${dPts >= 0 ? '+' : '−'}${Math.abs(dPts)} points)</div>`;
      if (w.startT < EARLY_MS) html += '<p class="note">This starts in the first 20 s, where the eval isn\'t shown to be reliable.</p>';
      if (!ex.items.length) html += '<p class="note">Nothing moved by much.</p>';
      else {
        html += '<ul class="why-list">' + ex.items.map(it =>
          `<li><span class="dot ${it.favours ? 'b' : 'a'}" style="margin-top:6px"></span><span><b>${escapeHtml(it.label)}.</b> ${escapeHtml(it.text)}</span>` +
          `<span class="amt">${signed(Math.abs(it.lines))} lines for ${escapeHtml(names[it.favours])}</span></li>`).join('') + '</ul>';
      }
      if (Math.abs(ex.small) >= 0.05) html += `<p class="note">Smaller changes add up to ${signed(Math.abs(ex.small))} lines for ${escapeHtml(names[ex.small > 0 ? 0 : 1])}.</p>`;
      body.innerHTML = html;
    }
    const now = state.round.ev.points[state.cur + 1];
    $('terms').innerHTML = X.termSummary(now).map(t => {
      const f = Math.min(1, Math.abs(t.lines) / 10) * 50;
      const side = t.lines >= 0 ? 0 : 1;
      const bar = t.lines >= 0 ? `left:calc(50% - ${f}%);width:${f}%` : `left:50%;width:${f}%`;
      const who = Math.abs(t.lines) < 0.05 ? 'even' : `${signed(Math.abs(t.lines))} for ${escapeHtml(names[side])}`;
      return `<div class="term"><span>${escapeHtml(t.label)}</span><span class="tbar" title="${escapeHtml(names[0])} ← → ${escapeHtml(names[1])}"><i style="${bar};background:${COL[side]}"></i></span><span class="tv">${who}</span></div>`;
    }).join('') + `<p class="note" style="margin:0">Bars: ${escapeHtml(names[0])} to the left, ${escapeHtml(names[1])} to the right.</p>`;
  }

  // ---------- Key moments ----------

  function renderMoments() {
    const R = state.round, list = $('moments');
    if (!R.moments.length) { list.innerHTML = '<li class="note">No key moments in this round.</li>'; return; }
    list.innerHTML = R.moments.map((m, k) =>
      `<li><button type="button" data-moment="${k}"><span class="tm">${secs(m.t)} s</span>${shapeSvg(m.kind, COL[m.player])}<span>${escapeHtml(momentText(m))}</span></button></li>`).join('');
    list.querySelectorAll('button').forEach(b => b.addEventListener('click', () => goMoment(R.moments[Number(b.dataset.moment)])));
    renderMomentsHere();
  }

  function renderMomentsHere() {
    const R = state.round;
    let here = -1;
    R.moments.forEach((m, k) => { if (m.t <= state.t + 1) here = k; });
    $('moments').querySelectorAll('button').forEach(b => b.classList.toggle('here', Number(b.dataset.moment) === here));
  }

  function goMoment(m) {
    stop();
    if (m.kind === 'swing') { state.why = 'range'; state.range = { t0: m.startT, t1: m.t }; }
    if (m.kind === 'end') seekTime(m.t);
    else setIndex(m.i);
  }

  function stepMoment(d) {
    const ms = state.round.moments;
    const m = d > 0 ? ms.find(x => x.t > state.t + 1) : [...ms].reverse().find(x => x.t < state.t - 1);
    if (m) goMoment(m);
  }

  // ---------- Stats ----------

  const num = (x, d = 2) => (x === null || x === undefined ? '–' : (Math.abs(x) < 0.5 / 10 ** d ? 0 : x).toFixed(d));
  const COMMON_ROWS = [
    ['Time (s)', st => num(st.seconds, 1)], ['Pieces', st => st.pieces], ['Attack', st => st.attack], ['Sent', st => st.sent],
    ['Garbage cleared', st => st.garbageCleared], ['APM', st => num(st.apm)], ['PPS', st => num(st.pps)], ['VS', st => num(st.vs)],
    ['APP', st => num(st.app, 3)], ['DS/S', st => num(st.dss, 3)], ['DS/P', st => num(st.dsp, 3)], ['GbE', st => num(st.gbe, 3)],
    ['Cheese index', st => num(st.cheese, 1)], ['Top B2B', st => (st.topB2b >= 0 ? `×${st.topB2b}` : '–')],
    ['Top combo', st => (st.topCombo >= 1 ? st.topCombo : '–')], ['Max spike', st => st.maxSpike],
    ['Spikes (kills)', st => `${st.spikes} (${st.killSpikes})`], ['All Clears', st => st.allClears],
    ['Surge releases', st => (st.surgeReleases === null ? '–' : `${st.surgeReleases} (${st.surgeReleased} lines)`)]
  ];
  const ROUND_ROWS = [['Result', st => ({ winner: 'won', topout: 'topped out', garbage: 'pushed out', disconnect: 'disconnected' }[st.end.reason] || '–')]].concat(COMMON_ROWS);
  const MATCH_ROWS = [['Rounds won', st => `${st.wins} of ${st.rounds}`]].concat(COMMON_ROWS);

  function renderStats() {
    const names = state.match.players, match = state.statsView === 'match';
    document.querySelectorAll('[data-stats]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.stats === state.statsView)));
    const shown = state.match.rounds.filter(Boolean);      // rounds that failed their checks are left out
    const left = state.match.rounds.length - shown.length;
    if (match && !state.matchStats) state.matchStats = S.matchStats(shown);
    const st = match ? state.matchStats : state.round.stats;
    $('stats-title').textContent = match ? `Whole match (${shown.length} round${shown.length === 1 ? '' : 's'}${left ? `; ${left} left out, see the warning` : ''})` : `Round ${state.r + 1}`;
    $('stats-table').innerHTML =
      `<thead><tr><th></th><th>${escapeHtml(names[0])}</th><th>${escapeHtml(names[1])}</th></tr></thead><tbody>` +
      (match ? MATCH_ROWS : ROUND_ROWS).map(([k, f]) => `<tr><td>${k}</td><td>${f(st[0])}</td><td>${f(st[1])}</td></tr>`).join('') + '</tbody>';
    $('stats-note').textContent = match
      ? 'Totals over every round; rates use each player\'s total time, the way TETR.IO\'s match stats do.'
      : 'Rates use each player\'s own time in the round, as TETR.IO does.';
  }

  // ---------- Notes ----------

  const storeKey = () => `stacklab.review.notes.v1.${state.key}`;

  function loadNotes() {
    state.notes = {};
    try {
      const raw = localStorage.getItem(storeKey());
      if (raw) state.notes = JSON.parse(raw) || {};
      state.storageOk = true;
    } catch (e) { state.storageOk = false; }
  }
  function saveNotes() {
    try { localStorage.setItem(storeKey(), JSON.stringify(state.notes)); state.storageOk = true; }
    catch (e) { state.storageOk = false; }
  }

  const notesOfRound = r => Object.values(state.notes).filter(n => n.round === r + 1);

  // The current note target: this move, or the picked range.
  function noteTarget() {
    const R = state.round, ps = R.tl.placements;
    if (state.scope === 'range') {
      if (!state.range) return null;
      const t0 = Math.round(state.range.t0), t1 = Math.round(state.range.t1);
      return { id: `r:${state.r + 1}:${t0}-${t1}`, scope: 'range', range: { t0, t1 }, i: RD.lastAtOrBefore(ps, t1), i0: RD.lastAtOrBefore(ps, t0) };
    }
    if (state.cur < 0) return null;
    const r = ps[state.cur];
    return { id: `m:${state.r + 1}:${r.player}:${r.n}`, scope: 'move', move: { player: r.player, n: r.n, piece: r.piece, t: r.t }, i: state.cur };
  }

  function targetText(tg) {
    const names = state.match.players;
    if (!tg) return state.scope === 'range' ? 'Pick a range on the graph first (Why tab → Range, or Shift-drag).' : 'Step to a piece first.';
    if (tg.scope === 'range') return `Round ${state.r + 1}, ${secs(tg.range.t0)}–${secs(tg.range.t1)} s`;
    return `Round ${state.r + 1}, ${names[tg.move.player]}'s piece #${tg.move.n} (${tg.move.piece}) at ${secs(tg.move.t)} s`;
  }

  function noteSummary(n) {
    const names = state.match.players;
    const where = n.scope === 'range' ? `${secs(n.range.t0)}–${secs(n.range.t1)} s` : `${names[n.move.player]} #${n.move.n} ${n.move.piece}`;
    return `${MARKS[n.mark]} · ${where}${n.text ? ' · ' + n.text.slice(0, 60) : ''}`;
  }

  // Saves (creates or updates) the note on the current target; mark and/or text given.
  function saveNote(fields) {
    const tg = noteTarget();
    if (!tg) { $('note-status').textContent = targetText(null); return; }
    const old = state.notes[tg.id];
    const mark = fields.mark || (old && old.mark);
    if (!mark) { $('note-status').textContent = 'Pick a mark first.'; return; }
    const R = state.round, pts = R.ev.points;
    const end = pts[tg.i + 1];
    const n = {
      id: tg.id, round: state.r + 1, scope: tg.scope, mark,
      text: fields.text !== undefined ? fields.text : (old ? old.text : ''),
      eval: {
        name: EVAL_NAME, version: EVAL_VERSION,
        pA: end.p[0], terms: Object.fromEntries(Object.keys(end.terms).map(k => [k, end.terms[k].total])),
        pAStart: tg.scope === 'range' ? pts[tg.i0 + 1].p[0] : pts[tg.i].p[0]
      },
      savedAt: new Date().toISOString()
    };
    if (tg.scope === 'range') n.range = tg.range; else n.move = tg.move;
    state.notes[tg.id] = n;
    saveNotes();
    $('note-status').textContent = state.storageOk ? 'Saved.' : 'Couldn\'t save in this browser; use Export to keep your notes.';
    renderNoteForm(true);
    renderNotesList();
    drawGraph();
  }

  function deleteNote(id) {
    delete state.notes[id];
    saveNotes();
    renderNoteForm(true);
    renderNotesList();
    drawGraph();
  }

  let formFor = null;
  function renderNoteForm(force) {
    const tg = noteTarget();
    $('scope-range').disabled = !state.range;
    document.querySelectorAll('[data-scope]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scope === state.scope)));
    $('note-target').textContent = targetText(tg);
    const id = tg ? tg.id : null;
    const n = id ? state.notes[id] : null;
    document.querySelectorAll('[data-mark]').forEach(b => { b.setAttribute('aria-pressed', String(!!n && n.mark === b.dataset.mark)); b.disabled = !tg; });
    // Don't throw away text being typed when the target changes underneath it.
    const ta = $('note-text');
    if (force || (id !== formFor && document.activeElement !== ta)) { ta.value = n ? n.text : ''; formFor = id; if (!force) $('note-status').textContent = ''; }
    $('note-delete').disabled = !n;
    $('note-save').disabled = !tg;
  }

  function renderNotesList() {
    const all = Object.values(state.notes).sort((a, b) => a.round - b.round || noteT(a) - noteT(b));
    $('notes-count').textContent = `All notes for this match (${all.length})`;
    $('notes-list').innerHTML = all.map(n =>
      `<li><span><b>${escapeHtml(MARKS[n.mark])}</b> <span class="meta">· Round ${n.round} · ${escapeHtml(noteSummary(n).split(' · ')[1])}</span></span>` +
      `<span><button type="button" data-go="${escapeHtml(n.id)}">Go</button> <button type="button" data-del="${escapeHtml(n.id)}" aria-label="Delete note">✕</button></span>` +
      (n.text ? `<span class="txt">${escapeHtml(n.text)}</span>` : '') + '</li>').join('') || '<li class="note">No notes yet.</li>';
    $('notes-list').querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => goNote(state.notes[b.dataset.go])));
    $('notes-list').querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => deleteNote(b.dataset.del)));
  }
  const noteT = n => (n.scope === 'range' ? n.range.t0 : n.move.t);

  function goNote(n) {
    if (!n) return;
    if (n.round - 1 !== state.r) selectRound(n.round - 1);
    const ps = state.round.tl.placements;
    if (n.scope === 'range') {
      state.range = { t0: n.range.t0, t1: n.range.t1 }; state.why = 'range'; state.scope = 'range';
      seekTime(n.range.t1);
    } else {
      state.scope = 'move';
      const i = ps.findIndex(r => r.player === n.move.player && r.n === n.move.n);
      if (i >= 0) setIndex(i);
    }
    renderSide(true);
  }

  function exportNotes() {
    const data = {
      format: 'stacklab-review-notes', version: 1, matchKey: state.key, title: state.match.title, players: state.match.players,
      exportedAt: new Date().toISOString(), notes: Object.values(state.notes)
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const slug = (state.match.title || 'match').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    a.href = URL.createObjectURL(blob);
    a.download = `stacklab-notes-${slug}-${state.key}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // A notes file can come from someone else: keep only notes shaped exactly as saveNote makes them.
  function validNote(n) {
    const num = x => typeof x === 'number' && Number.isFinite(x);
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || n.id.length > 80 || !MARKS[n.mark]) return false;
    if (!Number.isInteger(n.round) || n.round < 1 || n.round > 99 || (n.text !== undefined && typeof n.text !== 'string') || (n.text || '').length > 5000) return false;
    if (n.savedAt !== undefined && typeof n.savedAt !== 'string') return false;
    if (n.scope === 'move') {
      const m = n.move;
      return !!m && (m.player === 0 || m.player === 1) && Number.isInteger(m.n) && num(m.t) && typeof m.piece === 'string' && /^[IJLOSTZ]$/.test(m.piece);
    }
    return n.scope === 'range' && !!n.range && num(n.range.t0) && num(n.range.t1);
  }

  function importNotes(file) {
    const fr = new FileReader();
    fr.onload = () => {
      let data;
      try { data = JSON.parse(fr.result); } catch (e) { $('note-status').textContent = `${file.name} isn't a JSON file.`; return; }
      if (!data || data.format !== 'stacklab-review-notes' || !Array.isArray(data.notes)) { $('note-status').textContent = 'Not a Stack lab notes file.'; return; }
      if (data.matchKey !== state.key) { $('note-status').textContent = 'Those notes are for a different match. Open that match first.'; return; }
      let added = 0, updated = 0;
      for (const n of data.notes) {
        if (!validNote(n)) continue;
        const old = state.notes[n.id];
        if (!old) { state.notes[n.id] = n; added++; }
        else if ((n.savedAt || '') > (old.savedAt || '')) { state.notes[n.id] = n; updated++; }
      }
      saveNotes();
      $('note-status').textContent = `Imported: ${added} new, ${updated} updated.`;
      renderNoteForm(true); renderNotesList(); drawGraph();
    };
    fr.readAsText(file);
  }

  // ---------- Moving around ----------

  function seekTime(t) {
    const R = state.round;
    state.t = clamp(t, 0, R.endT);
    state.cur = RD.lastAtOrBefore(R.tl.placements, state.t);
    render();
  }

  function setIndex(i) {
    const ps = state.round.tl.placements;
    state.cur = clamp(i, -1, ps.length - 1);
    state.t = state.cur >= 0 ? ps[state.cur].t : 0;
    render();
  }

  function step(d) {
    stop();
    const ps = state.round.tl.placements;
    // Stepping back from between two placements first goes back to the current one.
    if (d < 0 && state.cur >= 0 && state.t > ps[state.cur].t + 1) setIndex(state.cur);
    else setIndex(state.cur + d);
  }

  function play() {
    if (state.t >= state.round.endT) seekTime(0);
    state.playing = true;
    state.lastTs = null; // set by the first frame: rAF's clock can be a little behind performance.now()
    requestAnimationFrame(tick);
    render();
  }
  function stop() {
    if (!state.playing) return;
    state.playing = false;
    render();
  }
  function tick(ts) {
    if (!state.playing) return;
    const dt = state.lastTs === null ? 0 : Math.max(0, ts - state.lastTs);
    state.lastTs = ts;
    const t = state.t + dt * state.speed;
    if (t >= state.round.endT) { state.playing = false; seekTime(state.round.endT); return; }
    seekTime(t);
    requestAnimationFrame(tick);
  }

  function selectRound(k) {
    if (!state.match) return;
    stop();
    state.r = clamp(k, 0, state.match.rounds.length - 1);
    // A round that failed its checks: the warning instead of the review.
    const failed = !state.match.rounds[state.r];
    $('round-fail').hidden = !failed;
    $('layout').hidden = failed;
    if (failed) {
      state.round = null;
      const problems = state.match.failed[state.r + 1] || [];
      $('fail-title').textContent = `Round ${state.r + 1} couldn't be checked`;
      $('fail-list').replaceChildren(...problems.slice(0, 12).map(p => { const li = document.createElement('li'); li.textContent = p; return li; }),
        ...(problems.length > 12 ? [Object.assign(document.createElement('li'), { textContent: `and ${problems.length - 12} more` })] : []));
      renderRounds();
      return;
    }
    state.round = roundData(state.r);
    state.range = null;
    if (state.why === 'range') state.why = 'seven';
    if (state.scope === 'range') state.scope = 'move';
    renderRounds();
    renderStats();
    renderMoments();
    state.t = 0; state.cur = -1;
    sideKey = '';
    seekTime(0);
  }

  // ---------- Rounds ----------

  function renderRounds() {
    const box = $('rounds'), m = state.match;
    box.innerHTML = '<span class="label">Round:</span>';
    const wins = [0, 0];
    m.rounds.forEach((tl, k) => {
      // The winner as the replay records it, also for a round that failed its checks.
      const winner = tl ? tl.winner : m.winners[k];
      if (winner === 0 || winner === 1) wins[winner]++;
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(k === state.r));
      const who = winner === 0 ? 'a' : winner === 1 ? 'b' : '';
      b.innerHTML = tl ? `<span class="dot ${who}"></span>${k + 1}` : `<span class="dot x" aria-hidden="true">!</span>${k + 1}`;
      b.title = (winner === 0 || winner === 1 ? `Round ${k + 1}: won by ${m.players[winner]}` : `Round ${k + 1}: no result`) +
        (tl ? '' : ' (not shown: it failed its checks)');
      b.setAttribute('aria-label', b.title);
      b.addEventListener('click', () => selectRound(k));
      box.appendChild(b);
    });
    const score = document.createElement('span');
    score.className = 'score';
    score.innerHTML = `Match: ${escapeHtml(m.players[0])} <b>${wins[0]} – ${wins[1]}</b> ${escapeHtml(m.players[1])}`;
    box.appendChild(score);
  }

  // ---------- Loading ----------

  function showError(msg) {
    const el = $('error');
    el.textContent = msg;
    el.hidden = !msg;
  }
  function showWarnings(list) {
    $('warn').textContent = list.join(' ');
    $('warn').hidden = !list.length;
  }

  // Text from a file (names, titles, file names): no control or invisible formatting characters (which could reorder
  // or hide text), one line, at most max characters. Only ever shown with textContent or escapeHtml.
  function cleanText(s, max) {
    const chars = Array.from(String(s === null || s === undefined ? '' : s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim());
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
  }

  // Names and title as shown: the cleaned real ones, or Player A / Player B with "Hide names" on. The file name is
  // hidden too then (a .ttrm's name is usually its replay ID).
  function applyNames() {
    const m = state.match;
    $('names-btn').setAttribute('aria-pressed', String(state.hideNames));
    if (!m) return;
    m.players = state.hideNames ? ANON.slice() : m.realPlayers.slice();
    const generated = m.rawTitle === `${m.rawPlayers[0]} vs ${m.rawPlayers[1]}`;
    const mentions = m.realPlayers.some(n => n && String(m.rawTitle || '').toLowerCase().includes(n.toLowerCase()));
    m.title = generated ? `${m.players[0]} vs ${m.players[1]}` : (state.hideNames && mentions ? 'Match review' : cleanText(m.rawTitle, 80));
    $('title').textContent = m.title || 'Match review';
    document.title = `${m.title || 'Match review'} · Stack lab`;
    const noPaths = m.rounds.every(tl => !tl || tl.placements.every(r => !r.path));
    const failed = m.rounds.filter(tl => !tl).length;
    $('file-info').textContent = [state.hideNames ? null : m.fileLabel, m.date ? cleanText(m.date, 20) : null, `${m.rounds.length} round${m.rounds.length === 1 ? '' : 's'}`,
      failed ? `${failed} not shown (failed checks)` : null,
      m.anonymized ? 'names removed' : state.hideNames ? 'names hidden' : null,
      noPaths ? 'no falling pieces (made before they were recorded; convert it again)' : null].filter(Boolean).join(' · ');
    m.players.forEach((name, p) => {
      $(`p${p}`).querySelector('.nm').textContent = name;
      $(`p${p}`).querySelector('canvas').setAttribute('aria-label', `${name}'s board`);
    });
  }

  function toggleNames() {
    state.hideNames = !state.hideNames;
    try { localStorage.setItem(HIDE_KEY, state.hideNames ? '1' : '0'); } catch (e) { /* not stored: fine */ }
    applyNames();
    if (!state.match) return;
    renderRounds();
    if (state.round) { renderStats(); renderMoments(); render(); renderSide(true); }
    renderNotesList();
  }

  // extra (a .ttrm rebuilt in the page): { failed: [{ round, problems }], winners, roundCount }. Failed rounds become
  // null in match.rounds, so round numbers and note IDs stay the replay's own.
  function loadMatch(json, fileLabel, extra) {
    let m;
    try { m = RD.readReviewFile(json); } catch (e) { showError(e.message); return false; }
    showError('');
    if (extra) {
      const byRound = new Map(m.rounds.map(tl => [tl.round, tl]));
      m.rounds = Array.from({ length: extra.roundCount }, (_, k) => byRound.get(k + 1) || null);
      m.failed = Object.fromEntries(extra.failed.map(f => [f.round, f.problems]));
      m.winners = extra.winners;
    } else { m.failed = {}; m.winners = m.rounds.map(tl => tl.winner); }
    m.rawPlayers = m.players.slice();
    m.rawTitle = m.title;
    m.realPlayers = m.players.map((n, p) => cleanText(n, 24) || ANON[p]);
    m.fileLabel = fileLabel ? cleanText(fileLabel, 60) : '';
    state.match = m;
    state.key = RD.matchKey(m.rounds.map(tl => tl || { placements: [] }));
    state.matchStats = null;
    rounds = [];
    loadNotes();
    applyNames();
    state.r = 0;
    selectRound(0);
    renderNotesList();
    if (!state.storageOk) $('note-status').textContent = 'This browser won\'t store notes; use Export to keep them.';
    return true;
  }

  function loadDemo() {
    state.loadSeq++;
    $('progress').hidden = true;
    showWarnings([]);
    if (window.STACKLAB_REVIEW_DEMO) loadMatch(window.STACKLAB_REVIEW_DEMO, 'built-in demo');
    else showError('The demo file (review-demo.js) is missing. Open a replay instead.');
  }

  function showProgress(text, frac) {
    $('progress').hidden = false;
    $('progress-text').textContent = text;
    if (frac === null) $('progress-bar').removeAttribute('value'); else $('progress-bar').value = frac;
  }

  // A .ttrm: rebuilt and checked here, a few milliseconds at a time so the page keeps responding.
  function loadReplay(json, name) {
    const seq = ++state.loadSeq;
    const label = cleanText(name, 60);
    showError('');
    showWarnings([]);
    showProgress(`Rebuilding ${label} from its inputs…`, 0);
    BR.runReview(json, {
      isCancelled: () => seq !== state.loadSeq,
      onProgress: p => showProgress(`Rebuilding and checking round ${p.round + 1} of ${p.rounds}…`, p.done / p.total)
    }).then(res => {
      if (res.cancelled || seq !== state.loadSeq) return;
      $('progress').hidden = true;
      if (res.error) { showError(`${label}: ${res.error.message}`); return; }
      if (!res.file) {
        const list = res.failed.map(f => `Round ${f.round}: ${f.problems.slice(0, 3).join('; ')}`);
        showError(`${label}: no round could be checked. Rebuilding the rounds from the replay's inputs didn't give the results the replay records, so no review is shown.\n${list.slice(0, 6).join('\n')}`);
        return;
      }
      const warnings = res.warnings.slice();
      if (res.failed.length) {
        const which = res.failed.map(f => f.round).join(', ');
        warnings.push(`Round${res.failed.length === 1 ? '' : 's'} ${which} couldn't be checked against the replay's own results, so ${res.failed.length === 1 ? "it isn't" : "they aren't"} shown (marked ! below).`);
      }
      if (loadMatch(res.file, name, { failed: res.failed, winners: res.winners, roundCount: res.winners.length })) showWarnings(warnings);
    }).catch(e => {
      if (seq !== state.loadSeq) return;
      $('progress').hidden = true;
      showError(`${label}: something went wrong while rebuilding it (${e && e.message ? e.message : e}). Please send feedback.`);
    });
  }

  // Anything opened or dropped. Files can come from anyone, so they're size-limited and checked before use.
  function readFile(file) {
    if (!file) return;
    const label = cleanText(file.name, 60);
    if (file.size > MAX_MB * 1024 * 1024) {
      showError(`${label} is ${(file.size / 1024 / 1024).toFixed(0)} MB. This page opens files up to ${MAX_MB} MB; a Tetra League replay is usually under 4 MB.`);
      return;
    }
    if (!file.size) { showError(`${label} is empty.`); return; }
    const fr = new FileReader();
    fr.onload = () => {
      let json;
      try { json = JSON.parse(fr.result); } catch (e) {
        if (/\.ttrm?$/i.test(file.name)) showError(`${label} is damaged: it isn't valid replay data (it may be cut short). Try downloading the replay from TETR.IO again.`);
        else if (/\.json$/i.test(file.name)) showError(`${label} isn't valid JSON, so it isn't a Stack lab review file.`);
        else showError(`${label} isn't a TETR.IO replay (.ttrm) or a Stack lab review file.`);
        return;
      }
      const obj = json && typeof json === 'object' && !Array.isArray(json);
      if (obj && json.format === RD.FORMAT) { state.loadSeq++; $('progress').hidden = true; showWarnings([]); loadMatch(json, file.name); }
      else if (obj && json.format === 'stacklab-review-notes') showError(`${label} is a notes file. Open its match first, then use Notes → Import notes.`);
      else if (obj && ('replay' in json || 'endcontext' in json || 'gamemode' in json || 'gametype' in json || 'ismulti' in json)) loadReplay(json, file.name);
      else showError(`${label} isn't a TETR.IO replay (.ttrm) or a Stack lab review file.`);
    };
    fr.onerror = () => showError(`Couldn't read ${label}.`);
    fr.readAsText(file);
  }

  // ---------- Wiring ----------

  function resize() {
    sizeBoard(0); sizeBoard(1); sizeGraph();
    render();
  }

  function init() {
    $('open-btn').addEventListener('click', () => $('file-input').click());
    $('file-input').addEventListener('change', e => { readFile(e.target.files[0]); e.target.value = ''; });
    $('demo-btn').addEventListener('click', loadDemo);
    $('names-btn').addEventListener('click', toggleNames);
    $('progress-cancel').addEventListener('click', () => { state.loadSeq++; $('progress').hidden = true; });
    try { state.hideNames = localStorage.getItem(HIDE_KEY) === '1'; } catch (e) { /* no storage: names shown */ }

    let dragDepth = 0;
    window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('drop').hidden = false; });
    window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => {
      e.preventDefault(); dragDepth = 0; $('drop').hidden = true;
      readFile(e.dataTransfer.files[0]);
    });

    $('b-start').addEventListener('click', () => { stop(); seekTime(0); });
    $('b-end').addEventListener('click', () => { stop(); seekTime(state.round.endT); });
    $('b-prev').addEventListener('click', () => step(-1));
    $('b-next').addEventListener('click', () => step(1));
    $('b-play').addEventListener('click', () => (state.playing ? stop() : play()));
    $('speed').addEventListener('change', e => { state.speed = Number(e.target.value); });

    // Graph: click or drag to jump; in Range mode (or with Shift) drag to pick a range; click a lane marker to go there.
    const cv = $('graph-cv');
    let drag = null;
    const xOf = e => e.clientX - cv.getBoundingClientRect().left;
    cv.addEventListener('pointerdown', e => {
      if (!state.round) return;
      const x = xOf(e), y = e.clientY - cv.getBoundingClientRect().top;
      const hit = laneHit(x, y);
      if (hit) { if (hit.moment) goMoment(hit.moment); else goNote(hit.note); return; }
      cv.setPointerCapture(e.pointerId); stop();
      drag = { x, range: state.why === 'range' || e.shiftKey, moved: false };
      if (!drag.range) seekTime(gt(x));
      graphTip(e);
    });
    cv.addEventListener('pointermove', e => {
      if (drag) {
        const x = xOf(e);
        if (Math.abs(x - drag.x) > 4) drag.moved = true;
        if (drag.range && drag.moved) {
          state.why = 'range';
          const a = gt(drag.x), b = gt(x);
          state.range = { t0: Math.min(a, b), t1: Math.max(a, b) };
          render();
        } else if (!drag.range) seekTime(gt(x));
      }
      graphTip(e);
    });
    const endDrag = e => {
      if (drag && drag.range && !drag.moved) seekTime(gt(xOf(e))); // a tap in Range mode still jumps
      drag = null;
    };
    cv.addEventListener('pointerup', endDrag);
    cv.addEventListener('pointercancel', () => { drag = null; $('tip').hidden = true; });
    cv.addEventListener('pointerleave', () => { if (!drag) $('tip').hidden = true; });

    document.querySelectorAll('[role=tab]').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('[role=tab]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      document.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== b.dataset.tab; });
    }));
    document.querySelectorAll('[data-why]').forEach(b => b.addEventListener('click', () => { state.why = b.dataset.why; render(); }));
    document.querySelectorAll('[data-stats]').forEach(b => b.addEventListener('click', () => { state.statsView = b.dataset.stats; renderStats(); }));
    document.querySelectorAll('[data-scope]').forEach(b => b.addEventListener('click', () => { state.scope = b.dataset.scope; renderSide(true); }));
    document.querySelectorAll('[data-mark]').forEach(b => b.addEventListener('click', () => saveNote({ mark: b.dataset.mark, text: $('note-text').value })));
    $('note-save').addEventListener('click', () => saveNote({ text: $('note-text').value }));
    $('note-delete').addEventListener('click', () => { const tg = noteTarget(); if (tg) deleteNote(tg.id); });
    $('notes-export').addEventListener('click', exportNotes);
    $('notes-import').addEventListener('click', () => $('notes-file').click());
    $('notes-file').addEventListener('change', e => { if (e.target.files[0]) importNotes(e.target.files[0]); e.target.value = ''; });

    document.addEventListener('keydown', e => {
      if (!state.match || e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      const k = e.key;
      if (!state.round) {                 // a round that failed its checks: only moving between rounds
        if (k === '[') selectRound(state.r - 1);
        else if (k === ']') selectRound(state.r + 1);
        return;
      }
      if (k === ' ') { e.preventDefault(); state.playing ? stop() : play(); }
      else if (k === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (k === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (k === 'ArrowUp') { e.preventDefault(); stepMoment(-1); }
      else if (k === 'ArrowDown') { e.preventDefault(); stepMoment(1); }
      else if (k === 'Home') { e.preventDefault(); stop(); seekTime(0); }
      else if (k === 'End') { e.preventDefault(); stop(); seekTime(state.round.endT); }
      else if (k === '[') selectRound(state.r - 1);
      else if (k === ']') selectRound(state.r + 1);
      else if (MARK_KEYS[k]) saveNote({ mark: MARK_KEYS[k] });
    });

    // Optional link to a moment: review.html#round=2&t=45 (t in seconds).
    const hash = new URLSearchParams(location.hash.slice(1));
    $('eval-name').textContent = `${EVAL_NAME} weights, version ${EVAL_VERSION}`;
    renderLegend();

    // Only width changes matter: the canvases set their own height, which would otherwise re-trigger this.
    let lastWidths = '';
    const checkSize = () => {
      const widths = `${document.querySelector('.boards').clientWidth},${$('graph').clientWidth},${window.innerHeight}`;
      if (widths !== lastWidths) { lastWidths = widths; resize(); }
    };
    const ro = new ResizeObserver(checkSize);
    window.addEventListener('resize', checkSize);
    ro.observe(document.querySelector('.boards'));
    ro.observe($('graph'));
    sizeBoard(0); sizeBoard(1); sizeGraph();
    loadDemo();
    if (state.match && hash.has('round')) selectRound(Number(hash.get('round')) - 1);
    if (state.round && hash.has('t')) seekTime(Number(hash.get('t')) * 1000);
  }

  init();
})();
