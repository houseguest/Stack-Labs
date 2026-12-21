/* Turns a TETR.IO .ttrm into a review file for review.html (format: evaluator/review-data.js).
   Usage: node evaluator/make-review.js <file.ttrm> [out.json] [--anonymize] [--demo]
     out.json: default = next to the .ttrm, as <name>.review.json (replays/ is gitignored, so it stays private).
     --anonymize: players become "Player A" / "Player B" and the date is left out.
     --demo: anonymized, titled "Demo match", written to js/review-demo.js (the page's built-in demo).
   The file is checked first (ttrm.js checkReplay: format, game mode, rules), then every round is rebuilt with the
   replay engine and checked (checkRound, compareStats); if any check fails, nothing is written. Each placement keeps
   its falling piece's path (spawn to lock, ttrm.js { paths: true }), and every path must end in the placement's cells.
   User IDs and the replay ID are never copied into the file. The building and checking is build-review.js, shared
   with review.html, which opens .ttrm files itself.
   It also prints the match APM / PPS / VS (stats.js matchStats) next to TETR.IO's stored match stats. */
'use strict';
const fs = require('fs');
const path = require('path');
const BR = require('./build-review.js');

const ROOT = path.join(__dirname, '..');
const DEMO_PATH = path.join(ROOT, 'js', 'review-demo.js');
const { makeReview, sameValue, DEMO_TITLE, ANON_NAMES } = BR;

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
