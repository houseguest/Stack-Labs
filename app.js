/* Stack Lab page: input, drawing and the versus loop. Rules live in engine.js, the bot in bot.js. */
{
  const E = window.StackEngine, B = window.StackBot;
  const $ = id => document.getElementById(id);
  const esc = v => String(v).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

  const COLORS = { I: '#31c7ef', O: '#f7d308', T: '#b15bd8', S: '#42b642', Z: '#ef2029', J: '#3f6fe0', L: '#ef7921', G: '#6b6f78' };
  const ACTIONS = [['left', 'Move left'], ['right', 'Move right'], ['soft', 'Soft drop'], ['hard', 'Hard drop'], ['ccw', 'Rotate left'], ['cw', 'Rotate right'], ['r180', 'Rotate 180'], ['hold', 'Hold'], ['restart', 'Restart']];
  const DEFAULTS = {
    keys: { left: 'ArrowLeft', right: 'ArrowRight', soft: 'ArrowDown', hard: 'Space', ccw: 'KeyZ', cw: 'ArrowUp', r180: 'KeyA', hold: 'KeyC', restart: 'KeyR' },
    das: 133, arr: 10, sdf: 20, gravity: 1, garbageDelay: 500, messiness: 0, seed: '',
    mode: 'bot', pps: 1.2, dummyLines: 2, dummyEvery: 3,
    overlays: { center: true, kick: true, bag: true, ghost: true }
  };
  const STORE = 'stacklab-settings-v1';
  const merge = s => Object.assign({}, DEFAULTS, s, {
    keys: Object.assign({}, DEFAULTS.keys, s && s.keys),
    overlays: Object.assign({}, DEFAULTS.overlays, s && s.overlays)
  });
  let S = merge({});
  try { S = merge(JSON.parse(localStorage.getItem(STORE) || '{}')); } catch (e) { /* storage blocked: use defaults */ }
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* not saved */ } };

  const ARROWS = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  const keyName = c => !c ? 'Unbound' : ARROWS[c] || c.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ').replace(/(Left|Right)$/, ' ($1)');
  const actionFor = code => { for (const [a] of ACTIONS) if (S.keys[a] === code) return a; return null; };

  // ---------- round state ----------
  let player = null, opp = null, roundMode = S.mode, phase = 'ready', countdown = 0;
  let botAcc = 0, dummyAcc = 0, winner = null, score = { you: 0, opp: 0 };
  let lastKickText = '';
  const cvMe = $('cv-me'), cvOpp = $('cv-opp');

  function setupRound() {
    const seed = S.seed !== '' && !isNaN(+S.seed) ? (+S.seed >>> 0) : Math.floor(Math.random() * 2 ** 31);
    const rules = { gravity: +S.gravity, garbageDelay: +S.garbageDelay, messiness: +S.messiness / 100 };
    roundMode = S.mode;
    player = new E.Game({ seed, rules, onAttack: n => { if (opp && roundMode === 'bot') opp.receive(n); } });
    // The bot gets the same piece order, like a ranked match. It places pieces itself, so no gravity.
    opp = roundMode === 'bot'
      ? new E.Game({ seed, rules: Object.assign({}, rules, { gravity: 0, lockDelay: 1e12 }), onAttack: n => player.receive(n) })
      : null;
    player.onLock = ev => { showAction($('act-me'), ev); renderLog(); };
    if (opp) opp.onLock = ev => showAction($('act-opp'), ev);
    botAcc = 0; dummyAcc = 0; winner = null; lastKickText = '';
    $('seed-note').textContent = `This round's seed is ${seed}. Type it above to replay the same pieces.`;
    cvOpp.hidden = roundMode !== 'bot';
    $('opp-card').hidden = roundMode === 'bot';
    oppLabel();
    renderLog();
  }

  function newRound() {
    setupRound();
    phase = 'countdown';
    countdown = 1500;
    setOverlay();
    $('me').focus({ preventScroll: true });
  }

  function endRound() {
    phase = 'over';
    if (roundMode === 'bot') {
      if (player.dead && !opp.dead) { winner = 'opp'; score.opp++; }
      else if (opp.dead && !player.dead) { winner = 'you'; score.you++; }
      else winner = 'draw';
    } else winner = 'solo';
    setOverlay();
    hud();
  }

  // ---------- input ----------
  const held = { left: false, right: false, soft: false };
  let dasDir = 0, dasTime = 0, arrAcc = 0, softAcc = 0, rebinding = null, swallowKeyUp = null;

  function resetInput() { held.left = held.right = held.soft = false; dasDir = 0; dasTime = 0; arrAcc = 0; softAcc = 0; }

  function rotate(dir) {
    if (player.rotate(dir)) {
      const k = player.lastKick, RN = E.ROT_NAMES;
      const sign = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
      lastKickText = `Last rotation: <b>${player.cur.p} ${RN[k.from]}→${RN[k.to]}</b>, ` +
        (k.test === 1 ? 'no kick needed (test 1)' : `kick test <b>${k.test}</b>, moved (${sign(k.dx)}, ${sign(k.dy)})`);
    }
  }

  window.addEventListener('keydown', e => {
    if (rebinding) {
      e.preventDefault();
      if (e.code !== 'Escape') {
        for (const a in S.keys) if (S.keys[a] === e.code) S.keys[a] = '';
        S.keys[rebinding] = e.code;
        save();
      }
      swallowKeyUp = e.code;
      rebinding = null;
      renderKeys();
      if (document.activeElement) document.activeElement.blur();
      return;
    }
    if (e.target.closest && e.target.closest('input,select,textarea')) return;
    if ((phase === 'ready' || phase === 'over') && (e.code === 'Enter' || e.code === 'NumpadEnter')) { e.preventDefault(); newRound(); return; }
    const act = actionFor(e.code);
    if (!act) return;
    e.preventDefault();
    if (e.repeat) return;
    if (act === 'restart') { newRound(); return; }
    if (act === 'left' || act === 'right') {
      held[act] = true; dasDir = act === 'left' ? -1 : 1; dasTime = 0; arrAcc = 0;
      if (phase === 'play') player.move(dasDir);
      return;
    }
    if (act === 'soft') { held.soft = true; softAcc = 0; return; }
    if (phase !== 'play') return;
    if (act === 'hard') player.hardDrop();
    else if (act === 'cw') rotate(1);
    else if (act === 'ccw') rotate(-1);
    else if (act === 'r180') rotate(2);
    else if (act === 'hold') player.doHold();
  });

  window.addEventListener('keyup', e => {
    if (swallowKeyUp === e.code) { e.preventDefault(); swallowKeyUp = null; return; }
    const act = actionFor(e.code);
    if (!act) return;
    if (e.target.closest && e.target.closest('button')) e.preventDefault(); // keep Space from clicking a focused button
    if (act === 'left' || act === 'right') {
      held[act] = false;
      const mine = act === 'left' ? -1 : 1, other = act === 'left' ? 'right' : 'left';
      if (dasDir === mine) { dasDir = held[other] ? -mine : 0; dasTime = 0; arrAcc = 0; }
    }
    if (act === 'soft') held.soft = false;
  });
  window.addEventListener('blur', resetInput);

  // ---------- loop ----------
  function update(dt) {
    if (phase === 'countdown') {
      const before = Math.ceil(countdown / 500);
      countdown -= dt;
      if (countdown <= 0) { phase = 'play'; setOverlay(); }
      else if (Math.ceil(countdown / 500) !== before) setOverlay();
      return;
    }
    if (phase !== 'play') return;

    if (dasDir) {
      dasTime += dt;
      if (dasTime >= S.das) {
        if (S.arr <= 0) { while (player.move(dasDir)); }
        else { arrAcc += dt; while (arrAcc >= S.arr) { arrAcc -= S.arr; if (!player.move(dasDir)) { arrAcc = 0; break; } } }
      }
    }
    if (held.soft) {
      if (S.sdf >= 41) player.softDropToFloor();
      else {
        softAcc += dt * Math.max(1, S.gravity) * S.sdf / 1000;
        while (softAcc >= 1) { softAcc -= 1; if (!player.drop()) { softAcc = 0; break; } }
      }
    }
    player.tick(dt);

    if (roundMode === 'bot' && opp) {
      opp.tick(dt);
      botAcc += dt;
      const every = 1000 / Math.max(0.1, S.pps);
      while (botAcc >= every && !opp.dead) {
        botAcc -= every;
        const m = B.bestMove(opp);
        if (!m) { opp.dead = true; break; } // nowhere left to put a piece
        B.execute(opp, m);
      }
    } else if (roundMode === 'dummy') {
      dummyAcc += dt;
      if (dummyAcc >= S.dummyEvery * 1000) { dummyAcc = 0; player.receive(Math.round(S.dummyLines)); }
    }
    if (player.dead || (opp && opp.dead)) endRound();
  }

  let last = 0, hudAcc = 0;
  function frame(now) {
    const dt = Math.min(50, now - last);
    last = now;
    update(dt);
    drawRig(player, cvMe, true);
    if (roundMode === 'bot' && opp) drawRig(opp, cvOpp, false);
    hudAcc += dt;
    if (hudAcc > 120) { hudAcc = 0; hud(); }
    requestAnimationFrame(frame);
  }

  // ---------- drawing ----------
  const DIM = { w: 20.8, h: 22.4 };
  function size(cv, small) {
    const rig = cv.closest('.rig');
    const cell = Math.max(9, Math.min(34, Math.floor(Math.min(rig.clientWidth / DIM.w, Math.max(240, innerHeight * (small ? 0.56 : 0.64)) / DIM.h))));
    const dpr = window.devicePixelRatio || 1;
    if (cv._cell === cell && cv._dpr === dpr) return;
    const w = Math.round(cell * DIM.w), h = Math.round(cell * DIM.h);
    Object.assign(cv, { _cell: cell, _dpr: dpr, _w: w, _h: h });
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  const sizeAll = () => { size(cvMe, false); size(cvOpp, true); };
  const sizer = new ResizeObserver(sizeAll);
  sizer.observe($('me'));
  sizer.observe($('them'));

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

  function drawRig(g, cv, mine) {
    const ctx = cv.getContext('2d'), c = cv._cell;
    if (!c || !g) return;
    ctx.clearRect(0, 0, cv._w, cv._h);
    const top = 2.2 * c, bx = 5.75 * c, nx = bx + 10.35 * c, mx = 4.85 * c, mw = 0.6 * c;
    const Y = y => top + (y - E.VISIBLE_TOP) * c;

    ctx.font = `600 ${Math.max(13, Math.round(c * 0.55))}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = '#a2a8b3';
    ctx.fillText('Hold', 0.1 * c, top - 0.35 * c);
    ctx.fillText('Next', nx + 0.1 * c, top - 0.35 * c);

    box(ctx, 0, top, 4.6 * c, 3 * c);
    if (g.hold) miniPiece(ctx, g.hold.p, 0, top, 4.6 * c, 3 * c, c, g.holdUsed ? '#4a4e57' : null);

    box(ctx, nx, top, 4.6 * c, 14.6 * c);
    const q = g.queue.slice(0, 5);
    q.forEach((it, i) => {
      const y = top + i * 2.9 * c;
      if (mine && S.overlays.bag) {
        const prev = i === 0 ? (g.dealt ? g.dealt.bag : it.bag) : q[i - 1].bag;
        if (it.bag !== prev) { ctx.fillStyle = '#ff5747'; ctx.fillRect(nx + 0.25 * c, y + 0.1 * c, 4.1 * c, Math.max(2, 0.1 * c)); }
      }
      miniPiece(ctx, it.p, nx, y + 0.15 * c, 4.6 * c, 2.75 * c, c, null);
    });

    // incoming garbage: red can enter now, orange is still waiting out the delay
    ctx.fillStyle = 'rgba(255,255,255,0.06)'; ctx.fillRect(mx, top, mw, 20 * c);
    let used = 0;
    for (const gb of g.incoming) {
      const h = Math.min(gb.lines, 20 - used);
      if (h <= 0) break;
      ctx.fillStyle = g.time - gb.t >= g.rules.garbageDelay ? '#ff5747' : '#ffb03a';
      ctx.fillRect(mx, top + (20 - used - h) * c + 1, mw, h * c - 2);
      used += h;
    }

    ctx.fillStyle = '#08090b'; ctx.fillRect(bx, top, 10 * c, 20 * c);
    ctx.strokeStyle = 'rgba(255,255,255,0.045)'; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 10; i++) { ctx.moveTo(bx + i * c + 0.5, top); ctx.lineTo(bx + i * c + 0.5, top + 20 * c); }
    for (let i = 1; i < 20; i++) { ctx.moveTo(bx, top + i * c + 0.5); ctx.lineTo(bx + 10 * c, top + i * c + 0.5); }
    ctx.stroke();

    for (let y = E.SPAWN_Y; y < E.H; y++) for (let x = 0; x < E.W; x++) {
      const v = g.board[y][x];
      if (v) mino(ctx, bx + x * c, Y(y), c, COLORS[v]);
    }

    if (!g.dead && g.cur) {
      const cur = g.cur, col = COLORS[cur.p], cells = E.ROT[cur.p][cur.r];
      if (S.overlays.ghost) { const gy = g.ghostY(); for (const [x, y] of cells) ghostCell(ctx, bx + (cur.x + x) * c, Y(gy + y), c, col); }
      for (const [x, y] of cells) mino(ctx, bx + (cur.x + x) * c, Y(cur.y + y), c, col);
      if (mine && S.overlays.center) {
        const n = E.SHAPES[cur.p].n, [ox, oy] = E.CENTER[cur.p], x0 = bx + cur.x * c, y0 = Y(cur.y);
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1;
        ctx.strokeRect(x0 + 0.5, y0 + 0.5, n * c - 1, n * c - 1);
        ctx.setLineDash([]);
        ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x0 + ox * c, y0 + oy * c, Math.max(3, c * 0.17), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();
      }
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(bx - 1, top); ctx.lineTo(bx - 1, top + 20 * c + 1); ctx.lineTo(bx + 10 * c + 1, top + 20 * c + 1); ctx.lineTo(bx + 10 * c + 1, top);
    ctx.stroke();
    if (g.dead) { ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(bx, top, 10 * c, 20 * c); }
  }

  // ---------- text around the boards ----------
  const actTimers = {};
  function showAction(el, ev) {
    if (!ev.kind && !ev.pc) return;
    const parts = [ev.kind];
    if (ev.lines && ev.b2b >= 1) parts.push('B2B ×' + ev.b2b);
    if (ev.combo >= 1) parts.push('Combo ' + ev.combo);
    if (ev.pc) parts.push('Perfect clear');
    if (ev.attack) parts.push('+' + ev.attack);
    el.textContent = parts.filter(Boolean).join(' · ');
    el.classList.add('show');
    clearTimeout(actTimers[el.id]);
    actTimers[el.id] = setTimeout(() => el.classList.remove('show'), 1600);
  }

  const fmtTime = ms => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  function statsHtml(g) {
    const t = g.time / 1000, pps = t > 0 ? g.stats.pieces / t : 0, apm = t > 0 ? g.stats.attack / t * 60 : 0;
    return [['Time', fmtTime(g.time)], ['PPS', pps.toFixed(2)], ['APM', apm.toFixed(1)], ['Sent', g.stats.sent], ['Lines', g.stats.lines],
      ['B2B', g.b2b >= 1 ? '×' + g.b2b : '–'], ['Combo', g.combo >= 1 ? g.combo : '–']]
      .map(([k, v]) => `<span>${k} <b>${v}</b></span>`).join('');
  }
  function hud() {
    if (!player) return;
    $('st-me').innerHTML = statsHtml(player);
    $('st-opp').innerHTML = opp && roundMode === 'bot' ? statsHtml(opp) : '';
    $('kick-info').hidden = !S.overlays.kick;
    $('kick-info').innerHTML = lastKickText || 'Last rotation: none yet.';
    $('bag-info').hidden = !S.overlays.bag;
    const bag = player.snapshot().bag;
    $('bag-info').innerHTML = bag
      ? `7-bag: piece <b>${bag.position} of 7</b> dealt · ` + (bag.remaining.length ? `still to come: <b>${bag.remaining.join(' ')}</b>` : 'bag done, the next piece starts a new one')
      : '';
    $('score').textContent = roundMode === 'bot' ? `Score ${score.you} – ${score.opp}` : '';
    if (roundMode === 'dummy') $('opp-card-text').textContent = `Sends ${Math.round(S.dummyLines)} lines every ${S.dummyEvery} seconds. It can't be topped out, so play until you do.`;
  }

  function oppLabel() {
    const m = roundMode;
    $('opp-name').textContent = m === 'bot' ? 'Bot' : m === 'dummy' ? 'Garbage dummy' : 'Solo';
    $('opp-sub').textContent = m === 'bot' ? `${(+S.pps).toFixed(1)} PPS · same pieces as you` : '';
    $('opp-card-title').textContent = m === 'dummy' ? 'Garbage dummy' : 'Solo practice';
    $('opp-card-text').textContent = m === 'dummy'
      ? `Sends ${Math.round(S.dummyLines)} lines every ${S.dummyEvery} seconds. It can't be topped out, so play until you do.`
      : 'No opponent. Use this to drill openers, spins and the overlays without garbage.';
  }

  function setOverlay() {
    const ov = $('ov'), t = $('ov-title'), x = $('ov-text'), b = $('start');
    if (phase === 'play') { ov.hidden = true; return; }
    ov.hidden = false;
    t.className = '';
    if (phase === 'ready') { t.textContent = 'Ready'; x.textContent = 'Click here, then press Enter to start.'; b.hidden = false; b.textContent = 'Start'; }
    else if (phase === 'countdown') { t.textContent = String(Math.max(1, Math.ceil(countdown / 500))); t.className = 'big'; x.textContent = ''; b.hidden = true; }
    else {
      const sec = player.time / 1000;
      t.textContent = winner === 'you' ? 'You win' : winner === 'opp' ? 'Bot wins' : winner === 'draw' ? 'Draw' : 'Topped out';
      x.textContent = `${player.stats.pieces} pieces · ${(player.stats.pieces / Math.max(sec, 0.001)).toFixed(2)} PPS · ${(player.stats.attack / Math.max(sec, 0.001) * 60).toFixed(1)} APM. Press Enter or R to play again.`;
      b.hidden = false; b.textContent = 'Play again';
    }
  }
  $('start').addEventListener('click', newRound);
  $('me').addEventListener('pointerdown', () => $('me').focus({ preventScroll: true }));

  // ---------- log ----------
  function eventRow(ev) {
    const col = Math.min(...ev.cells.map(c => c[0])) + 1;
    return {
      '#': ev.n,
      Piece: `${ev.piece} ${ev.rot}, col ${col}`,
      Clear: ev.kind || (ev.garbageIn ? `took ${ev.garbageIn} garbage` : '–'),
      Atk: ev.attack ? (ev.cancelled ? `${ev.attack} (${ev.cancelled} blocked)` : String(ev.attack)) : '–',
      Kick: ev.kick ? (ev.kick.test === 1 ? 'test 1' : `test ${ev.kick.test} (${ev.kick.dx}, ${ev.kick.dy})`) : '–',
      Bag: `${ev.bag + 1}.${ev.bagPos}`
    };
  }
  function renderLog() {
    const rows = (player ? player.events : []).slice(-12).reverse().map(eventRow);
    $('log-body').innerHTML = rows.length
      ? rows.map(r => '<tr>' + Object.values(r).map(v => `<td>${esc(v)}</td>`).join('') + '</tr>').join('')
      : '<tr><td colspan="6">No placements yet. Start a round and place a piece.</td></tr>';
  }

  async function copyText(text, label) {
    const boxEl = $('copy-box'), msg = $('copy-msg');
    try {
      await navigator.clipboard.writeText(text);
      boxEl.hidden = true;
      msg.textContent = `${label} copied to your clipboard.`;
    } catch (err) {
      boxEl.hidden = false; boxEl.value = text; boxEl.focus(); boxEl.select();
      msg.textContent = "Couldn't copy automatically here. The text is selected below: press Ctrl+C (Cmd+C on a Mac).";
    }
  }
  $('copy-log').addEventListener('click', () => copyText(JSON.stringify({ seed: player.seed, rules: player.rules, events: player.events }), 'Log'));
  $('copy-pos').addEventListener('click', () => copyText(JSON.stringify(player.snapshot(), null, 1), 'Position'));

  // ---------- settings ----------
  const FIELDS = [['mode', 'mode', 0], ['pps', 'pps', 1], ['dlines', 'dummyLines', 1], ['devery', 'dummyEvery', 1], ['das', 'das', 1], ['arr', 'arr', 1],
    ['sdf', 'sdf', 1], ['grav', 'gravity', 1], ['gdelay', 'garbageDelay', 1], ['mess', 'messiness', 1], ['seed', 'seed', 0]];
  const OVERLAYS = ['center', 'kick', 'bag', 'ghost'];
  function outputs() {
    $('pps-out').textContent = (+S.pps).toFixed(1);
    $('sdf-out').textContent = S.sdf >= 41 ? '∞' : S.sdf + '×';
    $('mess-out').textContent = S.messiness + '%';
    document.querySelectorAll('[data-for]').forEach(r => { r.hidden = r.dataset.for !== S.mode; });
  }
  function renderKeys() {
    $('keys').innerHTML = ACTIONS.map(([a, label]) => `<tr><td>${label}</td><td>${rebinding === a ? 'Press a key… (Esc cancels)' : esc(keyName(S.keys[a]))}</td>` +
      `<td><button type="button" data-act="${a}">${rebinding === a ? 'Cancel' : 'Change'}</button></td></tr>`).join('');
  }
  function syncForm() {
    for (const [id, key] of FIELDS) $(id).value = S[key];
    for (const k of OVERLAYS) $('ov-' + k).checked = !!S.overlays[k];
    outputs();
    renderKeys();
  }
  for (const [id, key, num] of FIELDS) {
    $(id).addEventListener('input', e => {
      const v = e.target.value;
      if (num) { const n = parseFloat(v); if (isNaN(n)) return; S[key] = n; } else S[key] = v.trim();
      save(); outputs();
      if (id === 'pps' && roundMode === 'bot') $('opp-sub').textContent = `${(+S.pps).toFixed(1)} PPS · same pieces as you`;
    });
  }
  for (const k of OVERLAYS) $('ov-' + k).addEventListener('change', e => { S.overlays[k] = e.target.checked; save(); hud(); });
  $('keys').addEventListener('click', e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    rebinding = rebinding === b.dataset.act ? null : b.dataset.act;
    renderKeys();
  });
  $('reset-settings').addEventListener('click', () => { S = merge({}); save(); syncForm(); hud(); });

  // ---------- boot ----------
  window.stackLab = { engine: E, bot: B, get player() { return player; }, get opponent() { return opp; }, get settings() { return S; } };
  function start(d) {
    if (d && d.S) S = merge(d.S);
    if (d && d.score) score = d.score;
    syncForm();
    setupRound();
    phase = 'ready';
    setOverlay();
    sizeAll();
    hud();
    requestAnimationFrame(t => { last = t; requestAnimationFrame(frame); });
  }
  start({});
}
