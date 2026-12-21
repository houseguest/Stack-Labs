// review.html opening a .ttrm itself: the browser scripts, run the way the page loads them (no require, no module,
// the engine from vendor/teto-engine.js), must give exactly the review file make-review.js gives.
// Also: checkReplay's messages, and a round that fails its checks is reported on its own.
// Run with: node tests/browser-review.test.js   (about 10 s with the replays in replays/)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const MR = require('../evaluator/make-review.js');
const TT = require('../evaluator/adapters/ttrm.js');

const ROOT = path.join(__dirname, '..');
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// The scripts review.html loads, in its order (draw.js and the page itself need a DOM and are left out).
function pageScripts() {
  const html = fs.readFileSync(path.join(ROOT, 'review.html'), 'utf8');
  return [...html.matchAll(/<script src="([^"?]+)(?:\?v=[^"]*)?"><\/script>/g)].map(m => m[1]) // ?v= is the cache-busting stamp
    .filter(src => !['js/draw.js', 'js/review.js', 'js/review-demo.js'].includes(src));
}

// A fresh browser-like global with those scripts loaded.
function browser() {
  const ctx = { console, setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const src of pageScripts()) vm.runInContext(fs.readFileSync(path.join(ROOT, src), 'utf8'), ctx, { filename: src });
  return ctx;
}
const win = browser();
const copy = x => JSON.parse(JSON.stringify(x));

test('review.html loads the engine bundle, the adapter and the review builder', () => {
  const srcs = pageScripts();
  for (const s of ['vendor/teto-engine.js', 'evaluator/adapters/ttrm.js', 'evaluator/build-review.js']) assert.ok(srcs.includes(s), s);
  assert.ok(srcs.indexOf('vendor/teto-engine.js') < srcs.indexOf('evaluator/adapters/ttrm.js'));
  assert.strictEqual(typeof win.TetoEngine.Engine, 'function');
  assert.strictEqual(typeof win.StackBuildReview.runReview, 'function');
});

test('the bundle is of the pinned @haelp/teto version and carries its license notices', () => {
  const head = fs.readFileSync(path.join(ROOT, 'vendor', 'teto-engine.js'), 'utf8').slice(0, 6000);
  const pinned = require('../package.json').dependencies['@haelp/teto'];
  assert.ok(head.includes(`@haelp/teto ${pinned} (MIT)`), 'teto version in the header');
  assert.ok(head.includes('Copyright (c) 2025 halp'), "Triangle.js's license");
  assert.ok(/chalk [\d.]+ \(MIT\)/.test(head) && head.includes('Sindre Sorhus'), "chalk's license");
});

// Runs the page's own builder (runReview, small slices) in the browser global.
async function browserReview(json, opts = {}) {
  const progress = [];
  const out = await win.StackBuildReview.runReview(copy(json), Object.assign({ onProgress: p => progress.push(p), budgetMs: 2 }, opts));
  return { out: copy(out), progress: copy(progress) }; // out of the sandbox's realm, so deepStrictEqual compares values only
}

// Exactly the same file as make-review.js: same JSON text, and every round unpacks the same.
async function sameAsNode(json, label) {
  const node = MR.makeReview(json);
  assert.deepStrictEqual(node.problems, [], `${label}: make-review.js refuses it`);
  const { out, progress } = await browserReview(json);
  assert.strictEqual(out.error, null, label);
  assert.deepStrictEqual(out.failed, [], `${label}: failed rounds`);
  assert.strictEqual(JSON.stringify(out.file), JSON.stringify(node.file), `${label}: review file differs`);
  assert.ok(progress.length > 1, `${label}: progress was reported`);
  assert.ok(progress.every((p, k) => !k || p.done >= progress[k - 1].done) && progress[progress.length - 1].done <= progress[0].total);
  return out;
}

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8'));

test('the fixture: the browser gives exactly make-review.js\'s file, in slices, with progress', async () => {
  const out = await sameAsNode(fixture, 'fixture');
  assert.deepStrictEqual(out.winners, [0]);
  // And the page reads it back like any review file.
  const m = win.StackReviewData.readReviewFile(out.file);
  assert.strictEqual(m.rounds.length, 1);
});

