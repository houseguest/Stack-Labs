/* Turns a TETR.IO .ttrm into a review file for review.html (format: evaluator/review-data.js).
   Usage: node evaluator/make-review.js <file.ttrm> [out.json] [--anonymize] [--demo]
     out.json: default = next to the .ttrm, as <name>.review.json (replays/ is gitignored, so it stays private).
     --anonymize: players become "Player A" / "Player B" and the date is left out.
     --demo: anonymized, titled "Demo match", written to review-demo.js (the page's built-in demo).
   Every round is rebuilt with the replay engine and checked (checkRound, compareStats) first; if any check fails,
   nothing is written. Each placement keeps its falling piece's path (spawn to lock, ttrm.js { paths: true }), and
   every path must end in the placement's cells. User IDs and the replay ID are never copied into the file.
   It also prints the match APM / PPS / VS (stats.js matchStats) next to TETR.IO's stored match stats. */
'use strict';
const fs = require('fs');
const path = require('path');
const TT = require('./adapters/ttrm.js');
const R = require('./review-data.js');
const S = require('./stats.js');
const E = require('../engine.js');

const ROOT = path.join(__dirname, '..');
const DEMO_PATH = path.join(ROOT, 'review-demo.js');
const DEMO_TITLE = 'Demo match';
const ANON_NAMES = ['Player A', 'Player B'];

// Same values, ignoring key order.
function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
}

// The piece and cells where a path ends, to check it against the placement.
function pathEnd(path) {
  let piece = null;
  for (const e of path) if (e.length > 4) piece = e[4];
  const [, x, y, r] = path[path.length - 1];
  return { piece, cells: E.ROT[piece][r].map(([cx, cy]) => [cx + x, cy + y]) };
}
const cellKey = cells => cells.map(c => c.join(',')).sort().join(' ');

// Returns { file, problems }: file is the review file object, problems lists every failed check (file is null then).
function makeReview(json, opts = {}) {
  const anonymize = !!(opts.anonymize || opts.demo);
  const info = TT.readReplay(json);
  const names = anonymize ? ANON_NAMES.slice() : info.players.map(p => p.name);
  const problems = [];
  const rounds = [];
  info.rounds.forEach((_, r) => {
    const res = TT.rebuildRound(json, r, { paths: true });
    for (const p of TT.checkRound(res).concat(TT.compareStats(res))) problems.push(`round ${r + 1}: ${p}`);
    const tl = res.timeline;
    for (const rec of tl.placements) {
      const end = rec.path && rec.path.length ? pathEnd(rec.path) : null;
      if (!end || end.piece !== rec.piece || cellKey(end.cells) !== cellKey(rec.cells)) {
        problems.push(`round ${r + 1}: player ${rec.player} piece ${rec.n}: the falling piece's path doesn't end in its cells`);
      }
    }
    tl.players.forEach((p, i) => { p.name = names[i]; });
    const packed = R.packTimeline(tl);
    if (!sameValue(R.unpackTimeline(JSON.parse(JSON.stringify(packed))), tl)) problems.push(`round ${r + 1}: unpacking doesn't give back the same timeline`);
    rounds.push(packed);
  });
  if (problems.length) return { file: null, problems };
  const ours = S.matchStats(rounds.map(R.unpackTimeline));
  const tetrio = info.players.map(p => {
    const l = json.replay.leaderboard.find(x => x.id === p.id);
    return l && l.stats ? { apm: l.stats.apm, pps: l.stats.pps, vs: l.stats.vsscore, wins: l.wins } : null;
  });
  const date = !anonymize && json.ts ? new Date(json.ts).toISOString().slice(0, 10) : null;
  const file = {
    format: R.FORMAT, version: R.VERSION,
    title: opts.demo ? DEMO_TITLE : `${names[0]} vs ${names[1]}`,
    players: names, date, anonymized: anonymize, rounds
  };
  return { file, problems, matchCheck: ours.map((m, i) => ({ ours: { apm: m.apm, pps: m.pps, vs: m.vs, wins: m.wins }, tetrio: tetrio[i] })) };
}

function demoScript(file) {
  return '/* Built-in demo for review.html, made by: node evaluator/make-review.js <replay> --demo\n' +
    '   One real Tetra League match with both players\' names, the IDs and the date removed. */\n' +
    'window.STACKLAB_REVIEW_DEMO = ' + JSON.stringify(file) + ';\n';
}

function main(argv) {
  const flags = new Set(argv.filter(a => a.startsWith('--')));
  const args = argv.filter(a => !a.startsWith('--'));
  for (const f of flags) if (!['--anonymize', '--demo'].includes(f)) { console.error(`unknown option ${f}`); process.exit(1); }
  if (!args[0]) {
    console.error('usage: node evaluator/make-review.js <file.ttrm> [out.json] [--anonymize] [--demo]');
    process.exit(1);
  }
  const demo = flags.has('--demo');
  const json = JSON.parse(fs.readFileSync(args[0], 'utf8'));
  const { file, problems, matchCheck } = makeReview(json, { anonymize: flags.has('--anonymize'), demo });
  if (problems.length) {
    console.error(`Not written: ${problems.length} check(s) failed:\n  ` + problems.slice(0, 20).join('\n  '));
    process.exit(1);
  }
  const out = demo ? DEMO_PATH : (args[1] || args[0].replace(/\.ttrm$/i, '') + '.review.json');
  const text = demo ? demoScript(file) : JSON.stringify(file);
  fs.writeFileSync(out, text);
  const pieces = file.rounds.reduce((s, tl) => s + tl.placements.length, 0);
  console.log(`${file.rounds.length} rounds, ${pieces} placements, every check passed (falling-piece paths too).`);
  console.log("Match stats, ours vs TETR.IO's stored ones:");
  matchCheck.forEach((m, i) => {
    const t = m.tetrio;
    const cmp = k => (t ? `${m.ours[k].toFixed(2)} vs ${t[k].toFixed(2)}` : `${m.ours[k].toFixed(2)} (none stored)`);
    const off = t ? ['apm', 'pps', 'vs'].filter(k => Math.abs(m.ours[k] - t[k]) > 1e-3 * Math.max(1, Math.abs(t[k]))) : [];
    console.log(`  ${file.players[i]}: APM ${cmp('apm')}, PPS ${cmp('pps')}, VS ${cmp('vs')}, wins ${m.ours.wins}${t ? ` vs ${t.wins}` : ''}` +
      (off.length || (t && t.wins !== m.ours.wins) ? '  <- differs by more than 0.1%' : ''));
  });
  console.log(`Wrote ${path.relative(process.cwd(), out) || out} (${Math.round(text.length / 1024)} KB)${file.anonymized ? ', anonymized' : ''}.`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { makeReview, demoScript, sameValue, DEMO_TITLE, ANON_NAMES };
