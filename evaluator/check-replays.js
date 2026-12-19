/* Rebuilds every round of every .ttrm replay in a folder and compares it with the replay's stored stats.
   Usage: node evaluator/check-replays.js [folder]   (default: replays/)
   Hard checks (see checkRound in adapters/ttrm.js): pieces, lines, attack, sent, garbage cleared, the final board,
   received garbage (engine identity, and counted at confirm vs stored), plus the timeline validator.
   Exits with code 1 if any round fails. */
'use strict';
const fs = require('fs');
const path = require('path');
const TT = require('./adapters/ttrm.js');

const dir = process.argv[2] || path.join(__dirname, '..', 'replays');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.ttrm')).sort() : [];
if (!files.length) {
  console.error(`no .ttrm files in ${dir}`);
  process.exit(1);
}

const cell = (a, b) => (a === b ? `${a} ✓` : `${a}/${b} ✗`);
console.log('| Replay | Round | Player | Pieces | Lines | Attack | Sent | Cleared | Final board | Received: engine = identity | Received: at confirm / stored |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');

let rounds = 0, failed = 0;
const problems = [];
for (const file of files) {
  const json = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const info = TT.readReplay(json);
  info.rounds.forEach((round, r) => {
    const res = TT.rebuildRound(json, r);
    const bad = TT.checkRound(res);
    rounds++;
    if (bad.length) { failed++; problems.push(...bad.map(b => `${file} round ${r + 1}: ${b}`)); }
    res.rebuilt.forEach((m, i) => {
      const st = res.stored[i];
      console.log(`| ${i === 0 && r === 0 ? file : ''} | ${i === 0 ? round.round : ''} | ${round.players[i].name} | ` +
        `${cell(m.pieces, st.pieces)} | ${cell(m.lines, st.lines)} | ${cell(m.attack, st.attack)} | ${cell(m.sent, st.sent)} | ` +
        `${cell(m.cleared, st.cleared)} | ${res.finalBoard[i].match ? '✓' : '✗'} | ${cell(m.received, m.receivedIdentity)} | ` +
        `${cell(m.receivedAtConfirm, st.received)} |`);
    });
  });
}

console.log(`\n${rounds - failed} of ${rounds} rounds match (${files.length} replays).`);
if (problems.length) {
  console.log('\nProblems:');
  for (const p of problems) console.log('  ' + p);
  process.exit(1);
}