test("the page's eval (M7 by default), key moments and Why explanations are exactly Node's", async () => {
  const E = require('../evaluator/eval.js'), X = require('../evaluator/explain.js'), R = require('../evaluator/review-data.js');
  const L = require('../evaluator/labels.js'), CONFIG = require('../evaluator/config.js');
  const tlNode = R.readReviewFile(MR.makeReview(fixture).file).rounds[0];
  const tlPage = win.StackReviewData.readReviewFile((await browserReview(fixture)).out.file).rounds[0];
  const evNode = E.evalRound(tlNode), evPage = win.StackEval.evalRound(tlPage);
  assert.deepStrictEqual(copy(evNode.config), CONFIG.evalM7);
  assert.strictEqual(JSON.stringify(evPage), JSON.stringify(evNode), 'evalRound differs');
  assert.strictEqual(JSON.stringify(win.StackEval.evalRound(tlPage, win.StackEval.FITTED)), JSON.stringify(E.evalRound(tlNode, E.FITTED)), 'evalFitted differs');
  assert.strictEqual(JSON.stringify(win.StackReviewData.keyMoments(tlPage, win.StackLabels.labelRound(tlPage), evPage, win.StackEvalConfig)),
    JSON.stringify(R.keyMoments(tlNode, L.labelRound(tlNode), evNode, CONFIG)), 'key moments differ');
  const pts = evNode.points, ptsPage = evPage.points;
  let items = 0;
  for (let j = 1; j < pts.length; j++) {
    for (const back of [1, 7, 40]) {
      const i = Math.max(0, j - back);
      const node = X.explainChange(pts[i], pts[j], ['A', 'B'], E.DEFAULT, tlNode.placements);
      const page = win.StackExplain.explainChange(ptsPage[i], ptsPage[j], ['A', 'B'], win.StackEval.DEFAULT, tlPage.placements);
      assert.strictEqual(JSON.stringify(page), JSON.stringify(node), `Why ${i}..${j} differs`);
      items += node.items.length;
    }
    assert.strictEqual(JSON.stringify(win.StackExplain.termSummary(ptsPage[j])), JSON.stringify(X.termSummary(pts[j])));
  }
  assert.ok(items > 0);
});

const replayDir = path.join(ROOT, 'replays');
const files = fs.existsSync(replayDir) ? fs.readdirSync(replayDir).filter(f => f.endsWith('.ttrm')) : [];
if (!files.length) console.log('skipped: no replays/ folder (browser against make-review.js on every replay)');
else {
  test(`every replay directly in replays/ (${files.length}): the browser gives exactly make-review.js's file`, async () => {
    for (const f of files) await sameAsNode(JSON.parse(fs.readFileSync(path.join(replayDir, f), 'utf8')), f);
  });
}

// A two-round match made from the fixture's round, with round 2's stored stats changed so its checks fail.
function twoRounds() {
  const j = copy(fixture);
  j.replay.rounds.push(copy(j.replay.rounds[0]));
  return j;
}

test('a round that fails its checks: reported with its problems, the other rounds still reviewed', async () => {
  const j = twoRounds();
  j.replay.rounds[1][0].replay.results.stats.piecesplaced += 1;
  const { out } = await browserReview(j);
  assert.strictEqual(out.error, null);
  assert.deepStrictEqual(out.failed.map(x => x.round), [2]);
  assert.ok(out.failed[0].problems.some(p => /pieces rebuilt 56, stored 57/.test(p)), out.failed[0].problems.join('; '));
  assert.deepStrictEqual(out.file.rounds.map(tl => tl.round), [1]);
  assert.deepStrictEqual(out.winners, [0, 0]);
  // Node refuses the whole file for the same problem.
  const node = MR.makeReview(j);
  assert.strictEqual(node.file, null);
  assert.ok(node.problems.some(p => /^round 2: player 0: pieces rebuilt 56, stored 57/.test(p)));
  // Inputs that break the engine's run are caught per round too.
  const k = twoRounds();
  k.replay.rounds[0][1].replay.events = k.replay.rounds[0][1].replay.events.filter(e => e.type !== 'full');
  k.replay.rounds[0][1].replay.events.splice(3, 0, { frame: 5, type: 'keydown', data: null });
  const res = (await browserReview(k)).out;
  assert.deepStrictEqual(res.failed.map(x => x.round), [1]);
  assert.deepStrictEqual(res.file.rounds.map(tl => tl.round), [2]);
});

test('every round failing: no file, every round listed', async () => {
  const j = twoRounds();
  for (const rd of j.replay.rounds) rd[1].replay.results.stats.lines += 1;
  const { out } = await browserReview(j);
  assert.strictEqual(out.file, null);
  assert.deepStrictEqual(out.failed.map(x => x.round), [1, 2]);
});

test('cancelling stops the work', async () => {
  let calls = 0;
  const { out } = await browserReview(fixture, { isCancelled: () => ++calls > 2 });
  assert.deepStrictEqual(out, { cancelled: true });
});

// checkReplay: one clear message per kind of file the page can't review.
const kindOf = j => { const c = win.StackTtrm.checkReplay(j); return c.error ? c.error.kind : null; };
const msgOf = j => win.StackTtrm.checkReplay(j).error.message;
// Each player's option sets in round 1 (the end event's and the starting ones, which override them), changed together.
const opts = (j, i) => j.replay.rounds[0].filter((p, k) => i === undefined || k === i).flatMap(p => [p.replay.events.find(e => e.type === 'end').data.options, p.replay.options]);

