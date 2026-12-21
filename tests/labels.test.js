const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('../js/engine.js');
const T = require('../evaluator/timeline.js');
const SL = require('../evaluator/adapters/stacklab.js');
const L = require('../evaluator/labels.js');
const S = require('../evaluator/stats.js');
const CONFIG = require('../evaluator/config.js');
const { formatRound } = require('../evaluator/print-round.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

const tagsOf = (lab, i, kind) => lab.placements[i].tags.filter(t => t.kind === kind);
const kinds = (lab, i) => lab.placements[i].tags.map(t => t.kind);

// Every number in a stats object is finite, or null where it's not defined.
function assertNoNaN(x, where = 'stats') {
  if (typeof x === 'number') assert.ok(Number.isFinite(x), `${where} is ${x}`);
  else if (Array.isArray(x)) x.forEach((v, i) => assertNoNaN(v, `${where}[${i}]`));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) assertNoNaN(v, `${where}.${k}`);
}

// ---- Synthetic timelines: hand-made records, so each edge case is exact. ----

const EMPTY = Array(T.BOARD_ROWS).fill('..........');
// One record; o overrides any field. t follows frame.
function rec(player, frame, o = {}) {
  return Object.assign({
    round: 1, player, n: 0, t: frame * 1000 / 60, frame,
    piece: 'T', rot: '0', x: 3, y: 20, cells: [[4, 20], [3, 21], [4, 21], [5, 21]], hold: null, next: [],
    spin: null, allSpin: false, lines: 0, clearType: null, allClear: false,
    attack: 0, sent: 0, cancelled: 0, garbageIn: 0, b2b: -1, combo: -1, surge: null, surgeReleased: null,
    boardBefore: EMPTY, boardAfter: EMPTY, pendingBefore: [], opp: { height: 0, pending: 0, b2b: -1, surge: null }
  }, o);
}
// A version 2 timeline from records (numbered here), checked by the validator so the fixtures stay honest.
function timeline(records, ends = [null, null], winner = null) {
  const count = [0, 0];
  const placements = records.slice().sort((a, b) => a.t - b.t).map(r => Object.assign(r, { n: ++count[r.player] }));
  const tl = {
    version: 2, source: 'test', round: 1, rules: {},
    players: [0, 1].map(i => ({ name: `p${i}`, startBoard: EMPTY, end: ends[i] })),
    winner, placements, garbage: []
  };
  assert.deepStrictEqual(T.validateTimeline(tl), []);
  return tl;
}
const send = (player, frame, lines, o = {}) => rec(player, frame, Object.assign({ lines: 1, clearType: 'single', attack: lines, sent: lines }, o));
const spikesOf = tl => L.labelRound(tl).spikes;

test('spike window: a send 59 frames after the last one continues the spike, 60 frames starts a new run', () => {
  assert.strictEqual(CONFIG.spike.gapFrames, 60);
  const joined = spikesOf(timeline([send(0, 100, 5), send(0, 159, 5)]));
  assert.deepStrictEqual(joined.map(s => [s.lines, s.sends, s.firstFrame, s.lastFrame]), [[10, 2, 100, 159]]);
  const split = timeline([send(0, 100, 5), send(0, 160, 5)]);
  assert.deepStrictEqual(spikesOf(split), []);
  assert.deepStrictEqual(L.sendRuns(split, 0).map(s => s.lines), [5, 5]);
});

test('spike window: placements that send nothing neither add to a spike nor keep it going', () => {
  // A fully cancelled clear (attack 4, sent 0) at frame 150 doesn't bridge the 100 -> 170 gap.
  const tl = timeline([send(0, 100, 5), send(0, 150, 0, { attack: 4, cancelled: 4, pendingBefore: [{ lines: 4, readyFrame: 160 }] }), send(0, 170, 5)]);
  assert.deepStrictEqual(L.sendRuns(tl, 0).map(s => s.lines), [5, 5]);
});

test('spike size: 9 lines is not a spike, 10 is (spike.minLines)', () => {
  assert.strictEqual(CONFIG.spike.minLines, 10);
  assert.deepStrictEqual(spikesOf(timeline([send(0, 100, 4), send(0, 120, 5)])), []);
  assert.deepStrictEqual(spikesOf(timeline([send(0, 100, 5), send(0, 120, 5)])).map(s => s.lines), [10]);
  const lab = L.labelRound(timeline([send(0, 100, 5), send(0, 120, 5)]));
  assert.deepStrictEqual(tagsOf(lab, 1, 'spike'), [{ kind: 'spike', spike: 0, lines: 10, attack: 10, kill: false }]);
});

