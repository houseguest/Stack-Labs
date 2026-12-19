const assert = require('assert');
const SP = require('../evaluator/split.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

// ---- 1: the split ----

// Synthetic matches: m(file, folder, players, rounds).
const m = (file, folder, players, rounds = 5) => ({ file, folder, replayId: 'id-' + file, players, rounds });
function synthetic() {
  const out = [
    m('old1', 'old', ['me', 'a']), m('old2', 'old', ['me', 'b']),
    m('linked', 'pool', ['a', 'x']),              // shares a with old1: forced to learning
    m('chain1', 'pool', ['c', 'd']), m('chain2', 'pool', ['d', 'e']), m('chain3', 'pool', ['e', 'f']),
    m('top1', 'top', ['t1', 't2']), m('top2', 'top', ['t1', 't3'])
  ];
  for (let i = 0; i < 16; i++) out.push(m('solo' + i, 'pool', ['p' + i, 'q' + i]));
  return out;
}

test('split: linked matches stay together, groups linked to the old matches go to learning', () => {
  const s = SP.makeSplit(synthetic());
  const by = Object.fromEntries(s.files.map(f => [f.file, f]));
  assert.strictEqual(by.old1.side, 'learning');
  assert.strictEqual(by.linked.side, 'learning');
  assert.strictEqual(by.linked.group, by.old1.group);
  assert.strictEqual(by.old2.group, by.old1.group);
  assert.ok(by.chain1.side === by.chain2.side && by.chain2.side === by.chain3.side);
  assert.ok(by.chain1.group === by.chain3.group);
  assert.strictEqual(by.top1.side, 'top');
  assert.strictEqual(by.top1.group, by.top2.group);
  assert.notStrictEqual(by.top1.group, by.old1.group);
});

test('split: the final test gets round(40%) of the pool, and the result is the same every time', () => {
  const s = SP.makeSplit(synthetic());
  const pool = s.files.filter(f => f.folder === 'pool');
  assert.strictEqual(s.target, Math.round(0.4 * pool.length));
  assert.strictEqual(s.files.filter(f => f.side === 'final').length, s.target);
  assert.deepStrictEqual(SP.makeSplit(synthetic()), s);
  assert.deepStrictEqual(SP.makeSplit(synthetic().reverse()).files.filter(f => f.side === 'final').map(f => f.file).sort(),
    s.files.filter(f => f.side === 'final').map(f => f.file).sort());
});

test('split: a pool match sharing a player with a top match stops the script', () => {
  const ms = synthetic().concat(m('clash', 'pool', ['t3', 'zz']));
  assert.throws(() => SP.makeSplit(ms), /shares a player with a top match/);
});

test('split: writing refuses to overwrite an existing split', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'split-')), 'split.json');
  const s = SP.makeSplit(synthetic());
  SP.writeSplit(s, file);
  assert.deepStrictEqual(SP.readSplit(file), JSON.parse(JSON.stringify(s)));
  assert.throws(() => SP.writeSplit(s, file), /already exists/);
});

// ---- 2, 7, 8: the fit, signs, rescaling ----

