/* SRS lab: build a board, place a piece anywhere, and step through every kick test of a rotation.
   Rules come from engine.js (kickTests, tCorners, Game), drawing from draw.js. */
{
  const E = window.StackEngine, D = window.StackDraw;
  const $ = id => document.getElementById(id);
  const RN = E.ROT_NAMES;
  const DIR_NAME = { 1: 'right (clockwise)', '-1': 'left (counterclockwise)', 2: '180' };

  // Use the key bindings saved by the game page, so the lab feels the same.
  const keys = { left: 'ArrowLeft', right: 'ArrowRight', soft: 'ArrowDown', hard: 'Space', ccw: 'KeyZ', cw: 'ArrowUp', r180: 'KeyA' };
  try {
    const saved = JSON.parse(localStorage.getItem('stacklab-settings-v1') || '{}').keys || {};
    for (const a in keys) if (a in saved) keys[a] = saved[a];
  } catch (e) { /* storage blocked: defaults */ }
  const ARROWS = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  const keyName = c => !c ? 'unbound' : ARROWS[c] || c.replace(/^Key/, '').replace(/^Digit/, '');

  // Presets: rows are the bottom of the board, top to bottom ('X' filled). piece = [p, r, x, y] (box corner).
  // Each one is checked in tests/engine.test.js.
  const PRESETS = [
    { name: 'T-spin triple (test 5)', note: 'Rotate right. Tests 1-4 are blocked, so test 5 drops the T two rows into the slot.',
      rows: ['X.........', 'XX........', 'X.........', 'X.XXXXXXXX', 'X..XXXXXXX', 'X.XXXXXXXX'], piece: ['T', 0, 1, 35] },
    { name: 'Test 5 upgrades a mini', note: 'Rotate right. Only one front corner is filled (a mini), but the test 5 kick makes it a full T-spin double.',
      rows: ['X.........', 'XX........', 'X.........', 'X.XXXXXXXX', 'X..XXXXXXX', 'X..XXXXXXX'], piece: ['T', 0, 1, 35] },
    { name: 'T-spin double, no kick', note: 'Rotate right. Test 1 fits straight away, and 3 corners are filled.',
      rows: ['...X......', 'XXX...XXXX', 'XXXX.XXXXX'], piece: ['T', 1, 3, 37] },
    { name: 'I piece wall kick', note: 'Rotate right. Tests 1 and 2 would put the I inside the left wall, so test 3 pushes it right 2.',
      rows: [], piece: ['I', 1, -2, 36] }
  ];

  // The lab keeps one Game for its board, current piece and rotation rules. No gravity, never locks by itself.
  const RULES = { gravity: 0, lockDelay: 1e12 };
  const game = new E.Game({ seed: 1, rules: RULES });
  let rot = null;      // the last rotation: { before, tests, dir, used, step }
  let playTimer = null, tool = 'piece';

  function boardFromRows(rows) {
    const b = E.emptyBoard();
    rows.forEach((r, i) => { const y = E.H - rows.length + i; [...r].forEach((ch, x) => { b[y][x] = ch === '.' ? null : (ch === 'X' ? 'G' : ch); }); });
    return b;
  }

  function setPiece(p, r = 0, x = (p === 'O' ? 4 : 3), y = E.SPAWN_Y + 1) {
    game.cur = { p, r, x, y, bag: 0, pos: 0 };
    game.dead = false; game.lastAction = null; game.lastKick = null;
    clearRot();
    render();
  }

  // ---------- piece actions ----------
  function shift(dx, dy) {
    const c = game.cur;
    if (E.collides(game.board, c.p, c.r, c.x + dx, c.y + dy)) return false;
    c.x += dx; c.y += dy;
    game.lastAction = 'move';
    clearRot(); render();
    return true;
  }
  function dropToFloor() {
    const c = game.cur;
    let n = 0;
    while (!E.collides(game.board, c.p, c.r, c.x, c.y + 1)) { c.y++; n++; }
    if (n) { game.lastAction = 'drop'; clearRot(); } // a drop after a rotation cancels a T-spin, like in the game
    render();
  }
  function rotate(dir) {
    const c = game.cur;
    stop();
    const before = Object.assign({}, c);
    const tests = E.kickTests(game.board, c.p, c.r, dir, c.x, c.y);
    const used = tests.findIndex(t => t.used);
    game.rotate(dir); // the real engine move: same result as `used`
    rot = { before, tests, dir, used, step: used >= 0 ? used : tests.length - 1 };
    buildTests();
    if ($('auto').checked) play(); else render();
  }
  function stamp() {
    const c = game.cur;
    for (const [x, y] of game.cells()) if (x >= 0 && x < E.W && y >= 0 && y < E.H) game.board[y][x] = c.p;
    setPiece(c.p);
  }

  // ---------- stepping through tests ----------
  function finalStep() { return rot.used >= 0 ? rot.used : rot.tests.length - 1; }
  function stop() { clearInterval(playTimer); playTimer = null; }
  function clearRot() { stop(); rot = null; buildTests(); }
  function play() {
    if (!rot) return;
    stop();
    rot.step = 0;
    render();
    if (finalStep() === 0) return;
    playTimer = setInterval(() => { rot.step++; render(); if (rot.step >= finalStep()) stop(); }, 650);
  }
  function setStep(i) {
    if (!rot) return;
    stop();
    rot.step = Math.max(0, Math.min(rot.tests.length - 1, i));
    render();
  }

  // ---------- text ----------
  const shiftWords = (dx, dy) => [dx ? (dx > 0 ? 'right ' : 'left ') + Math.abs(dx) : '', dy ? (dy > 0 ? 'up ' : 'down ') + Math.abs(dy) : '']
    .filter(Boolean).join(', ') || 'no shift';
  function whyBlocked(t) {
    const walls = new Set();
    let cells = 0;
    for (const [x, y] of t.blocked) {
      if (x < 0) walls.add('the left wall');
      else if (x >= E.W) walls.add('the right wall');
      else if (y >= E.H) walls.add('the floor');
      else if (y < 0) walls.add('the top');
      else cells++;
    }
    const parts = [...walls];
    if (cells) parts.push(cells === 1 ? '1 cell' : cells + ' cells');
    return 'blocked by ' + parts.join(' and ');
  }
  function testWhy(t) {
    if (t.used) return '<b>fits, so this one is used</b>';
    if (!t.tried) return t.fits ? 'would fit, but an earlier test already worked' : 'not tried';
    return whyBlocked(t);
  }

  function buildTests() {
    const list = $('tests');
    $('rot-empty').hidden = !!rot;
    $('step-row').hidden = !rot || rot.tests.length < 2;
    if (!rot) { list.innerHTML = ''; $('rot-title').textContent = 'Kick tests'; $('result').innerHTML = ''; return; }
    const b = rot.before, t0 = rot.tests[0];
    $('rot-title').textContent = `${b.p} ${RN[t0.from]}→${RN[t0.to]}, turned ${DIR_NAME[rot.dir]}`;
    list.innerHTML = rot.tests.map((t, i) => {
      const cls = t.used ? 'ok' : !t.tried ? 'skip' : 'bad', ic = t.used ? '✓' : !t.tried ? '·' : '✗';
      return `<li><button type="button" class="${cls}" data-step="${i}"><span class="ic">${ic}</span><span>Test ${t.test}</span>` +
        `<span>${shiftWords(t.dx, t.dy)} <span class="why">· ${testWhy(t)}</span></span></button></li>`;
    }).join('');
    let res;
    if (b.p === 'O') res = 'The O piece never kicks: it only has test 1.';
    else if (rot.used < 0) res = 'Every test is blocked, so the piece <b>doesn\'t rotate</b>.';
    else if (rot.used === 0) res = 'Test 1 fits, so <b>no kick</b> was needed.';
    else {
      const k = rot.tests[rot.used];
      res = `Tests 1-${rot.used} are blocked, so SRS uses <b>test ${k.test}</b> and moves the piece <b>${shiftWords(k.dx, k.dy)}</b>.`;
    }
    if (rot.dir === 2) res += ' (The 180 table here is simplified, not an exact copy of any game.)';
    $('result').innerHTML = res;
  }

  function lockInfo() {
    const c = game.cur, el = $('lock-info');
    if (E.collides(game.board, c.p, c.r, c.x, c.y)) { el.innerHTML = 'The piece overlaps filled cells.'; return; }
    if (!E.collides(game.board, c.p, c.r, c.x, c.y + 1)) { el.innerHTML = 'Not resting on anything yet, so it can\'t lock here.'; return; }
    // Lock a copy with the real engine to see what this placement would score.
    const g = new E.Game({ seed: 1, rules: RULES, board: game.board });
    g.cur = Object.assign({}, c); g.lastAction = game.lastAction; g.lastKick = game.lastKick;
    const ev = g.lock();
    let s = `If it locks here: <b>${ev.kind || 'no line clear'}</b>${ev.pc ? ' + perfect clear' : ''}${ev.attack ? `, ${ev.attack} attack` : ''}.`;
    if (c.p === 'T' && game.lastAction === 'rotate') {
      const t = E.tCorners(game.board, c.r, c.x, c.y), fr = `${t.front} of the 2 corners the T points at`;
      if (t.count < 3) s += ` Only ${t.count} of 4 corners around the center are filled; a T-spin needs 3.`;
      else if (t.front === 2) s += ` ${t.count} of 4 corners are filled, including both corners the T points at, so it's a full T-spin.`;
      else if (ev.spin === 'full') s += ` ${t.count} corners are filled but only ${fr}. That would be a mini, but a test 5 kick upgrades it to full.`;
      else s += ` ${t.count} corners are filled but only ${fr}, so it's a mini.`;
    } else if (c.p === 'T') s += ' The last action wasn\'t a rotation, so it can\'t be a T-spin.';
    el.innerHTML = s;
  }

  // ---------- drawing ----------
  const cv = $('cv'), L = { w: 13, h: 22.8, bx: 1.5, top: 2.3 };
  function size() {
    const c = Math.max(12, Math.min(36, Math.floor(Math.min($('stage').clientWidth / L.w, Math.max(300, innerHeight * 0.8) / L.h))));
    const dpr = window.devicePixelRatio || 1;
    if (cv._cell === c && cv._dpr === dpr) return;
    const w = Math.round(c * L.w), h = Math.round(c * L.h);
    Object.assign(cv, { _cell: c, _dpr: dpr, _w: w, _h: h });
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  new ResizeObserver(size).observe($('stage'));

  function draw() {
    const c = cv._cell;
    if (!c) return;
    const ctx = cv.getContext('2d'), bx = L.bx * c, top = L.top * c;
    const X = x => bx + x * c, Y = y => top + (y - E.VISIBLE_TOP) * c;
    ctx.clearRect(0, 0, cv._w, cv._h);
    ctx.fillStyle = 'rgba(255,255,255,0.03)'; ctx.fillRect(bx, Y(E.SPAWN_Y), 10 * c, 2 * c); // buffer rows above the field
    D.well(ctx, game.board, bx, top, c);

    const cur = game.cur, col = D.COLORS[cur.p];
    const t = rot ? rot.tests[rot.step] : null;
    // While stepping through failed tests, the piece is drawn where it started; at the used test, where it ended.
    const atEnd = !rot || rot.step === rot.used || rot.used < 0;
    const shown = atEnd ? cur : rot.before;
    if (!rot && !E.collides(game.board, cur.p, cur.r, cur.x, cur.y)) {
      let gy = cur.y;
      while (!E.collides(game.board, cur.p, cur.r, cur.x, gy + 1)) gy++;
      for (const [x, y] of E.ROT[cur.p][cur.r]) D.ghostCell(ctx, X(cur.x + x), Y(gy + y), c, col);
    }
    if (rot && atEnd && rot.used > 0) for (const [x, y] of E.ROT[cur.p][rot.before.r]) D.ghostCell(ctx, X(rot.before.x + x), Y(rot.before.y + y), c, col);
    for (const [x, y] of E.ROT[shown.p][shown.r]) D.mino(ctx, X(shown.x + x), Y(shown.y + y), c, col);

    if (t) {
      // The attempted position: green if it fits, red if not, dashed if SRS never got to it.
      ctx.save();
      ctx.strokeStyle = t.fits ? '#4ade80' : '#ff5747'; ctx.lineWidth = Math.max(2, c * 0.1);
      if (!t.tried) ctx.setLineDash([5, 4]);
      for (const [x, y] of t.cells) ctx.strokeRect(X(x) + 2, Y(y) + 2, c - 4, c - 4);
      ctx.setLineDash([]);
      // An X on every cell that blocks this test (including spots inside a wall or the floor).
      ctx.strokeStyle = '#ff5747'; ctx.lineWidth = Math.max(2, c * 0.12);
      ctx.beginPath();
      for (const [x, y] of t.blocked) {
        const m = c * 0.22;
        ctx.moveTo(X(x) + m, Y(y) + m); ctx.lineTo(X(x) + c - m, Y(y) + c - m);
        ctx.moveTo(X(x) + c - m, Y(y) + m); ctx.lineTo(X(x) + m, Y(y) + c - m);
      }
      ctx.stroke();
      // Arrow from where test 1 would put the center to where this test puts it: the kick itself.
      const [ox, oy] = E.CENTER[cur.p], t0 = rot.tests[0];
      if (t.dx || t.dy) arrow(ctx, X(t0.x + ox), Y(t0.y + oy), X(t.x + ox), Y(t.y + oy), c);
      ctx.restore();
      D.centerMark(ctx, cur.p, X(t.x), Y(t.y), c);
    } else D.centerMark(ctx, shown.p, X(shown.x), Y(shown.y), c);

    D.wellBorder(ctx, bx, top, c);
  }
  function arrow(ctx, x1, y1, x2, y2, c) {
    const a = Math.atan2(y2 - y1, x2 - x1), h = c * 0.35;
    ctx.strokeStyle = '#31c7ef'; ctx.fillStyle = '#31c7ef'; ctx.lineWidth = Math.max(2, c * 0.1);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2 - Math.cos(a) * h * 0.8, y2 - Math.sin(a) * h * 0.8); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - h * Math.cos(a - 0.5), y2 - h * Math.sin(a - 0.5));
    ctx.lineTo(x2 - h * Math.cos(a + 0.5), y2 - h * Math.sin(a + 0.5));
    ctx.closePath(); ctx.fill();
  }

  // ---------- links (map format lives in engine.js) ----------
  function hashFor() {
    const c = game.cur;
    return `#map=${E.boardToMap(game.board)}&piece=${c.p},${c.r},${c.x},${c.y}`;
  }
  let lastHash = '';
  function updateLinks() {
    $('play-link').href = 'index.html#map=' + E.boardToMap(game.board);
    const h = hashFor();
    if (h === lastHash) return;
    lastHash = h;
    try { history.replaceState(null, '', h); } catch (e) { /* some browsers block this on file:// pages */ }
  }
  function loadHash(hash) {
    const q = new URLSearchParams(hash.replace(/^[^#]*#/, ''));
    if (!q.has('map')) return false;
    const board = E.mapToBoard(q.get('map'));
    if (!board) return false;
    game.board = board;
    const [p, r, x, y] = (q.get('piece') || '').split(',');
    if (E.PIECES.includes(p) && /^[0-3]$/.test(r) && Number.isInteger(+x) && Number.isInteger(+y) && x !== '' && y !== '') setPiece(p, +r, +x, +y);
    else setPiece(game.cur ? game.cur.p : 'T');
    return true;
  }
  // Accepts a lab link, a map string, or the JSON from the game's "Copy current position".
  function loadText(text) {
    text = text.trim();
    if (!text) return 'Paste something first.';
    if (text.includes('#')) return loadHash(text) ? '' : 'That link has no valid board in it.';
    if (text[0] !== '{') return loadHash('#map=' + text) ? '' : 'That isn\'t a valid map string.';
    let j;
    try { j = JSON.parse(text); } catch (e) { return 'That isn\'t valid JSON.'; }
    if (!Array.isArray(j.board) || j.board.length > E.H - E.SPAWN_Y || j.board.some(r => !/^[.IJLOSTZG]{10}$/.test(r))) return 'No board found in that JSON.';
    const b = E.emptyBoard();
    j.board.forEach((r, i) => { b[E.H - j.board.length + i] = [...r].map(ch => ch === '.' ? null : ch); });
    game.board = b;
    const cur = j.current;
    if (cur && E.PIECES.includes(cur.piece) && RN.includes(cur.rot)) setPiece(cur.piece, RN.indexOf(cur.rot), cur.x, cur.y);
    else setPiece(game.cur.p);
    return '';
  }

  function render() {
    draw();
    if (rot) for (const b of $('tests').querySelectorAll('button')) b.classList.toggle('sel', +b.dataset.step === rot.step);
    $('play').textContent = playTimer ? 'Playing…' : 'Play ▶';
    for (const b of $('pieces').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.p === game.cur.p));
    lockInfo();
    updateLinks();
  }

  // ---------- mouse ----------
  function cellAt(e) {
    const r = cv.getBoundingClientRect(), c = cv._cell, k = cv._w / r.width;
    const x = Math.floor(((e.clientX - r.left) * k - L.bx * c) / c), y = Math.floor(((e.clientY - r.top) * k - L.top * c) / c) + E.VISIBLE_TOP;
    return [x, y];
  }
  let painting = false, paintValue = null;
  function paint([x, y]) {
    if (x < 0 || x >= E.W || y < E.VISIBLE_TOP || y >= E.H) return;
    if (game.cells().some(([a, b]) => a === x && b === y)) return; // don't paint under the piece
    if ((game.board[y][x] || null) === paintValue) return;
    game.board[y][x] = paintValue;
    clearRot(); render();
  }
  cv.addEventListener('pointerdown', e => {
    $('stage').focus({ preventScroll: true });
    const cell = cellAt(e);
    if (tool === 'piece') {
      // Put the piece's rotation center on the clicked cell.
      const c = game.cur, [ox, oy] = E.CENTER[c.p], x = cell[0] - Math.floor(ox), y = cell[1] - Math.floor(oy);
      if (E.collides(game.board, c.p, c.r, x, y)) return;
      c.x = x; c.y = y; game.lastAction = 'move';
      clearRot(); render();
      return;
    }
    const [x, y] = cell;
    if (x < 0 || x >= E.W || y < E.VISIBLE_TOP || y >= E.H) return;
    painting = true;
    paintValue = game.board[y][x] ? null : 'G';
    cv.setPointerCapture(e.pointerId);
    paint(cell);
  });
  cv.addEventListener('pointermove', e => { if (painting) paint(cellAt(e)); });
  const endPaint = () => { painting = false; };
  cv.addEventListener('pointerup', endPaint);
  cv.addEventListener('pointercancel', endPaint);

  // ---------- keyboard ----------
  const actionFor = code => Object.keys(keys).find(a => keys[a] === code);
  addEventListener('keydown', e => {
    if (e.target.closest && e.target.closest('input,textarea,select')) return;
    const act = actionFor(e.code);
    if (!act) return;
    e.preventDefault();
    if (e.repeat && (act === 'cw' || act === 'ccw' || act === 'r180' || act === 'hard')) return;
    if (act === 'left') shift(-1, 0);
    else if (act === 'right') shift(1, 0);
    else if (act === 'soft') shift(0, 1);
    else if (act === 'hard') dropToFloor();
    else if (act === 'cw') rotate(1);
    else if (act === 'ccw') rotate(-1);
    else if (act === 'r180') rotate(2);
  });
  addEventListener('keyup', e => { if (actionFor(e.code) && e.target.closest && e.target.closest('button')) e.preventDefault(); }); // keep Space from clicking a focused button

  // ---------- buttons ----------
  $('pieces').insertAdjacentHTML('beforeend', E.PIECES.map(p => `<button type="button" data-p="${p}" style="color:${D.COLORS[p]}">${p}</button>`).join(''));
  $('pieces').addEventListener('click', e => { const b = e.target.closest('button[data-p]'); if (b) setPiece(b.dataset.p); });
  document.querySelectorAll('[data-rot]').forEach(b => b.addEventListener('click', () => rotate(+b.dataset.rot)));
  function setTool(t) {
    tool = t;
    $('tool-piece').setAttribute('aria-pressed', String(t === 'piece'));
    $('tool-draw').setAttribute('aria-pressed', String(t === 'draw'));
  }
  $('tool-piece').addEventListener('click', () => setTool('piece'));
  $('tool-draw').addEventListener('click', () => setTool('draw'));
  $('clear').addEventListener('click', () => { game.board = E.emptyBoard(); clearRot(); render(); });
  $('stamp').addEventListener('click', stamp);
  $('tests').addEventListener('click', e => { const b = e.target.closest('button[data-step]'); if (b) setStep(+b.dataset.step); });
  $('step-prev').addEventListener('click', () => setStep(rot ? rot.step - 1 : 0));
  $('step-next').addEventListener('click', () => setStep(rot ? rot.step + 1 : 0));
  $('play').addEventListener('click', play);

  $('presets').innerHTML = PRESETS.map((p, i) => `<button type="button" data-i="${i}">${p.name}<small>${p.note}</small></button>`).join('');
  function loadPreset(i) {
    const p = PRESETS[i];
    game.board = boardFromRows(p.rows);
    setPiece(...p.piece);
  }
  $('presets').addEventListener('click', e => { const b = e.target.closest('button[data-i]'); if (b) { loadPreset(+b.dataset.i); $('stage').focus({ preventScroll: true }); } });

  $('copy-link').addEventListener('click', async () => {
    const url = new URL('lab.html' + hashFor(), location.href).href, box = $('link-box');
    try {
      await navigator.clipboard.writeText(url);
      box.hidden = true; $('copy-msg').textContent = 'Link copied. It opens the lab with this board and piece.';
    } catch (err) {
      box.hidden = false; box.value = url; box.focus(); box.select();
      $('copy-msg').textContent = 'Couldn\'t copy automatically here. The link is selected below: press Ctrl+C (Cmd+C on a Mac).';
    }
  });
  $('load').addEventListener('click', () => { $('load-msg').textContent = loadText($('paste').value) || 'Loaded.'; });

  $('keys-note').innerHTML = `Keys (from your game settings): <kbd>${keyName(keys.left)}</kbd> <kbd>${keyName(keys.right)}</kbd> move, ` +
    `<kbd>${keyName(keys.soft)}</kbd> down one, <kbd>${keyName(keys.hard)}</kbd> drop to the floor, ` +
    `<kbd>${keyName(keys.ccw)}</kbd> <kbd>${keyName(keys.cw)}</kbd> <kbd>${keyName(keys.r180)}</kbd> rotate. Click the board to move the piece there.`;

  // ---------- boot ----------
  window.stackLab = { engine: E, game, get rotation() { return rot; } };
  if (!loadHash(location.hash)) loadPreset(0);
  size();
}