// Player 0 spikes 10 at frames 100-120; player 1 ends as given, after placements `theirs`.
function killCase(end, theirs) {
  return spikesOf(timeline([send(0, 100, 5), send(0, 120, 5), ...theirs], [null, end]))[0].kill;
}
const tookGarbage = frame => rec(1, frame, { garbageIn: 3 });

test('kill-spike: the opponent topped out or was pushed out within 180 frames, having taken garbage', () => {
  assert.strictEqual(CONFIG.killSpike.windowFrames, 180);
  const died = (frame, reason = 'garbage') => ({ frame, t: frame * 1000 / 60, reason });
  assert.strictEqual(killCase(died(300), [tookGarbage(300)]), true);              // 180 frames after the last send
  assert.strictEqual(killCase(died(301), [tookGarbage(301)]), false);             // 181: too late
  assert.strictEqual(killCase(died(300, 'topout'), [tookGarbage(250)]), true);    // topout counts too
  assert.strictEqual(killCase(died(300, 'disconnect'), [tookGarbage(300)]), false);
  assert.strictEqual(killCase(died(300), [rec(1, 300)]), false);                  // took no garbage
  assert.strictEqual(killCase(died(300), [tookGarbage(90), rec(1, 300)]), false); // only before the first send
  assert.strictEqual(killCase(died(300), [tookGarbage(100)]), true);              // at the first send counts
  assert.strictEqual(killCase(null, [tookGarbage(300)]), false);                  // no end recorded: reason unknown
});

test('B2B: start, continue (also by more than 1), break, and break of a one-clear chain', () => {
  const tl = timeline([
    rec(0, 10, { lines: 2, clearType: 'tsd', spin: 'full', b2b: 1, combo: 0 }),  // starts above 0 (like an All Clear bonus)
    rec(0, 20, { lines: 4, clearType: 'quad', b2b: 3, combo: 1 }),
    rec(0, 30, { b2b: 3 }),                                                       // no clear: b2b unchanged, no tag
    rec(0, 40, { lines: 1, clearType: 'single', b2b: -1, combo: 0 }),
    rec(0, 50, { lines: 4, clearType: 'quad', b2b: 0, combo: 1 }),
    rec(0, 60, { lines: 1, clearType: 'single', b2b: -1, combo: 2 })
  ]);
  const lab = L.labelRound(tl);
  const b2b = i => tagsOf(lab, i, 'b2b').map(t => [t.what, t.level, t.from]);
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(b2b), [
    [['start', 1, -1]], [['continue', 3, 1]], [], [['break', -1, 3]], [['start', 0, -1]], [['break', -1, 0]]
  ]);
  assert.deepStrictEqual([0, 1, 3, 4, 5].map(i => tagsOf(lab, i, 'combo').map(t => t.level)), [[], [1], [], [1], [2]]);
});

test('surge: charge, release with the engine amount (7, not the previous charge 6), no release label without it', () => {
  const tl = timeline([
    rec(0, 10, { lines: 2, clearType: 'tsd', spin: 'full', b2b: 3, combo: 0, surge: 0, surgeReleased: 0 }),
    rec(0, 20, { lines: 2, clearType: 'tsd', spin: 'full', b2b: 4, combo: 1, surge: 4, surgeReleased: 0 }),
    rec(0, 30, { lines: 2, clearType: 'tsd', spin: 'full', b2b: 6, combo: 2, surge: 6, surgeReleased: 0 }),
    rec(0, 40, { lines: 1, clearType: 'single', b2b: -1, combo: 3, surge: 0, surgeReleased: 7, attack: 8, sent: 8 }),
    rec(1, 10, { lines: 2, clearType: 'tsd', spin: 'full', b2b: 4, combo: 0, surge: 4, surgeReleased: null }),
    rec(1, 20, { lines: 1, clearType: 'single', b2b: -1, combo: 1, surge: 0, surgeReleased: null })
  ]);
  const lab = L.labelRound(tl);
  const surge = i => tagsOf(lab, i, 'surge');
  const mine = tl.placements.map((r, i) => i).filter(i => tl.placements[i].player === 0);
  const theirs = tl.placements.map((r, i) => i).filter(i => tl.placements[i].player === 1);
  assert.deepStrictEqual(mine.map(surge), [
    [], [{ kind: 'surge', what: 'charge', level: 4, from: 0 }], [{ kind: 'surge', what: 'charge', level: 6, from: 4 }],
    [{ kind: 'surge', what: 'release', amount: 7 }]
  ]);
  assert.deepStrictEqual(theirs.map(i => surge(i).map(t => t.what)), [['charge'], []]); // surgeReleased null: no release
  const st = S.roundStats(tl);
  assert.deepStrictEqual([st[0].surgeReleases, st[0].surgeReleased], [1, 7]);
  assert.deepStrictEqual([st[1].surgeReleases, st[1].surgeReleased], [null, null]);
  assert.deepStrictEqual(lab.ends.map(e => e.surgeHeld), [0, 0]);
});