const C = require('../evaluator/calibrate.js');
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b}`);

// Synthetic logistic data: K columns, true beta, row weights from "rounds" of 20 rows each (each round totals 1).
function synthData(beta, n, seed, scale = [1, 1, 1]) {
  const rand = C.rng(seed);
  const K = beta.length;
  const X = new Float64Array(n * K), y = new Float64Array(n), w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let z = 0;
    for (let k = 0; k < K; k++) { const x = (rand() * 2 - 1) * 3 * (scale[k] || 1); X[i * K + k] = x; z += beta[k] * x / (scale[k] || 1); }
    y[i] = rand() < C.sigmoid(z) ? 1 : 0;
    w[i] = 1 / 20;
  }
  return { X, K, y, w, g: null };
}
const all = n => Array.from({ length: n }, (_, i) => i);

test('fit: recovers known weights from synthetic data with row weights', () => {
  const d = synthData([0.8, 0.3, 1.2], 40000, 11);
  const r = C.fitSigned(d, all(40000), 0, ['a', 'b', 'c'], [1, 1, 1]);
  assert.deepStrictEqual(r.zeroed, []);
  [0.8, 0.3, 1.2].forEach((b, k) => near(r.beta[k], b, 0.05, `beta ${k}`));
});

test('fit: an infinite penalty is exactly the scale-only fit, and a huge one approaches it', () => {
  const d = synthData([0.8, 0.3, 1.2], 20000, 12);
  const m = [2, 1, 3];
  const inf = C.fitSigned(d, all(20000), Infinity, ['a', 'b', 'c'], m);
  inf.beta.forEach((b, k) => near(b / (m[k] * C.LN3_10), inf.c, 1e-12, 'proportional to M3'));
  const big = C.fitSigned(d, all(20000), 1e7, ['a', 'b', 'c'], m);
  big.beta.forEach((b, k) => near(b, inf.beta[k], 1e-4, `beta ${k}`));
});

test('signs: a weight that wants the wrong sign is set to 0, reported, and the rest refitted', () => {
  const d = synthData([0.8, -0.6, 1.2], 30000, 13);
  const r = C.fitSigned(d, all(30000), 0, ['a', 'b', 'c'], [1, 1, 1]);
  assert.deepStrictEqual(r.zeroed, ['b']);
  assert.strictEqual(r.beta[1], 0);
  // The same as fitting without column b.
  const ref = C.newton(d, all(30000), [0, 2], 0, [], C.spreads(d.X, 3, d.w, all(30000)));
  near(r.beta[0], ref.beta[0], 1e-12); near(r.beta[2], ref.beta[1], 1e-12);
  assert.ok(r.beta.every(b => b >= 0));
});

test('rescaling a feature (and its M3 weight) changes no prediction', () => {
  const base = synthData([0.5, 0.2, 0.9], 10000, 14);
  const scaled = synthData([0.5, 0.2, 0.9], 10000, 14, [1, 7, 1]); // column 1 multiplied by 7, same labels
  for (let i = 0; i < 10000; i++) near(scaled.X[i * 3 + 1], base.X[i * 3 + 1] * 7, 1e-12);
  assert.deepStrictEqual(scaled.y, base.y);
  for (const lambda of [0, 0.01, 1, Infinity]) {
    const a = C.fitSigned(base, all(10000), lambda, ['a', 'b', 'c'], [1, 0.5, 2]);
    const b = C.fitSigned(scaled, all(10000), lambda, ['a', 'b', 'c'], [1, 0.5 / 7, 2]);
    for (let i = 0; i < 10000; i += 97) {
      let za = 0, zb = 0;
      for (let k = 0; k < 3; k++) { za += a.beta[k] * base.X[i * 3 + k]; zb += b.beta[k] * scaled.X[i * 3 + k]; }
      near(C.sigmoid(za), C.sigmoid(zb), 1e-9, `lambda ${lambda} row ${i}`);
    }
  }
});

// ---- 3: a fitted-style config keeps symmetry, adding up and no peeking; features mirror eval.js ----

const fs = require('fs');
const path = require('path');
const T = require('../evaluator/timeline.js');
const TT = require('../evaluator/adapters/ttrm.js');
const E = require('../evaluator/eval.js');
const CONFIG = require('../evaluator/config.js');
const stacklab = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stacklab-self-topout.json'), 'utf8'));
const ttrm = TT.rebuildRound(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ttrm-round4.ttrm'), 'utf8')), 0).timeline;
const FIXTURES = [['stacklab', stacklab], ['ttrm', ttrm]];
const positions = tl => [-1, ...tl.placements.keys()].map(i => E.positionAfter(tl, i));

const FITTED_STYLE = {
  eval: Object.assign({}, CONFIG.eval, {
    space: { rows: 20, dangerRows: 6, dangerExtra: 2.3, perRow: 0.37 },
    dirtyRow: 0.21, bumpiness: 0.03, surge: 0.4, b2b: 0.6, combo: { perLevel: 0.2, max: 1.2 },
    wellRows: { perRow: 0.1, maxRows: 8 }, ready: 0.9, pace: { windowFrames: 600, perLine: 0.11 }, netGarbage: 0.07,
    early: { startFactor: 0.35, fullAtFrames: 1200 }
  })
};

// Random players, as in eval.test.js.
function randomPositions(n, seed) {
  const rand = C.rng(seed);
  const int = k => Math.floor(rand() * k);
  const piece = () => 'IJLOSTZ'[int(7)];
  const player = () => {
    const heights = Array.from({ length: 10 }, () => int(19));
    const board = Array.from({ length: 22 }, (_, y) => heights.map(h => (22 - y <= h && rand() > 0.12 ? 'G' : '.')).join(''));
    return {
      board, queue: Array.from({ length: int(4) }, () => ({ lines: 1 + int(6), readyFrame: int(900), estimated: rand() < 0.3 })),
      hold: rand() < 0.2 ? null : piece(), next: Array.from({ length: 5 }, piece),
      b2b: int(8) - 1, combo: int(10) - 1, surge: rand() < 0.3 ? null : int(20), attack: int(80), recentOutput: int(30), recentPieces: int(25)
    };
  };
  return Array.from({ length: n }, () => ({ frame: int(3000), players: [player(), player()] }));
}

test('fitted-style config (perRow, early factor): exact swap symmetry and terms adding up', () => {
  const all_ = FIXTURES.flatMap(([, tl]) => positions(tl)).concat(randomPositions(300, 21));
  for (const pos of all_) {
    const e = E.evaluate(pos, FITTED_STYLE);
    const s = E.evaluate({ frame: pos.frame, players: [pos.players[1], pos.players[0]] }, FITTED_STYLE);
    assert.ok(s.p[0] === 1 - e.p[0] && s.lines === -e.lines);
    for (const [term, parts] of Object.entries(e.terms)) for (const [k, v] of Object.entries(parts)) assert.ok(s.terms[term][k] === -v, `${term}.${k}`);
    let lines = 0;
    for (const [term, keys] of Object.entries(E.TERMS)) {
      assert.strictEqual(keys.reduce((sum, k) => sum + e.terms[term][k], 0), e.terms[term].total);
      lines += e.terms[term].total;
    }
    assert.strictEqual(lines, e.lines);
    const same = E.evaluate({ frame: pos.frame, players: [pos.players[0], pos.players[0]] }, FITTED_STYLE);
    assert.deepStrictEqual(same.p, [0.5, 0.5]);
  }
});

test('fitted-style config: no peeking (the eval after placement i equals the eval from a timeline cut after i)', () => {
  for (const [name, tl] of FIXTURES) {
    for (let i = -1; i < tl.placements.length; i += 3) {
      const placements = tl.placements.slice(0, i + 1);
      const sends = [0, 1].map(p => placements.filter(r => r.player === p && r.sent > 0).length);
      const kept = [0, 0];
      const cut = Object.assign({}, tl, { winner: null, placements, players: tl.players.map(p => Object.assign({}, p, { end: null })),
        garbage: tl.garbage.filter(g => kept[g.from]++ < sends[g.from]) });
      assert.deepStrictEqual(E.evaluate(E.positionAfter(cut, i), FITTED_STYLE), E.evaluate(E.positionAfter(tl, i), FITTED_STYLE), `${name} ${i}`);
    }
  }
});

test("calibrate's features mirror eval.js: M3 lines, and a fitted-style D config with the early factor", () => {
  for (const [, tl] of FIXTURES) {
    for (const frame of [60, 300, 600, 1200, 1800]) {
      const mo = C.momentAt(tl, frame, { m3: CONFIG, fit: FITTED_STYLE });
      const one = specCfg => {
        const defs = C.featureDefs(specCfg);
        return defs.map(([, f]) => f(mo.raw[0]) - f(mo.raw[1]));
      };
      const xC = one({ kind: 'C' });
      const linesM3 = C.featureDefs({ kind: 'C' }).reduce((s, d, k) => s + d[2] * xC[k], 0);
      near(1 / (1 + Math.pow(3, -linesM3 / 10)), mo.p.m3, 1e-12, 'M3');
      const names = C.featureDefs({ kind: 'D', knee: 6 }).map(d => d[0]);
      const beta = C.betaFromConfig({ kind: 'D', knee: 6 }, names, FITTED_STYLE.eval);
      const xD = one({ kind: 'D', knee: 6 });
      const z = beta.reduce((s, b, k) => s + b * xD[k], 0) * E.earlyFactor(frame, FITTED_STYLE.eval.early);
      near(C.sigmoid(z), mo.p.fit, 1e-12, 'fitted-style');
    }
  }
});

test('toEvalConfig and betaFromConfig are inverses (up to the rounding of weights)', () => {
  for (const spec of [{ kind: 'C' }, { kind: 'D', knee: 10 }]) {
    const names = C.featureDefs(spec).map(d => d[0]);
    const beta = names.map((_, k) => 0.013 * (k + 1));
    const cfg = C.toEvalConfig(spec, names, beta, 0.4, 20, 15);
    C.betaFromConfig(spec, names, cfg).forEach((b, k) => near(b, beta[k], 1e-12));
    assert.deepStrictEqual(cfg.early, { startFactor: 0.4, fullAtFrames: 1200 });
  }
  // M3 in, M3 out.
  const names = C.featureDefs({ kind: 'C' }).map(d => d[0]);
  const m = C.featureDefs({ kind: 'C' }).map(d => d[2] * C.LN3_10);
  const back = C.toEvalConfig({ kind: 'C' }, names, m, null, null);
  for (const k of ['dirtyRow', 'bumpiness', 'surge', 'b2b', 'ready', 'netGarbage']) near(back[k], CONFIG.eval[k], 1e-12, k);
  assert.deepStrictEqual(back.space, Object.assign({ perRow: 1 }, CONFIG.eval.space));
  assert.deepStrictEqual(back.combo, CONFIG.eval.combo);
});

// ---- 4: rows ----

test('rows: one moment per second before the loser\'s end, each round\'s weights sum to 1', () => {
  const r = C.roundMoments(ttrm, { m3: CONFIG });
  const len = T.endOf(ttrm, 1 - ttrm.winner).frame;
  assert.strictEqual(r.moments.length, Math.ceil(len / 60) - 1);
  assert.ok(r.moments.every((mo, k) => mo.frame === 60 * (k + 1) && mo.frame < len));
  const rows = C.rowsOf([Object.assign({ group: 0 }, r), Object.assign({ group: 1 }, C.roundMoments(ttrm))]);
  for (const ri of [0, 1]) {
    let s = 0;
    for (let i = 0; i < rows.n; i++) if (rows.round[i] === ri) s += rows.w[i];
    near(s, 1, 1e-12);
  }
});

test('rows: a moment uses only what had happened by then (same from a timeline cut at that frame)', () => {
  for (const frame of [60, 600, 1200, 2000]) {
    const upto = ttrm.placements.filter(r => r.frame <= frame).length;
    const placements = ttrm.placements.slice(0, upto);
    const sends = [0, 1].map(p => placements.filter(r => r.player === p && r.sent > 0).length);
    const kept = [0, 0];
    const cut = Object.assign({}, ttrm, { winner: null, placements, players: ttrm.players.map(p => Object.assign({}, p, { end: null })),
      garbage: ttrm.garbage.filter(g => kept[g.from]++ < sends[g.from]) });
    assert.deepStrictEqual(C.momentAt(cut, frame, { m3: CONFIG }), C.momentAt(ttrm, frame, { m3: CONFIG }));
  }
});

test('loading final or top without allowTest throws', () => {
  const split = { files: [{ file: 'x.ttrm', folder: 'pool', side: 'final', group: 0, rounds: 1 }] };
  assert.throws(() => C.loadRounds(split, 'final'), /refusing to load the final side/);
  assert.throws(() => C.loadRounds(split, 'top'), /refusing to load the top side/);
});

// ---- 5: resampling ----

test('resampling redraws whole groups, is the same for the same seed, and pairs differences', () => {
  const values = Array(10).fill(0).concat(Array(10).fill(1));
  const groups = Array(10).fill('A').concat(Array(10).fill('B'));
  const b = C.bootstrap(values, groups);
  assert.deepStrictEqual([b.lo, b.hi, b.mean, b.groups], [0, 1, 0.5, 2]); // only 0, 0.5 or 1 are possible
  assert.deepStrictEqual(C.bootstrap(values, groups), b);
  assert.notDeepStrictEqual(C.bootstrap(values.map((v, i) => v + i / 100), groups.map((g, i) => i), { seed: 7 }),
    C.bootstrap(values.map((v, i) => v + i / 100), groups.map((g, i) => i), { seed: 8 }));
  // Paired: two models that differ by exactly 0.1 on every round have a zero-width interval.
  const a = values.map(v => ({ main: v + 0.1 })), c = values.map(v => ({ main: v }));
  const d = C.pairedDiff(a, c, 'main', groups);
  near(d.lo, 0.1, 1e-12); near(d.hi, 0.1, 1e-12);
  // null rounds are left out.
  assert.strictEqual(C.bootstrap([1, null, 3], ['a', 'b', 'c']).rounds, 2);
});

// ---- 6, 9: run guard and verdict ----

test('run guard: the learning rehearsal always runs; final/top refuse uncommitted changes and a second run', () => {
  assert.deepStrictEqual(C.guardRun({ side: 'learning', dirty: ['evaluator/config.js'] }), { ok: true, rehearsal: true, repeat: false });
  assert.ok(!C.guardRun({ side: 'final', dirty: ['evaluator/config.js'] }).ok);
  assert.deepStrictEqual(C.guardRun({ side: 'final' }), { ok: true, rehearsal: false, repeat: false });
  const log = [{ side: 'final', when: '2026-12-20' }];
  assert.ok(!C.guardRun({ side: 'final', log }).ok);
  assert.deepStrictEqual(C.guardRun({ side: 'final', log, again: true }), { ok: true, rehearsal: false, repeat: true });
  assert.ok(C.guardRun({ side: 'top', log }).ok);
});

test('saved test reports are never overwritten; the rehearsal reuses its own name', () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-'));
  const at = n => path.join(dir, n);
  assert.strictEqual(C.reportBase(dir, 'final', false), at('m6-test-final'));
  fs.writeFileSync(at('m6-test-final.json'), '{}');
  assert.strictEqual(C.reportBase(dir, 'final', false), at('m6-test-final-run2'));
  fs.writeFileSync(at('m6-test-final-run2.md'), '');
  assert.strictEqual(C.reportBase(dir, 'final', false), at('m6-test-final-run3'));
  assert.strictEqual(C.reportBase(dir, 'top', false), at('m6-test-top'));
  fs.writeFileSync(at('m6-test-learning.md'), '');
  assert.strictEqual(C.reportBase(dir, 'learning', true), at('m6-test-learning'));
});

test('verdict: pass, fail and inconclusive', () => {
  const d = (mean, lo, hi) => ({ mean, lo, hi });
  const good = { m3: d(-0.2, -0.3, -0.1), net: d(-0.1, -0.2, -0.02), half: d(-0.1, -0.15, -0.05) };
  assert.strictEqual(C.verdict({ diffs: good, early: d(0, -0.01, 0.01) }).verdict, 'pass');
  assert.strictEqual(C.verdict({ diffs: Object.assign({}, good, { net: d(-0.05, -0.12, 0.01) }), early: d(0, -0.01, 0.01) }).verdict, 'inconclusive');
  assert.strictEqual(C.verdict({ diffs: Object.assign({}, good, { half: d(0.01, -0.05, 0.08) }), early: d(0, -0.01, 0.01) }).verdict, 'fail');
  const broken = C.verdict({ diffs: good, early: d(0.02, 0.0, 0.031) });
  assert.strictEqual(broken.verdict, 'fail');
  assert.ok(/early guard/.test(broken.reason));
});

console.log(`\n${passed} tests passed`);
