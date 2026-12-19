const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('../engine.js');
const T = require('../evaluator/timeline.js');
const TT = require('../evaluator/adapters/ttrm.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// One anonymized Tetra League round (players renamed "player" and "opponent"), with its stored stats and end board.
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8'));
const res = TT.rebuildRound(fixture, 0);
const tl = res.timeline;
const recordsOf = p => tl.placements.filter(r => r.player === p);

test('readReplay lists the round, players, game-over reasons and rules', () => {
  const info = TT.readReplay(fixture);
  assert.deepStrictEqual(info.players.map(p => p.name), ['player', 'opponent']);
  assert.strictEqual(info.rounds.length, 1);
  const round = info.rounds[0];
  assert.strictEqual(round.round, 1);
  assert.strictEqual(round.winner, 0);
  assert.deepStrictEqual(round.players.map(p => p.name), ['player', 'opponent']);
  assert.deepStrictEqual(round.players.map(p => p.gameoverreason), ['winner', 'garbagesmash']);
  assert.ok(round.players.every(p => Number.isInteger(p.gameid) && p.frames > 0));
  const r = round.rules;
  assert.strictEqual(r.kickset, 'SRS+');
  assert.strictEqual(r.spinbonuses, 'all-mini+');
  assert.strictEqual(r.combotable, 'multiplier');
  assert.strictEqual(r.b2bcharging, true);
  assert.strictEqual(r.b2bchaining, false);
  assert.strictEqual(r.b2bcharge_at, 4);
  assert.strictEqual(r.b2bcharge_base, 3);
  assert.strictEqual(r.allclear_garbage, 5);
  assert.strictEqual(r.garbagemultiplier, 1);
  assert.strictEqual(r.garbagespeed, 20);
});

test('rebuilt totals and final board match the stored stats', () => {
  assert.deepStrictEqual(TT.checkRound(res), []);
  res.rebuilt.forEach((m, i) => {
    const st = res.stored[i];
    for (const k of ['pieces', 'lines', 'attack', 'sent', 'cleared']) assert.strictEqual(m[k], st[k], `player ${i} ${k}`);
    assert.ok(res.finalBoard[i].match, `player ${i} final board`);
    assert.strictEqual(res.finalBoard[i].rebuilt.length, 40);
  });
  // Pin the numbers too, so a silent change in the engine or the fixture shows up here.
  assert.deepStrictEqual(res.stored.map(s => [s.pieces, s.lines, s.attack, s.sent, s.cleared, s.received]),
    [[56, 33, 36, 35, 13, 15], [42, 22, 19, 15, 7, 35]]);
});

test('received: garbageIn + cancelled + pending = engine total; counted at confirm = stored total', () => {
  for (const p of [0, 1]) {
    const recs = recordsOf(p);
    const identity = recs.reduce((s, r) => s + r.garbageIn + r.cancelled, 0) + res.pendingEnd[p];
    assert.strictEqual(identity, res.rebuilt[p].received, `player ${p} identity`);
    assert.strictEqual(res.rebuilt[p].receivedAtConfirm, res.stored[p].received, `player ${p} received at confirm`);
  }
});

test('the timeline validates, with one record per stored piece in order', () => {
  assert.deepStrictEqual(T.validateTimeline(tl), []);
  assert.strictEqual(tl.source, 'tetrio');
  assert.strictEqual(tl.winner, 0);
  for (const p of [0, 1]) {
    const recs = recordsOf(p);
    assert.strictEqual(recs.length, res.stored[p].pieces);
    recs.forEach((r, k) => {
      assert.strictEqual(r.n, k + 1);
      if (k) assert.ok(r.t > recs[k - 1].t, `player ${p} piece ${r.n} time`);
    });
    assert.strictEqual(recs.reduce((s, r) => s + r.attack, 0), res.stored[p].attack);
    assert.strictEqual(recs.reduce((s, r) => s + r.sent, 0), res.stored[p].sent);
  }
});

test('every record\'s cells are engine.js ROT at its piece, rot, x, y', () => {
  for (const r of tl.placements) {
    const shape = E.ROT[r.piece][E.ROT_NAMES.indexOf(r.rot)].map(([cx, cy]) => [r.x + cx, r.y + cy]);
    const key = c => c.join(',');
    assert.deepStrictEqual(shape.map(key).sort(), r.cells.map(key).sort(), `player ${r.player} piece ${r.n}`);
  }
});

// Rebuild boardAfter from boardBefore without the engine: drop the piece in, clear full rows, push garbage up.
function applyPlacement(before, r, tanks) {
  const rows = before.map(row => row.split(''));
  for (const [x, y] of r.cells) {
    assert.strictEqual(rows[y][x], '.', `player ${r.player} piece ${r.n} lands on a filled cell (${x}, ${y})`);
    rows[y][x] = r.piece;
  }
  const full = rows.filter(row => !row.includes('.'));
  const kept = rows.filter(row => row.includes('.'));
  let out = full.map(() => '.'.repeat(10).split('')).concat(kept);
  for (const g of tanks) {
    for (let k = 0; k < g.amount; k++) {
      out = out.slice(1);
      out.push(Array.from({ length: 10 }, (_, x) => (x >= g.column && x < g.column + g.size ? '.' : 'G')));
    }
  }
  return { rows: out.map(row => row.join('')), lines: full.length, garbageCleared: full.filter(row => row.includes('G')).length };
}

test('board physics: piece + line clears + garbage rows turn boardBefore into boardAfter', () => {
  for (const p of [0, 1]) {
    let garbageCleared = 0;
    recordsOf(p).forEach((r, k) => {
      const tanks = res.tanks[p][k];
      assert.strictEqual(tanks.reduce((s, g) => s + g.amount, 0), r.garbageIn, `player ${p} piece ${r.n} garbageIn`);
      const got = applyPlacement(r.boardBefore, r, tanks);
      assert.strictEqual(got.lines, r.lines, `player ${p} piece ${r.n} lines`);
      assert.deepStrictEqual(got.rows, r.boardAfter, `player ${p} piece ${r.n} boardAfter`);
      garbageCleared += got.garbageCleared;
    });
    assert.strictEqual(garbageCleared, res.stored[p].cleared, `player ${p} garbage rows cleared`);
  }
});

test('a non-T spin (all-mini+) keeps its line clear type; b2b and attack come from the engine', () => {
  const recs = recordsOf(1);
  const r = recs.find(x => x.n === 11);
  assert.strictEqual(r.piece, 'L');
  assert.strictEqual(r.spin, 'mini');
  assert.strictEqual(r.allSpin, true);
  assert.strictEqual(r.lines, 1);
  assert.strictEqual(r.clearType, 'single');
  // A plain single would break B2B and send nothing here; the all-mini single keeps the chain and sends 1.
  const prevClear = recs.slice(0, 10).reverse().find(x => x.lines > 0);
  assert.strictEqual(prevClear.b2b, 0);
  assert.strictEqual(r.b2b, 1);
  assert.strictEqual(r.attack, 1);
  // A T-spin mini single by the same player for comparison: T-spin clear type.
  assert.strictEqual(recs.find(x => x.n === 5).clearType, 'tsms');
});

test('fromTtrm returns one valid timeline per round', () => {
  const tls = TT.fromTtrm(fixture);
  assert.strictEqual(tls.length, 1);
  assert.deepStrictEqual(T.validateTimeline(tls[0]), []);
});

// Local replays are gitignored; check every round of them when they're present.
const replayDir = path.join(__dirname, '..', 'replays');
const files = fs.existsSync(replayDir) ? fs.readdirSync(replayDir).filter(f => f.endsWith('.ttrm')) : [];
if (!files.length) {
  console.log('skipped: no replays/ folder');
} else {
  test(`every round of the ${files.length} replays in replays/ matches its stored stats`, () => {
    const problems = [];
    let rounds = 0;
    for (const f of files) {
      const json = JSON.parse(fs.readFileSync(path.join(replayDir, f), 'utf8'));
      json.replay.rounds.forEach((_, r) => {
        rounds++;
        for (const p of TT.checkRound(TT.rebuildRound(json, r))) problems.push(`${f} round ${r + 1}: ${p}`);
      });
    }
    assert.deepStrictEqual(problems, []);
    console.log(`    (${rounds} rounds)`);
  });
}

console.log(`\n${passed} tests passed`);