test('surge: no surge labels when the records have no surge data (Stack lab)', () => {
  const lab = L.labelRound(timeline([rec(0, 10, { lines: 4, clearType: 'quad', b2b: 0, combo: 0 })]));
  assert.ok(!kinds(lab, 0).includes('surge'));
});

test('clear names: T-spins, minis, non-T spins, spins with no lines', () => {
  const name = o => L.clearName(rec(0, 0, o));
  assert.strictEqual(name({ lines: 4 }), 'quad');
  assert.strictEqual(name({ spin: 'full', lines: 2 }), 'T-spin double');
  assert.strictEqual(name({ spin: 'mini', lines: 1 }), 'T-spin mini single');
  assert.strictEqual(name({ piece: 'L', spin: 'mini', allSpin: true, lines: 1 }), 'L-spin mini single');
  assert.strictEqual(name({ spin: 'full', lines: 0 }), 'T-spin');
  assert.strictEqual(name({ piece: 'Z', spin: 'mini', allSpin: true, lines: 0 }), 'Z-spin mini');
});

test('a player with 0 pieces (disconnect): no NaN or Infinity, rates 0, ratios null', () => {
  const tl = timeline([send(0, 100, 4), rec(0, 200)],
    [{ frame: 300, t: 5000, reason: 'winner' }, { frame: 0, t: 0, reason: 'disconnect' }], 0);
  const st = S.roundStats(tl);
  assertNoNaN(st);
  const gone = st[1];
  assert.deepStrictEqual([gone.pieces, gone.seconds, gone.apm, gone.pps, gone.vs, gone.dss], [0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual([gone.app, gone.dsp, gone.gbe, gone.cheese], [null, null, null, null]);
  assert.deepStrictEqual([gone.topB2b, gone.topCombo, gone.maxSpike, gone.surgeReleases], [-1, -1, 0, null]);
  // The other player: 2 pieces, 4 attack in 5 s.
  assert.deepStrictEqual([st[0].seconds, st[0].apm, st[0].pps, st[0].app], [5, 48, 0.4, 2]);
  const lab = L.labelRound(tl);
  assert.deepStrictEqual(lab.ends.map(e => e.reason), ['winner', 'disconnect']);
  const text = formatRound(tl);
  assert.ok(!/NaN|Infinity/.test(text), text);
  assert.ok(text.includes('disconnected'));
});

test('pieces but no attack: APP is 0, cheese index is null (VS / APM has no value)', () => {
  const st = S.roundStats(timeline([rec(0, 30), rec(0, 60)], [{ frame: 60, t: 1000, reason: null }, null]));
  assertNoNaN(st);
  assert.deepStrictEqual([st[0].apm, st[0].app, st[0].cheese], [0, 0, null]);
  assert.strictEqual(st[1].seconds, 0); // no end and no pieces: 0 seconds
});

// ---- A real Stack lab game through the adapter. ----

function boardFrom(rows) {
  const b = E.emptyBoard();
  rows.forEach((r, i) => {
    const y = E.H - rows.length + i;
    [...r].forEach((ch, x) => { b[y][x] = ch === '.' ? null : 'G'; });
  });
  return b;
}
const rowsOf = board => board.slice(E.SPAWN_Y).map(row => row.map(v => v || '.').join(''));

test('a Stack lab game: B2B, combo, spike, garbage taken, garbage rows cleared, end from the clock', () => {
  const rules = { gravity: 0, lockDelay: 1e12 };
  // A: two quads into the well in column 9, then an L single on the row left over. 'X' cells are 'G' here.
  const startA = boardFrom(['XXXXXXX...'].concat(Array(8).fill('XXXXXXXXX.')));
  let a = null, b = null;
  a = new E.Game({ seed: 1, board: startA, rules, onAttack: n => b.receive(n) });
  b = new E.Game({ seed: 2, rules, onAttack: n => a.receive(n) });
  const at = ms => { a.tick(ms - a.time); b.tick(ms - b.time); };
  const put = (g, p, r, x) => { g.cur = { p, r, x, y: 20, bag: 0, pos: 0 }; g.hardDrop(); };
  at(100); put(a, 'I', 1, 7);  // quad: B2B on, sends 4
  at(200); put(a, 'I', 1, 7);  // quad: B2B x1, combo 1, sends 5
  at(300); put(a, 'L', 0, 7);  // single: B2B broken, combo 2, sends 1 -> a 10-line spike over frames 6-18
  at(1000); put(b, 'O', 0, 0); // garbage enters B
  const tl = SL.fromStackLab({
    rules: a.rules,
    players: [{ name: 'A', events: a.events, startBoard: rowsOf(startA), time: a.time, dead: a.dead },
      { name: 'B', events: b.events, time: b.time, dead: b.dead }]
  });
  assert.deepStrictEqual(T.validateTimeline(tl), []);

  const lab = L.labelRound(tl);
  const [A1, A2, A3, B1] = tl.placements;
  assert.deepStrictEqual([A1, A2, A3].map(r => [r.lines, r.attack, r.b2b, r.combo]), [[4, 4, 0, 0], [4, 5, 1, 1], [1, 1, -1, 2]]);
  assert.deepStrictEqual(kinds(lab, 0), ['clear', 'b2b']);
  assert.deepStrictEqual(kinds(lab, 1), ['clear', 'b2b', 'combo']);
  assert.deepStrictEqual(kinds(lab, 2), ['clear', 'b2b', 'combo', 'spike']);
  assert.deepStrictEqual(tagsOf(lab, 2, 'b2b')[0], { kind: 'b2b', what: 'break', level: -1, from: 1 });
  assert.deepStrictEqual(lab.spikes.map(s => [s.player, s.lines, s.sends, s.firstFrame, s.lastFrame, s.kill]), [[0, 10, 3, 6, 18, false]]);
  assert.ok(B1.garbageIn > 0);
  assert.deepStrictEqual(tagsOf(lab, 3, 'garbageIn'), [{ kind: 'garbageIn', lines: B1.garbageIn }]);

  const st = S.roundStats(tl);
  assertNoNaN(st);
  assert.deepStrictEqual(tl.players.map(p => p.end), [{ frame: 60, t: 1000, reason: null }, { frame: 60, t: 1000, reason: null }]);
  assert.deepStrictEqual([st[0].garbageCleared, st[0].topB2b, st[0].topCombo, st[0].maxSpike, st[0].spikes, st[0].surgeReleases], [9, 1, 2, 10, 1, null]);
  assert.deepStrictEqual([st[0].seconds, st[0].apm, st[0].pps, st[0].vs], [1, 600, 3, 1900]);
  assert.deepStrictEqual(st[0].bySpin.none, [0, 1, 0, 0, 2]);
});

test('an All Clear gets its own tag', () => {
  const start = boardFrom(['....XXXXXX']);
  const g = new E.Game({ seed: 1, board: start });
  g.cur = { p: 'I', r: 0, x: 0, y: 20, bag: 0, pos: 0 };
  g.hardDrop();
  const tl = SL.fromStackLab({ rules: g.rules, players: [{ events: g.events, startBoard: rowsOf(start), time: g.time }, { events: [] }] });
  const lab = L.labelRound(tl);
  // Stack lab's rules: an All Clear single sends 10 (a spike on its own) and doesn't start B2B.
  assert.deepStrictEqual(kinds(lab, 0), ['clear', 'allClear', 'spike']);
  assert.strictEqual(S.roundStats(tl)[0].allClears, 1);
});

test('the version 1 self top-out fixture: time from the last piece, cause unknown, no kill-spike', () => {
  const v1 = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stacklab-self-topout.json'), 'utf8'));
  const lab = L.labelRound(v1);
  assert.deepStrictEqual(lab.spikes, []);
  assert.deepStrictEqual(lab.ends.map(e => [e.reason, e.frame, e.fromLastPiece]), [[null, 2301, true], ['winner', 2300, true]]);
  assert.ok(lab.placements.every(p => !p.tags.some(t => t.kind === 'surge')));
  const st = S.roundStats(v1);
  assertNoNaN(st);
  assert.deepStrictEqual(st.map(s => s.seconds), [2301 / 60, 2300 / 60]);
  assert.deepStrictEqual(st.map(s => [s.pieces, s.attack, s.sent, s.maxSpike]), [[35, 9, 8, 4], [46, 6, 6, 4]]);
  const text = formatRound(v1);
  assert.ok(text.includes('lost, cause not recorded') && text.includes('time taken from the last piece'), text);
});

console.log(`\n${passed} tests passed`);