test('checkReplay: wrong files, single-player and old-format replays', () => {
  assert.strictEqual(kindOf(null), 'notReplay');
  assert.strictEqual(kindOf([1, 2]), 'notReplay');
  assert.strictEqual(kindOf({ format: 'stacklab-review' }), 'notReplay');
  assert.strictEqual(kindOf({ id: 'x', gamemode: '40l', version: 1, replay: { frames: 10, events: [], options: {}, results: {} } }), 'singlePlayer');
  assert.match(msgOf({ gamemode: 'blitz', version: 1, replay: { frames: 1, events: [] } }), /single-player replay \(Blitz\)/);
  assert.strictEqual(kindOf({ _id: 'x', ismulti: true, endcontext: [], data: [], gametype: 'league' }), 'oldFormat');
  assert.strictEqual(kindOf({ _id: 'x', ismulti: false, endcontext: {}, data: {}, gametype: '40l' }), 'singlePlayer');
});

test('checkReplay: format versions, other game modes, player count', () => {
  assert.strictEqual(kindOf(fixture), null);
  assert.deepStrictEqual(copy(win.StackTtrm.checkReplay(fixture).warnings), []);
  assert.match(msgOf(Object.assign(copy(fixture), { version: 2 })), /replay format version 2\. This page only reads version 1/);
  const noVersion = copy(fixture); delete noVersion.version;
  assert.strictEqual(kindOf(noVersion), 'formatVersion');
  assert.match(msgOf(Object.assign(copy(fixture), { gamemode: 'zenith' })), /^This is a "zenith" replay\. This page reviews Tetra League matches only/);
  assert.match(msgOf(Object.assign(copy(fixture), { gamemode: null })), /probably a custom room/);
  const three = copy(fixture);
  three.replay.leaderboard.push(Object.assign({}, three.replay.leaderboard[0], { id: 'someone-else' }));
  assert.strictEqual(kindOf(three), 'players');
});

test('checkReplay: older rules, different rules, newer game versions, board size', () => {
  const older = copy(fixture);
  opts(older).forEach(o => { o.version = 17; o.b2bcharging = false; });
  assert.match(msgOf(older), /older TETR\.IO rules \(game version 17; Season 2 is version 19\)/);
  const different = copy(fixture);
  opts(different, 1).forEach(o => { o.spinbonuses = 'T-spins'; });
  assert.match(msgOf(different), /Round 1 wasn't played with Season 2 Tetra League rules \(different: spinbonuses\)/);
  const newer = copy(fixture);
  opts(newer).forEach(o => { o.version = 20; });
  const c = win.StackTtrm.checkReplay(newer);
  assert.strictEqual(c.error, null);
  assert.strictEqual(c.warnings.length, 1);
  assert.match(c.warnings[0], /newer TETR\.IO game version \(20\)/);
  const board = copy(fixture);
  opts(board, 0)[0].boardwidth = 12;
  assert.strictEqual(kindOf(board), 'board');
});

test('checkReplay: damaged files and size limits', () => {
  const noEnd = copy(fixture);
  noEnd.replay.rounds[0][0].replay.events = noEnd.replay.rounds[0][0].replay.events.filter(e => e.type !== 'end');
  assert.match(msgOf(noEnd), /has no end, so the file is damaged or cut short/);
  const noResults = copy(fixture);
  delete noResults.replay.rounds[0][1].replay.results;
  assert.strictEqual(kindOf(noResults), 'broken');
  const stranger = copy(fixture);
  stranger.replay.rounds[0][1].id = 'nobody';
  assert.strictEqual(kindOf(stranger), 'broken');
  const long = copy(fixture);
  long.replay.rounds[0][0].replay.frames = TT.LIMITS.frames + 1;
  assert.strictEqual(kindOf(long), 'tooBig');
  const many = copy(fixture);
  while (many.replay.rounds.length <= TT.LIMITS.rounds) many.replay.rounds.push(many.replay.rounds[0]);
  assert.strictEqual(kindOf(many), 'tooBig');
  assert.strictEqual(kindOf(Object.assign(copy(fixture), { replay: Object.assign(copy(fixture.replay), { rounds: [] }) })), 'broken');
});

test('make-review.js runs the same file check', () => {
  const r = MR.makeReview(Object.assign(copy(fixture), { gamemode: 'zenith' }));
  assert.strictEqual(r.file, null);
  assert.match(r.problems[0], /"zenith" replay/);
});

(async () => {
  for (const [name, fn] of tests) {
    await fn();
    passed++;
    console.log('ok  ' + name);
  }
  console.log(`\n${passed} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
