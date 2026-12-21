// Review file (evaluator/review-data.js, make-review.js) and the built-in demo (review-demo.js).
// Run with: node tests/review.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../evaluator/timeline.js');
const TT = require('../evaluator/adapters/ttrm.js');
const R = require('../evaluator/review-data.js');
const MR = require('../evaluator/make-review.js');
const CONFIG = require('../evaluator/config.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

const ROOT = path.join(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8'));
const tl = TT.rebuildRound(fixture, 0).timeline;
const tlPaths = TT.rebuildRound(fixture, 0, { paths: true }).timeline; // what make-review.js stores
const copy = x => JSON.parse(JSON.stringify(x));

test('pack then unpack gives back exactly the same timeline', () => {
  const packed = copy(R.packTimeline(tl));
  assert.ok(packed.placements.every(r => !('boardBefore' in r)));
  assert.ok(packed.placements.every(r => r.boardAfter.length < 40), 'boards are trimmed');
  assert.ok(MR.sameValue(R.unpackTimeline(packed), tl));
});

test('packing refuses a boardBefore that is not the previous boardAfter', () => {
  const bad = copy(tl);
  bad.placements[5].boardBefore = bad.placements[5].boardBefore.slice();
  bad.placements[5].boardBefore[39] = 'GGGGGGGGG.';
  assert.throws(() => R.packTimeline(bad), /boardBefore is not the previous boardAfter/);
});

test('makeReview: real names by default, anonymized with --anonymize, no IDs either way', () => {
  const plain = MR.makeReview(fixture).file;
  assert.deepStrictEqual(plain.players, ['player', 'opponent']);
  assert.strictEqual(plain.title, 'player vs opponent');
  const anon = MR.makeReview(fixture, { anonymize: true }).file;
  assert.deepStrictEqual(anon.players, MR.ANON_NAMES);
  assert.deepStrictEqual(anon.rounds[0].players.map(p => p.name), MR.ANON_NAMES);
  assert.strictEqual(anon.date, null);
  assert.strictEqual(anon.anonymized, true);
  const text = JSON.stringify(anon);
  for (const s of [fixture.id, ...fixture.replay.leaderboard.map(l => l.id)].filter(Boolean)) assert.ok(!text.includes(s), `found ${s}`);
  assert.ok(!/"(player|opponent)"/.test(JSON.stringify(stringValues(anon))), 'no real names left');
  const demo = MR.makeReview(fixture, { demo: true }).file;
  assert.strictEqual(demo.title, MR.DEMO_TITLE);
});

test('readReviewFile unpacks and validates; refuses a .ttrm with the command to run', () => {
  const file = copy(MR.makeReview(fixture).file);
  const m = R.readReviewFile(file);
  assert.strictEqual(m.rounds.length, 1);
  assert.deepStrictEqual(T.validateTimeline(m.rounds[0]), []);
  assert.ok(MR.sameValue(m.rounds[0], tlPaths));
  assert.throws(() => R.readReviewFile(fixture), /make-review\.js/);
  assert.throws(() => R.readReviewFile({ format: 'other' }), /Not a Stack lab review file/);
  assert.throws(() => R.readReviewFile(Object.assign({}, file, { version: 99 })), /version 99/);
});

test('readReviewFile refuses damaged player lists and falling-piece paths (review files can come from anyone)', () => {
  const file = copy(MR.makeReview(fixture).file);
  assert.throws(() => R.readReviewFile(Object.assign(copy(file), { players: '<b>x</b>' })), /should name two players/);
  const far = copy(file);
  far.rounds[0].placements[3].path.push([far.rounds[0].placements[3].frame, 4, -1e9, 0]);
  assert.throws(() => R.readReviewFile(far), /placement 3's falling-piece path is damaged/);
  const piece = copy(file);
  piece.rounds[0].placements[0].path[0][4] = '<img>';
  assert.throws(() => R.readReviewFile(piece), /falling-piece path is damaged/);
  const noPath = copy(file);
  delete noPath.rounds[0].placements[0].path;
  assert.strictEqual(R.readReviewFile(noPath).rounds.length, 1, 'a placement without a path still loads');
});

test('matchKey ignores names; evalVersion changes with the weights', () => {
  const a = R.readReviewFile(copy(MR.makeReview(fixture).file));
  const b = R.readReviewFile(copy(MR.makeReview(fixture, { anonymize: true }).file));
  assert.strictEqual(R.matchKey(a.rounds), R.matchKey(b.rounds));
  assert.match(R.matchKey(a.rounds), /^[0-9a-f]{8}$/);
  const w = copy(CONFIG.evalFitted);
  const v = R.evalVersion(w);
  w.b2b += 0.01;
  assert.notStrictEqual(R.evalVersion(w), v);
});

// Problems with the falling-piece paths of a timeline's placements (empty if every path ends in its cells).
const ENGINE = require('../js/engine.js');
function pathProblems(t) {
  const bad = [];
  const key = cs => cs.map(c => c.join(',')).sort().join(' ');
  for (const r of t.placements) {
    if (!Array.isArray(r.path) || !r.path.length) { bad.push(`player ${r.player} piece ${r.n}: no path`); continue; }
    let piece = null;
    for (const e of r.path) if (e.length > 4) piece = e[4];
    const [, x, y, rot] = r.path[r.path.length - 1];
    const cells = piece ? ENGINE.ROT[piece][rot].map(([cx, cy]) => [cx + x, cy + y]) : [];
    if (r.path[0].length !== 7) bad.push(`player ${r.player} piece ${r.n}: the spawn entry doesn't give piece, hold and queue`);
    // The queue at spawn: the record's own (taken at the lock) unless a hold from an empty hold moved it on one piece.
    else {
      const emptyHoldSwap = r.path.some((e, k) => k > 0 && e.length === 7 && r.path[0][5] === '' && r.path.slice(0, k).every(f => f.length < 6 || f[5] === ''));
      const spawnNext = r.path[0][6], lockNext = r.next.join('');
      const ok = emptyHoldSwap ? spawnNext.slice(1) === lockNext.slice(0, 4) : spawnNext === lockNext;
      if (!ok) bad.push(`player ${r.player} piece ${r.n}: spawn queue ${spawnNext} doesn't fit the queue at the lock ${lockNext}`);
    }
    if (piece !== r.piece || key(cells) !== key(r.cells)) bad.push(`player ${r.player} piece ${r.n}: path doesn't end in its cells`);
    if (!r.path.every((e, k) => !k || e[0] >= r.path[k - 1][0])) bad.push(`player ${r.player} piece ${r.n}: frames go back`);
    if (r.path[r.path.length - 1][0] > r.frame) bad.push(`player ${r.player} piece ${r.n}: path ends after the lock`);
  }
  return bad;
}

test("make-review keeps a falling-piece path for every placement, and each ends in the placement's cells", () => {
  const m = R.readReviewFile(copy(MR.makeReview(fixture).file));
  assert.deepStrictEqual(pathProblems(m.rounds[0]), []);
  const first = [0, 1].map(p => m.rounds[0].placements.find(r => r.player === p).path[0]);
  assert.ok(first.every(e => e.length === 7 && e[6].length === 5), "each player's first piece gives the starting hold and queue");
});

test("matchStats: one round gives the round's rates; two rounds add up the totals", () => {
  const S = require('../evaluator/stats.js');
  const one = S.matchStats([tl]), round = S.roundStats(tl);
  for (const p of [0, 1]) for (const k of ['apm', 'pps', 'vs', 'app', 'dss', 'attack', 'pieces', 'maxSpike']) assert.strictEqual(one[p][k], round[p][k], k);
  assert.strictEqual(one[0].wins + one[1].wins, 1);
  const two = S.matchStats([tl, tl]);
  assert.strictEqual(two[0].pieces, 2 * round[0].pieces);
  assert.ok(Math.abs(two[0].apm - round[0].apm) < 1e-9);
  assert.strictEqual(two[tl.winner].wins, 2);
});

test('keyMoments: spikes match labelRound, every moment has a placement, time order, no swing in the first 20 s', () => {
  const L = require('../evaluator/labels.js'), E = require('../evaluator/eval.js');
  const lab = L.labelRound(tl), ev = E.evalRound(tl);
  const ms = R.keyMoments(tl, lab, ev, CONFIG);
  assert.deepStrictEqual(ms.filter(m => m.kind === 'spike' || m.kind === 'kill').map(m => m.i), lab.spikes.map(s => s.last));
  assert.ok(ms.every((m, k) => !k || m.t >= ms[k - 1].t));
  assert.ok(ms.every(m => m.i >= 0 && m.i < tl.placements.length));
  assert.ok(ms.some(m => m.kind === 'end' && m.player === 1 - tl.winner));
  // Hand-made points: a 30-point jump at 10 s (too early) and one at 30 s.
  const pt = (frame, p) => ({ frame, t: frame * 1000 / 60, p: [p, 1 - p] });
  const pts = [pt(0, 0.5), pt(540, 0.5), pt(600, 0.8), pt(1700, 0.8), pt(1760, 0.6), pt(1800, 0.45), pt(3000, 0.45)];
  const sw = R.findSwings(pts, CONFIG);
  assert.strictEqual(sw.length, 1);
  assert.deepStrictEqual([sw[0].from, sw[0].to], [3, 5]);
  assert.ok(Math.abs(sw[0].d + 0.35) < 1e-9);
});

test('explainChange: names the parts that moved, in words, with the right side and size', () => {
  const X = require('../evaluator/explain.js');
  const base = { b2b: -1, combo: -1, surge: 0, ready: null, safeRows: 12, height: 8, incoming: 0, dirtyRows: 1, bumpiness: 4, wellRows: 0, recentOutput: 4, attack: 10 };
  const terms = vals => ({ health: { total: 0, space: vals.space || 0, dirtyRows: 0, bumpiness: 0 }, threat: { total: 0, surge: 0, b2b: vals.b2b || 0, combo: 0, wellRows: 0, ready: 0 },
    tempo: { total: 0, pace: vals.pace || 0 }, pressure: { total: 0, netGarbage: 0 } });
  const a = { p: [0.5, 0.5], lines: 0, terms: terms({}), players: [base, base] };
  const b = { p: [0.7, 0.3], lines: 3.1, terms: terms({ space: 2.5, b2b: -0.95, pace: 0.1 }),
    players: [base, Object.assign({}, base, { safeRows: 4, height: 10, incoming: 6, b2b: 3 })] };
  const ex = X.explainChange(a, b, ['A', 'B']);
  assert.deepStrictEqual(ex.items.map(i => i.part), ['space', 'b2b']);
  assert.strictEqual(ex.items[0].favours, 0);
  assert.match(ex.items[0].text, /^B has 4 rows of room left \(was 12; stack 8 → 10, incoming garbage 0 → 6\), in the danger zone$/);
  assert.strictEqual(ex.items[1].favours, 1);
  assert.strictEqual(ex.items[1].text, "B has B2B now (didn't before)");
  assert.ok(Math.abs(ex.small - 0.1) < 1e-9);
  assert.ok(Math.abs(ex.dp - 0.2) < 1e-9);
  assert.deepStrictEqual(X.termSummary(b).map(t => t.label), ['Room and board shape', 'Attack ready', 'Recent output', 'Attack sent']);
});

test('explainChange with M7: speed and the confidence factor are explained, and every window still adds up', () => {
  const X = require('../evaluator/explain.js'), E = require('../evaluator/eval.js');
  const lowMin = Object.assign({}, E.M7, { review: Object.assign({}, CONFIG.review, { whyMinLines: 0 }) });
  const seen = { speed: 0, confidence: 0, early: 0, danger: 0 };
  for (const [cfg, ev] of [[E.M7, E.evalRound(tl)], [E.FITTED, E.evalRound(tl, E.FITTED)]]) {
    const pts = ev.points;
    for (let j = 1; j < pts.length; j++) {
      for (const back of [1, 7, 40]) {
        const a = pts[Math.max(0, j - back)], b = pts[j];
        for (const c of [cfg, Object.assign({}, cfg, { review: lowMin.review })]) {
          const ex = X.explainChange(a, b, ['A', 'B'], c, tl.placements);
          const sum = ex.items.reduce((s, it) => s + it.lines, 0) + ex.small;
          assert.ok(Math.abs(sum - ex.dLines) < 1e-9, `window ${j - back}..${j}: ${sum} vs ${ex.dLines}`);
          for (const it of ex.items) {
            assert.ok(typeof it.text === 'string' && it.text.length > 0 && !it.text.includes('undefined') && !it.text.includes('NaN'), it.text);
            assert.strictEqual(it.favours, it.lines > 0 ? 0 : 1);
            if (it.part === 'speed') { seen.speed++; assert.match(it.text, /speed: /); }
            if (it.part === 'confidence') {
              seen.confidence++;
              assert.strictEqual(cfg, E.M7, 'no confidence item without a confidence factor');
              assert.match(it.text, /^The eval is (surer|less sure) of [AB]'s lead \(×\d\.\d\d → ×\d\.\d\d\)/);
              assert.match(it.short, /^Eval (surer|less sure) ×\d\.\d\d → ×\d\.\d\d/);
              if (/early in a round/.test(it.text)) seen.early++;
              if (/topping out/.test(it.text)) seen.danger++;
            }
          }
        }
      }
    }
  }
  assert.ok(seen.speed > 0 && seen.confidence > 0 && seen.early > 0 && seen.danger > 0, JSON.stringify(seen));
  // With M7 the tempo bar includes speed, and says so.
  assert.strictEqual(X.termSummary(E.evalRound(tl).points[5])[2].label, 'Output and speed');
  // Without a confidence factor, the items are the plain differences, as before.
  const f = E.evalRound(tl, E.FITTED).points, ex = X.explainChange(f[3], f[10], ['A', 'B'], E.FITTED);
  for (const it of ex.items) assert.strictEqual(it.lines, f[10].terms[it.term][it.part] - f[3].terms[it.term][it.part]);
});

test("a hold from an empty hold: the spawn entry has the queue before it, one piece behind the record's", () => {
  const m = R.readReviewFile(copy(MR.makeReview(fixture).file));
  const firstHolds = [0, 1].map(p => m.rounds[0].placements.find(r => r.player === p && r.path.some((e, k) => k > 0 && e.length === 7)));
  const r = firstHolds.find(Boolean);
  assert.ok(r, 'the fixture has a hold');
  const swap = r.path.find((e, k) => k > 0 && e.length === 7);
  assert.strictEqual(r.path[0][5], '', 'hold was empty');
  assert.strictEqual(swap[5], r.path[0][4], 'the spawned piece went to hold');
  assert.strictEqual(swap[4], r.path[0][6][0], 'the next piece came out of the queue');
  assert.strictEqual(r.path[0][6].slice(1), swap[6].slice(0, 4), 'the queue moved on by one');
  assert.strictEqual(swap[6], r.next.join(''), 'after the swap it is the queue the record saw');
});

test('explainChange uses the surge actually released in the window, not the charge held', () => {
  const X = require('../evaluator/explain.js');
  const pl = (o) => Object.assign({ b2b: -1, combo: -1, surge: 0, ready: null, safeRows: 12, height: 8, incoming: 0, dirtyRows: 0, bumpiness: 0, wellRows: 0, recentOutput: 0, attack: 0 }, o);
  const terms = s => ({ health: { total: 0, space: 0, dirtyRows: 0, bumpiness: 0 }, threat: { total: 0, surge: s, b2b: 0, combo: 0, wellRows: 0, ready: 0 },
    tempo: { total: 0, pace: 0 }, pressure: { total: 0, netGarbage: 0 } });
  // A record: who placed it, the surge it released, the charge held after it.
  const rec = (player, surgeReleased = 0, surge = 0) => ({ player, surgeReleased, surge });
  // A window over 3 pieces: B's charge was 13 at the start, rose to 14, then 14 was released.
  const a = { i: 0, p: [0.4, 0.6], lines: 0, terms: terms(-6.4), players: [pl({}), pl({ surge: 13 })] };
  const b = { i: 3, p: [0.5, 0.5], lines: 0, terms: terms(0), players: [pl({}), pl({ surge: 0 })] };
  const placements = [rec(1, 0, 13), rec(1, 0, 14), rec(0), rec(1, 14, 0)];
  assert.strictEqual(X.explainChange(a, b, ['A', 'B'], undefined, placements).items[0].text, 'B released 14 lines of surge (charge 13 → 14 → 0)');
  // One piece: the charge before the release is the start, so no peak is added.
  const a1 = Object.assign({}, a, { i: 2, players: [pl({}), pl({ surge: 14 })] });
  assert.strictEqual(X.explainChange(a1, b, ['A', 'B'], undefined, placements).items[0].text, 'B released 14 lines of surge (charge 14 → 0)');
  // Without placements: no amount is claimed, only the two states.
  assert.strictEqual(X.explainChange(a, b, ['A', 'B']).items[0].text, "B's surge charge 13 → 0");
  // Two releases with a recharge in between, ending charged again.
  const b2 = { i: 6, p: [0.5, 0.5], lines: 0, terms: terms(-2.5), players: [pl({}), pl({ surge: 5 })] };
  const many = [rec(1, 0, 13), rec(1, 0, 14), rec(1, 14, 0), rec(0), rec(1, 0, 9), rec(1, 9, 0), rec(1, 0, 5)];
  assert.strictEqual(X.explainChange(a, b2, ['A', 'B'], undefined, many).items[0].text,
    'B released 14 + 9 = 23 lines of surge in 2 releases (charge 13 → 14 → 0 → 9 → 0 → 5)');
  // The demo's round 2 release, through the real eval points: B's last 7 pieces up to it (the charge rose inside them).
  const E = require('../evaluator/eval.js');
  const dt = fs.readFileSync(path.join(ROOT, 'js', 'review-demo.js'), 'utf8');
  const demo = R.readReviewFile(JSON.parse(dt.slice(dt.indexOf('{'), dt.lastIndexOf('}') + 1))), tl2 = demo.rounds[1], ev = E.evalRound(tl2);
  const ps = tl2.placements;
  const k = ps.findIndex(r => r.surgeReleased > 0 && r.player === 1);
  assert.strictEqual(ps[k].surgeReleased, 7);
  assert.ok(ps[k].frame < tl2.rules.garbagemargin, 'released before the garbage multiplier starts rising');
  const mine = ps.map((r, i) => i).filter(i => ps[i].player === 1 && i <= k).slice(-7);
  const said = X.explainChange(ev.points[mine[0]], ev.points[k + 1], demo.players, undefined, ps).items.find(it => it.part === 'surge');
  assert.strictEqual(said.text, 'Player B released 7 lines of surge (charge 5 → 7 → 0)');
});

// Every string value in an object (not keys).
function stringValues(x, out = []) {
  if (typeof x === 'string') out.push(x);
  else if (Array.isArray(x)) x.forEach(v => stringValues(v, out));
  else if (x && typeof x === 'object') Object.values(x).forEach(v => stringValues(v, out));
  return out;
}

// ---- The built-in demo ----
const demoText = fs.readFileSync(path.join(ROOT, 'js', 'review-demo.js'), 'utf8');
const demoJson = JSON.parse(demoText.slice(demoText.indexOf('{'), demoText.lastIndexOf('}') + 1));

test('the demo is titled "Demo match", anonymized, with no date, and every round is valid', () => {
  assert.strictEqual(demoJson.title, 'Demo match');
  assert.deepStrictEqual(demoJson.players, MR.ANON_NAMES);
  assert.strictEqual(demoJson.anonymized, true);
  assert.strictEqual(demoJson.date, null);
  const m = R.readReviewFile(demoJson);
  assert.ok(m.rounds.length > 0);
  for (const r of m.rounds) assert.deepStrictEqual(r.players.map(p => p.name), MR.ANON_NAMES);
});

// Local replays are gitignored; when present, check the demo leaks nothing from any of them.
const replayDir = path.join(ROOT, 'replays');
function ttrmFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? ttrmFiles(p) : e.name.endsWith('.ttrm') ? [p] : [];
  });
}
const all = ttrmFiles(replayDir);
if (!all.length) {
  console.log('skipped: no replays/ folder (privacy scan and demo match check)');
} else {
  test(`the demo holds no username, user ID, replay ID or replay file name from the ${all.length} replays in replays/`, () => {
    const values = stringValues(demoJson).map(s => s.toLowerCase());
    const found = [];
    for (const f of all) {
      const json = JSON.parse(fs.readFileSync(f, 'utf8'));
      const names = (json.replay.leaderboard || []).map(l => l.username).concat((json.users || []).map(u => u.username)).filter(Boolean);
      const ids = (json.replay.leaderboard || []).map(l => l.id).concat((json.users || []).map(u => u.id), [json.id]).filter(Boolean);
      for (const n of names) {
        const low = n.toLowerCase();
        if (values.some(v => v === low) || demoJson.title.toLowerCase().includes(low)) found.push(`a username (${path.basename(f)})`);
      }
      for (const id of ids.concat(path.basename(f, '.ttrm'))) if (demoText.includes(id)) found.push(`an ID or file name (${path.basename(f)})`);
    }
    assert.deepStrictEqual(found, []);
  });

  test('the demo is exactly one of the replays in replays/, rebuilt (names aside); every path there ends in its cells', () => {
    const demo = R.readReviewFile(demoJson);
    const key = R.matchKey(demo.rounds);
    const top = all.filter(f => path.dirname(f) === replayDir);
    let matched = 0;
    for (const f of top) {
      const json = JSON.parse(fs.readFileSync(f, 'utf8'));
      const tls = json.replay.rounds.map((_, r) => TT.rebuildRound(json, r, { paths: true }).timeline);
      tls.forEach((t, k) => assert.deepStrictEqual(pathProblems(t), [], `${path.basename(f)} round ${k + 1}`));
      if (R.matchKey(tls) !== key) continue;
      matched++;
      tls.forEach((t, k) => {
        t.players.forEach((p, i) => { p.name = MR.ANON_NAMES[i]; });
        assert.ok(MR.sameValue(demo.rounds[k], t), `round ${k + 1} differs`);
      });
    }
    assert.strictEqual(matched, 1);
  });
}

console.log(`\n${passed} tests passed`);
