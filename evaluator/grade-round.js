/* Grades one round of a replay and prints the grades.
   Usage: node evaluator/grade-round.js <file.ttrm> [round] [--json] [--workers N] [--all] [--old]
     --old: the grader before the move-choice fix (config.js gradingOld); the default is Two judges at 1 placement.
     round: 1-based (default 1). --json: print the full result as JSON instead of the table.
     --workers N: worker threads (default: logical cores - 2, at most 16; 0 = this process only).
     --all: also list placements that weren't graded (first 20 s, lost, forced).
   Players are shown as player 0 and player 1 (leaderboard order), never by name. */
'use strict';
const fs = require('fs');
const path = require('path');
const G = require('./grade.js');
const P = require('./grade-pool.js');
const TT = require('./adapters/ttrm.js');

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const pct = p => (p === null || p === undefined ? '–' : `${(100 * p).toFixed(0)}%`);
const LABELS = { missedKill: () => 'MISSED KILL', likelyMisdrop: () => 'likely misdrop', missedAttack: l => `missed attack +${l.lines}`, great: () => 'GREAT' };

// "T R col 3 (full spin)", "h:I 0 col 6": piece, rotation, leftmost column; h: = from hold.
function moveText(m) {
  if (!m) return '';
  const col = Math.min(...m.cells.map(c => c[0]));
  return `${m.fromHold ? 'h:' : ''}${m.piece} ${m.rot} col ${col}${m.spin ? ` (${m.spin} spin)` : ''}`;
}

function formatRound(out, all) {
  const lines = [];
  lines.push(`Round ${out.round}: grades for both players (loss = win chance lost against the best move found, after a 5-piece look-ahead)`);
  lines.push(`${lpad('time', 7)}  ${pad('player', 6)} ${lpad('#', 4)}  ${pad('grade', 10)} ${lpad('loss', 6)} ${lpad('P', 4)}  ${pad('played', 26)} ${pad('best found', 26)} notes`);
  let hidden = 0;
  for (const r of out.placements) {
    const time = `${(r.t / 1000).toFixed(2)} s`;
    if (r.state !== 'graded') {
      if (all) lines.push(`${lpad(time, 7)}  ${pad(`p${r.player}`, 6)} ${lpad(r.n, 4)}  ${pad(r.state, 10)}${r.reason ? ` ${' '.repeat(12)}  ${r.reason}` : ''}`);
      else hidden++;
      continue;
    }
    const notes = r.labels.map(l => LABELS[l.kind](l));
    if (r.firstPass) notes.push(`width 16 said ${r.firstPass.grade} (${r.firstPass.loss.toFixed(3)})`);
    const same = r.best.move && r.played.move && JSON.stringify(r.best.move) === JSON.stringify(r.played.move);
    lines.push(`${lpad(time, 7)}  ${pad(`p${r.player}`, 6)} ${lpad(r.n, 4)}  ${pad(r.grade, 10)} ${lpad(r.loss.toFixed(3), 6)} ${lpad(pct(r.pBefore), 4)}  ` +
      `${pad(moveText(r.played.move), 26)} ${pad(same ? '(same)' : moveText(r.best.move), 26)} ${notes.join(', ')}`.trimEnd());
  }
  if (hidden) lines.push(`(${hidden} placements not graded: first 20 s, lost or forced; --all lists them)`);
  lines.push('', 'Per player:');
  for (const p of out.players) {
    const g = Object.entries(p.grades).map(([k, n]) => `${k} ${n}`).join(', ');
    const lab = Object.entries(p.labels).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
    const st = Object.entries(p.states).map(([k, n]) => `${k} ${n}`).join(', ');
    const op = p.opener ? `14th piece at ${p.opener.seconds.toFixed(2)} s (${p.opener.pps.toFixed(2)} PPS), attack ${p.opener.attack}, sent ${p.opener.sent} by piece 14` : 'fewer than 14 pieces';
    lines.push(`  player ${p.player}: accuracy ${p.accuracy === null ? '–' : p.accuracy.toFixed(1)}, mean loss ${p.meanLoss === null ? '–' : p.meanLoss.toFixed(4)}, graded ${p.graded}`);
    lines.push(`    grades: ${g}`);
    lines.push(`    labels: ${lab}`);
    lines.push(`    placements: ${st}`);
    lines.push(`    opener: ${op}`);
  }
  return lines.join('\n');
}

// Grades round r (0-based) of a replay file with the pool. Returns { out, seconds, graded }.
async function gradeFileRound(file, r, { workers = P.defaultWorkers(), opts = {} } = {}) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tl = TT.rebuildRound(json, r).timeline;
  const cfg = opts.grading || require('./config.js').grading;
  const late = [], results = new Array(tl.placements.length);
  tl.placements.forEach((rec, i) => {
    if (rec.t < cfg.earlySeconds * 1000) results[i] = { i, player: rec.player, n: rec.n, t: rec.t, state: 'early' };
    else late.push(i);
  });
  const size = Math.max(1, Math.ceil(late.length / (2 * Math.max(1, workers))));
  const tasks = P.blocks(path.resolve(file), r, late, size).map(t => Object.assign(t, { opts }));
  const t0 = Date.now();
  await P.runPool(tasks, { workers, onResult: ({ results: rs }) => { for (const x of rs) results[x.i] = x; } });
  const seconds = (Date.now() - t0) / 1000;
  return { out: { version: G.VERSION, round: r + 1, settings: cfg, placements: results, players: G.summarize(tl, results) }, seconds, graded: late.length };
}

async function main(argv) {
  const flag = name => argv.includes(name);
  const wi = argv.indexOf('--workers');
  const workers = wi >= 0 ? Number(argv[wi + 1]) : P.defaultWorkers();
  const args = argv.filter((a, k) => !a.startsWith('--') && !(wi >= 0 && k === wi + 1));
  if (!args[0]) {
    console.error('usage: node evaluator/grade-round.js <file.ttrm> [round] [--json] [--workers N] [--all] [--old]');
    process.exit(1);
  }
  const json = JSON.parse(fs.readFileSync(args[0], 'utf8'));
  const rounds = json.replay.rounds.length;
  const round = args[1] ? Number(args[1]) : 1;
  if (!Number.isInteger(round) || round < 1 || round > rounds) { console.error(`round must be 1..${rounds}`); process.exit(1); }
  // --old: the grader before the move-choice fix (config.js gradingOld); the default is Two judges.
  const opts = flag('--old') ? { grading: require('./config.js').gradingOld } : {};
  const { out, seconds, graded } = await gradeFileRound(args[0], round - 1, { workers, opts });
  if (flag('--json')) console.log(JSON.stringify(out, null, 2));
  else console.log(formatRound(out, flag('--all')));
  console.log(`\n${out.placements.length} placements, ${graded} searched (after 20 s), ${seconds.toFixed(1)} s with ${workers} worker${workers === 1 ? '' : 's'}` +
    ` (${graded ? (seconds / graded).toFixed(2) : '–'} s per searched placement).`);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.stack || e); process.exit(1); });
module.exports = { formatRound, gradeFileRound, moveText };
