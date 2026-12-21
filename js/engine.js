/* Stack Lab engine: game rules only, no drawing or input.
   Board: 10 wide x 40 tall, y grows DOWNWARD. Rows 20..39 are the visible field,
   rows 0..19 are buffer above it. Pieces spawn with their box top at row 18.
   Every rule lives in a table below so you can change it in one place. */
(function (root) {
  'use strict';

  const W = 10, H = 40, VISIBLE_TOP = 20, SPAWN_Y = 18;
  const PIECES = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];
  const ROT_NAMES = ['0', 'R', '2', 'L'];

  // Spawn orientation of each piece inside its n x n bounding box (x right, y down).
  const SHAPES = {
    I: { n: 4, cells: [[0, 1], [1, 1], [2, 1], [3, 1]] },
    J: { n: 3, cells: [[0, 0], [0, 1], [1, 1], [2, 1]] },
    L: { n: 3, cells: [[2, 0], [0, 1], [1, 1], [2, 1]] },
    O: { n: 2, cells: [[0, 0], [1, 0], [0, 1], [1, 1]] },
    S: { n: 3, cells: [[1, 0], [2, 0], [0, 1], [1, 1]] },
    T: { n: 3, cells: [[1, 0], [0, 1], [1, 1], [2, 1]] },
    Z: { n: 3, cells: [[0, 0], [1, 0], [1, 1], [2, 1]] }
  };

  // ROT[piece][r] = cells for rotation r (0 = spawn, 1 = R, 2 = 180, 3 = L).
  // Each state is the previous one turned clockwise inside the same box,
  // which is exactly how SRS defines its "true rotation" states.
  const ROT = {};
  for (const p of PIECES) {
    const { n, cells } = SHAPES[p];
    const states = [cells];
    for (let r = 1; r < 4; r++) states.push(states[r - 1].map(([x, y]) => [n - 1 - y, x]));
    ROT[p] = states;
  }

  // Rotation center inside the box, in cell units (used by the overlay and by tools).
  const CENTER = { I: [2, 2], O: [1, 1], J: [1.5, 1.5], L: [1.5, 1.5], S: [1.5, 1.5], T: [1.5, 1.5], Z: [1.5, 1.5] };

  // SRS kick tests, written as on tetris.wiki: (dx, dy) with +dy meaning UP.
  // Test 1 is the plain rotation; tests 2-5 are the kicks.
  const KICKS_JLSTZ = {
    '0>1': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
    '1>0': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
    '1>2': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
    '2>1': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
    '2>3': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
    '3>2': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
    '3>0': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
    '0>3': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]]
  };
  const KICKS_I = {
    '0>1': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
    '1>0': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
    '1>2': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
    '2>1': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
    '2>3': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
    '3>2': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
    '3>0': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
    '0>3': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]]
  };
  // 180 rotation is not part of standard SRS. This is a simplified table:
  // check it against the game you're studying before relying on it.
  const KICKS_180 = {
    '0>2': [[0, 0], [0, 1], [1, 1], [-1, 1], [1, 0], [-1, 0]],
    '2>0': [[0, 0], [0, -1], [-1, -1], [1, -1], [-1, 0], [1, 0]],
    '1>3': [[0, 0], [1, 0], [1, 2], [1, 1], [0, 2], [0, 1]],
    '3>1': [[0, 0], [-1, 0], [-1, 2], [-1, 1], [0, 2], [0, 1]]
  };

  // Attack, timing and garbage rules. These are common guideline-style values,
  // not an exact copy of any one game. Change them to match what you're testing.
  const RULES = {
    attack: { single: 0, double: 1, triple: 2, quad: 4, tsZero: 0, tss: 2, tsd: 4, tst: 6, tsmZero: 0, tsms: 0, tsmd: 1 },
    b2bBonus: 1,
    combo: [0, 0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5], // index = combo count (0 = first clear in a row)
    perfectClear: 10,
    gravity: 1,          // rows per second (0 = no gravity)
    lockDelay: 500,      // ms on the ground before locking
    maxLockResets: 15,   // moves/rotations on the ground that restart the lock timer
    garbageDelay: 500,   // ms incoming garbage waits before it can enter
    garbageCap: 8,       // most garbage rows that can enter on one placement
    messiness: 0         // 0..1 chance each garbage row moves its hole
  };

  // Small seeded random generator, so the same seed gives the same pieces.
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function emptyBoard() {
    return Array.from({ length: H }, () => Array(W).fill(null));
  }

  // Works on any board: true if piece p at rotation r, box corner (x, y), overlaps something.
  function collides(board, p, r, x, y) {
    for (const [cx, cy] of ROT[p][r]) {
      const bx = x + cx, by = y + cy;
      if (bx < 0 || bx >= W || by < 0 || by >= H) return true;
      if (board[by][bx]) return true;
    }
    return false;
  }

  // Map string for sharing a board (used in lab.html / index.html links as #map=...).
  // Rows from the BOTTOM up, joined by '/', empty rows on top left out.
  // Each row is 10 characters: '.' empty, a piece letter, or 'G' for garbage.
  function boardToMap(board) {
    const rows = board.map(row => row.map(v => v || '.').join(''));
    while (rows.length && rows[0] === '.'.repeat(W)) rows.shift();
    return rows.reverse().join('/');
  }
  // Returns a board, or null if the string isn't a valid map.
  function mapToBoard(str) {
    const rows = String(str || '').split('/').filter(r => r !== '');
    if (rows.length > H || rows.some(r => !/^[.IJLOSTZG]{10}$/.test(r))) return null;
    const b = emptyBoard();
    rows.forEach((r, i) => { b[H - 1 - i] = [...r].map(ch => ch === '.' ? null : ch); });
    return b;
  }

  const SRS_TABLES = { JLSTZ: KICKS_JLSTZ, I: KICKS_I, r180: KICKS_180 };

  // The list of (dx, dy) tests for rotating piece p from rotation r. dir: 1 = cw, -1 = ccw, 2 = 180.
  // `tables` lets a tool swap in another kick set (e.g. SRS+) later.
  function kickTable(p, r, dir, tables = SRS_TABLES) {
    if (p === 'O') return [[0, 0]];
    const to = (r + dir + 4) % 4;
    return (dir === 2 ? tables.r180 : p === 'I' ? tables.I : tables.JLSTZ)[r + '>' + to];
  }

  // Every kick test for a rotation, in order, with the result of each one.
  // The first test that fits is `used`; tests after it are listed but `tried: false`.
  // `blocked` holds the cells that stop a test, including cells outside the walls or floor.
  function kickTests(board, p, r, dir, x, y, tables) {
    const to = (r + dir + 4) % 4;
    let found = false;
    return kickTable(p, r, dir, tables).map(([dx, dy], i) => {
      const nx = x + dx, ny = y - dy; // tables are +y up, the board is +y down
      const cells = ROT[p][to].map(([cx, cy]) => [nx + cx, ny + cy]);
      const blocked = cells.filter(([bx, by]) => bx < 0 || bx >= W || by < 0 || by >= H || !!board[by][bx]);
      const fits = blocked.length === 0, tried = !found, used = tried && fits;
      if (used) found = true;
      return { test: i + 1, from: r, to, dir, dx, dy, x: nx, y: ny, cells, blocked, fits, tried, used };
    });
  }

  // The 3-corner check for a T at rotation r with box corner (x, y).
  // corners = [TL, TR, BR, BL] around the T's center; walls and floor count as filled.
  // front = how many of the two corners the T points toward are filled.
  function tCorners(board, r, x, y) {
    const cx = x + 1, cy = y + 1;
    const filled = (fx, fy) => fx < 0 || fx >= W || fy >= H || (fy >= 0 && !!board[fy][fx]);
    const corners = [[cx - 1, cy - 1], [cx + 1, cy - 1], [cx + 1, cy + 1], [cx - 1, cy + 1]].map(([a, b]) => filled(a, b));
    const front = [[0, 1], [1, 2], [2, 3], [3, 0]][r].filter(i => corners[i]).length;
    return { corners, count: corners.filter(Boolean).length, front };
  }

  class Game {
    constructor(opts = {}) {
      this.rules = Object.assign({}, RULES, opts.rules || {});
      this.rules.attack = Object.assign({}, RULES.attack, (opts.rules || {}).attack || {});
      this.seed = opts.seed != null ? opts.seed >>> 0 : Math.floor(Math.random() * 2 ** 31);
      this.rand = rng(this.seed);
      this.gRand = rng(this.seed ^ 0x9e3779b9);
      this.board = opts.board ? opts.board.map(r => r.slice()) : emptyBoard();
      this.queue = [];
      this.bagCount = 0;
      this.hold = null;
      this.holdUsed = false;
      this.b2b = -1;    // -1 = no chain, 0 = one difficult clear, n = n bonuses so far
      this.combo = -1;  // -1 = no combo, 0 = first clear, n = n-th clear in a row
      this.incoming = [];
      this.events = [];
      this.time = 0;
      this.dead = false;
      this.lastClear = null;
      this.stats = { pieces: 0, lines: 0, attack: 0, sent: 0, cancelled: 0, received: 0, tspins: 0, quads: 0 };
      this.onAttack = opts.onAttack || null;
      this.onLock = opts.onLock || null;
      this.fillQueue();
      this.spawn();
    }

    fillQueue() {
      while (this.queue.length < 14) {
        const bag = PIECES.slice();
        for (let i = bag.length - 1; i > 0; i--) {
          const j = Math.floor(this.rand() * (i + 1));
          [bag[i], bag[j]] = [bag[j], bag[i]];
        }
        bag.forEach((p, i) => this.queue.push({ p, bag: this.bagCount, pos: i }));
        this.bagCount++;
      }
    }

    spawn(item) {
      if (!item) { item = this.queue.shift(); this.fillQueue(); this.dealt = { bag: item.bag, pos: item.pos }; }
      const p = item.p;
      this.cur = { p, r: 0, x: p === 'O' ? 4 : 3, y: SPAWN_Y, bag: item.bag, pos: item.pos };
      this.lastAction = null;
      this.lastKick = null;
      this.lockTimer = 0;
      this.lockResets = 0;
      this.gravAcc = 0;
      if (this.collides(p, 0, this.cur.x, this.cur.y)) { this.dead = true; return false; }
      if (!this.collides(p, 0, this.cur.x, this.cur.y + 1)) this.cur.y++; // guideline: drop one row on spawn
      this.lowest = this.cur.y;
      return true;
    }

    collides(p, r, x, y) { return collides(this.board, p, r, x, y); }
    onGround() { const c = this.cur; return this.collides(c.p, c.r, c.x, c.y + 1); }
    ghostY() { const c = this.cur; let y = c.y; while (!this.collides(c.p, c.r, c.x, y + 1)) y++; return y; }
    cells(c = this.cur) { return ROT[c.p][c.r].map(([x, y]) => [c.x + x, c.y + y]); }

    // A successful move or rotation restarts the lock timer, up to maxLockResets times.
    afterShift() {
      const c = this.cur;
      if (c.y > this.lowest) { this.lowest = c.y; this.lockResets = 0; }
      if (this.onGround() && this.lockResets < this.rules.maxLockResets) { this.lockTimer = 0; this.lockResets++; }
    }

    move(dx) {
      const c = this.cur;
      if (this.dead || this.collides(c.p, c.r, c.x + dx, c.y)) return false;
      c.x += dx;
      this.lastAction = 'move';
      this.afterShift();
      return true;
    }

    // dir: 1 = clockwise, -1 = counterclockwise, 2 = 180
    rotate(dir) {
      const c = this.cur;
      if (this.dead) return false;
      const k = kickTests(this.board, c.p, c.r, dir, c.x, c.y).find(t => t.used);
      if (!k) return false;
      this.lastKick = { from: c.r, to: k.to, dir, test: k.test, dx: k.dx, dy: k.dy };
      c.r = k.to; c.x = k.x; c.y = k.y;
      this.lastAction = 'rotate';
      this.afterShift();
      return true;
    }

    drop() {
      const c = this.cur;
      if (this.dead || this.collides(c.p, c.r, c.x, c.y + 1)) return false;
      c.y++;
      this.lastAction = 'drop';
      if (c.y > this.lowest) { this.lowest = c.y; this.lockResets = 0; this.lockTimer = 0; }
      return true;
    }

    softDropToFloor() { let n = 0; while (this.drop()) n++; return n; }

    hardDrop() {
      if (this.dead) return null;
      if (this.softDropToFloor() > 0) this.lastAction = 'drop';
      return this.lock();
    }

    doHold() {
      if (this.dead || this.holdUsed) return false;
      const out = { p: this.cur.p, bag: this.cur.bag, pos: this.cur.pos };
      const back = this.hold;
      this.hold = out;
      this.holdUsed = true;
      this.spawn(back || null);
      return true;
    }

    tick(dt) {
      if (this.dead) return;
      this.time += dt;
      if (this.onGround()) {
        this.lockTimer += dt;
        if (this.lockTimer >= this.rules.lockDelay) this.lock();
      } else if (this.rules.gravity > 0) {
        this.gravAcc += dt * this.rules.gravity / 1000;
        while (this.gravAcc >= 1) {
          this.gravAcc -= 1;
          if (!this.drop()) { this.gravAcc = 0; break; }
        }
      }
    }

    // Guideline 3-corner T-spin check. Walls and floor count as filled.
    detectSpin() {
      const c = this.cur;
      if (c.p !== 'T' || this.lastAction !== 'rotate') return null;
      const t = tCorners(this.board, c.r, c.x, c.y);
      if (t.count < 3) return null;
      if (t.front === 2) return 'full';
      const k = this.lastKick;
      if (k && k.dir !== 2 && k.test === 5) return 'full'; // the far kick upgrades a mini
      return 'mini';
    }

    lock() {
      const c = this.cur, p = c.p, R = this.rules, A = R.attack;
      const spin = this.detectSpin();
      const kick = this.lastAction === 'rotate' ? this.lastKick : null;
      const cells = this.cells();
      for (const [x, y] of cells) this.board[y][x] = p;
      const lockOut = cells.every(([, y]) => y < VISIBLE_TOP);

      const full = [];
      for (let y = 0; y < H; y++) if (this.board[y].every(v => v)) full.push(y);
      const lines = full.length;
      if (lines) {
        this.board = this.board.filter((_, y) => !full.includes(y));
        while (this.board.length < H) this.board.unshift(Array(W).fill(null));
      }
      const pc = lines > 0 && this.board.every(row => row.every(v => !v));

      let attack = 0, kind = null;
      if (spin === 'full') {
        attack = [A.tsZero, A.tss, A.tsd, A.tst][lines] || 0;
        kind = ['T-spin', 'T-spin single', 'T-spin double', 'T-spin triple'][lines];
      } else if (spin === 'mini') {
        attack = [A.tsmZero, A.tsms, A.tsmd][lines] || 0;
        kind = ['T-spin mini', 'T-spin mini single', 'T-spin mini double'][lines];
      } else if (lines) {
        attack = [0, A.single, A.double, A.triple, A.quad][lines];
        kind = ['', 'Single', 'Double', 'Triple', 'Quad'][lines];
      }
      let b2bBonus = 0, comboBonus = 0;
      if (lines) {
        if (lines === 4 || spin) { this.b2b++; if (this.b2b >= 1) b2bBonus = R.b2bBonus; } else this.b2b = -1;
        this.combo++;
        comboBonus = R.combo[Math.min(this.combo, R.combo.length - 1)];
        attack += b2bBonus + comboBonus + (pc ? R.perfectClear : 0);
      } else {
        this.combo = -1;
      }

      // The incoming queue as it was before this attack cancels any of it (the loop below edits it in place).
      const pendingBefore = this.incoming.map(g => ({ lines: g.lines, t: Math.round(g.t) }));
      let sent = attack, cancelled = 0;
      while (sent > 0 && this.incoming.length) {
        const g = this.incoming[0], k = Math.min(g.lines, sent);
        g.lines -= k; sent -= k; cancelled += k;
        if (!g.lines) this.incoming.shift();
      }
      const garbageIn = lines ? 0 : this.applyGarbage();

      const s = this.stats;
      s.pieces++; s.lines += lines; s.attack += attack; s.sent += sent; s.cancelled += cancelled;
      if (spin && lines) s.tspins++;
      if (lines === 4) s.quads++;
      this.lastClear = kind ? { kind, lines, spin, b2b: this.b2b, combo: this.combo, pc, attack, t: this.time } : null;

      const ev = {
        n: s.pieces, t: Math.round(this.time), piece: p, rot: ROT_NAMES[c.r], x: c.x, y: c.y, cells,
        spin, kind, kick, lines, attack, sent, cancelled, garbageIn, pendingBefore,
        b2b: this.b2b, combo: this.combo, pc, bag: c.bag, bagPos: c.pos + 1,
        hold: this.hold ? this.hold.p : null,
        next: this.queue.slice(0, 5).map(q => q.p),
        board: this.boardRows()
      };
      this.events.push(ev);
      if (sent > 0 && this.onAttack) this.onAttack(sent, ev);

      this.holdUsed = false;
      if (lockOut) this.dead = true;
      if (!this.dead) this.spawn();
      if (this.onLock) this.onLock(ev);
      return ev;
    }

    receive(lines) {
      if (lines <= 0 || this.dead) return;
      this.incoming.push({ lines, t: this.time, hole: Math.floor(this.gRand() * W) });
    }

    incomingTotal() { return this.incoming.reduce((a, g) => a + g.lines, 0); }

    applyGarbage() {
      const R = this.rules;
      let added = 0;
      while (this.incoming.length && added < R.garbageCap) {
        const g = this.incoming[0];
        if (this.time - g.t < R.garbageDelay) break;
        const n = Math.min(g.lines, R.garbageCap - added);
        let hole = g.hole;
        for (let i = 0; i < n; i++) {
          if (R.messiness > 0 && this.gRand() < R.messiness) hole = Math.floor(this.gRand() * W);
          const top = this.board.shift();
          if (top.some(v => v)) this.dead = true; // stack pushed out of the top
          const row = Array(W).fill('G');
          row[hole] = null;
          this.board.push(row);
        }
        g.lines -= n; g.hole = hole; added += n;
        if (!g.lines) this.incoming.shift();
      }
      this.stats.received += added;
      return added;
    }

    // Rows 18..39 as strings: '.' empty, a piece letter, or 'G' for garbage.
    boardRows() {
      return this.board.slice(SPAWN_Y).map(row => row.map(v => v || '.').join(''));
    }

    // Everything a tool needs to look at the current position.
    snapshot() {
      return {
        board: this.boardRows(),
        current: this.cur ? { piece: this.cur.p, rot: ROT_NAMES[this.cur.r], x: this.cur.x, y: this.cur.y } : null,
        hold: this.hold ? this.hold.p : null, holdUsed: this.holdUsed,
        next: this.queue.slice(0, 5).map(q => q.p),
        bag: this.dealt ? { number: this.dealt.bag, position: this.dealt.pos + 1, remaining: this.bagRemaining() } : null,
        b2b: this.b2b, combo: this.combo, incoming: this.incomingTotal(), dead: this.dead
      };
    }

    // Pieces still to come from the bag currently being dealt (the 7-bag tracker).
    // Held pieces don't count: this follows the order pieces leave the queue.
    bagRemaining() {
      if (!this.dealt) return [];
      return this.queue.filter(q => q.bag === this.dealt.bag).map(q => q.p);
    }
  }

  const api = { W, H, VISIBLE_TOP, SPAWN_Y, PIECES, ROT_NAMES, SHAPES, ROT, CENTER, KICKS_JLSTZ, KICKS_I, KICKS_180, SRS_TABLES, RULES, rng, emptyBoard, collides, kickTable, kickTests, tCorners, boardToMap, mapToBoard, Game };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
