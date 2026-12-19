/* Scores the eval against how the replay rounds ended.
   Usage: node evaluator/check-eval.js [folder]   (default: replays/)
   Every round of every .ttrm, except rounds where a player disconnected (and rounds with no winner).
   Round length = the loser's end frame. Checkpoints: 25%, 50%, 75% of it, and 180 frames (3 s) before it.
   Each checkpoint is evaluated with positionAtFrame, so the eval sees only what had happened by then; the
   round's length only picks the moment.
   Predictors: the eval; always 50%; net garbage only, P = 1 / (1 + 3^(-net / 10)) with net = the attack
   difference so far (the eval's scale, not fitted).
   For each: log loss (natural log), Brier score, and how often the leader went on to win (an exact 50% counts
   as half), each as the mean ± one standard error over rounds. Then P(winner) per round.
   Rounds are named by match (replay files in name order) and round number; no player names are printed.
   This is a report, not a tuning loop: the weights in config.js were set before it was first run. */
'use strict';
const fs = require('fs');
const path = require('path');
const TT = require('./adapters/ttrm.js');
const E = require('./eval.js');
const CONFIG = require('./config.js');

const dir = process.argv[2] || path.join(__dirname, '..', 'replays');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.ttrm')).sort() : [];
if (!files.length) {
  console.error(`no .ttrm files in ${dir}`);
  process.exit(1);
}

const CHECKPOINTS = [
  ['25%', len => Math.floor(len * 0.25)],
  ['50%', len => Math.floor(len * 0.5)],
  ['75%', len => Math.floor(len * 0.75)],
  ['3 s before', len => Math.max(0, len - 180)]
];
const PREDICTORS = [
  ['eval', pos => E.evaluate(pos, CONFIG).p],
  ['always 50%', () => [0.5, 0.5]],
  ['net garbage', pos => E.winChance(pos.players[0].attack - pos.players[1].attack, CONFIG.eval.linesFor3to1)]
];

// rounds[k] = { label, winner, len, pw: { predictor: [P(winner) at each checkpoint] } }
const rounds = [];
const skipped = [];
files.forEach((file, m) => {
  const json = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  TT.readReplay(json).rounds.forEach((round, r) => {
    const tl = TT.rebuildRound(json, r).timeline;
    const label = `match ${m + 1} round ${r + 1}`;
    if (tl.players.some(p => p.end && p.end.reason === 'disconnect')) { skipped.push(`${label} (disconnect)`); return; }
    if (tl.winner === null) { skipped.push(`${label} (no winner)`); return; }
    const winner = tl.winner;
    const len = tl.players[1 - winner].end.frame;
    const pw = {};
    for (const [name, predict] of PREDICTORS) {
      pw[name] = CHECKPOINTS.map(([, at]) => predict(E.positionAtFrame(tl, at(len), CONFIG))[winner]);
    }
    rounds.push({ label, winner, len, pw });
  });
});

const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
function meanSe(xs) {
  const mu = mean(xs);
  const sd = xs.length > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - mu) ** 2, 0) / (xs.length - 1)) : 0;
  return { mu, se: sd / Math.sqrt(xs.length) };
}
const fmt = ({ mu, se }, d = 3) => `${mu.toFixed(d)} ± ${se.toFixed(d)}`;
const METRICS = [
  ['Log loss', p => -Math.log(p)],
  ['Brier', p => (1 - p) ** 2],
  ['Leader won', p => (p > 0.5 ? 1 : p === 0.5 ? 0.5 : 0)]
];

console.log(`Eval check: ${rounds.length} rounds from ${files.length} replays.` +
  (skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''));
console.log('Lower is better for log loss and Brier; always 50% scores 0.693 and 0.250. Higher is better for leader won.\n');
console.log('| Checkpoint | Predictor | Log loss | Brier | Leader won |');
console.log('|---|---|---|---|---|');
CHECKPOINTS.forEach(([cp], c) => {
  for (const [name] of PREDICTORS) {
    const ps = rounds.map(rd => rd.pw[name][c]);
    const cells = METRICS.map(([, f]) => fmt(meanSe(ps.map(f))));
    console.log(`| ${name === PREDICTORS[0][0] ? cp : ''} | ${name} | ${cells.join(' | ')} |`);
  }
});

const pct = p => `${(100 * p).toFixed(0)}%${p < 0.5 ? ' ✗' : ''}`;
console.log('\nP(winner) at each checkpoint (✗ = favoured the loser):\n');
console.log(`| Round | Winner | Length (s) | ${CHECKPOINTS.map(([cp]) => `eval ${cp}`).join(' | ')} | ${CHECKPOINTS.map(([cp]) => `net ${cp}`).join(' | ')} |`);
console.log(`|---|---|---|${CHECKPOINTS.map(() => '---|').join('')}${CHECKPOINTS.map(() => '---|').join('')}`);
for (const rd of rounds) {
  console.log(`| ${rd.label} | player ${rd.winner} | ${(rd.len / 60).toFixed(1)} | ${rd.pw.eval.map(pct).join(' | ')} | ${rd.pw['net garbage'].map(pct).join(' | ')} |`);
}
