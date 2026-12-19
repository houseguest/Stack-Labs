/* Rebuilds every round of every .ttrm replay in a folder and compares it with the replay's stored stats.
   Usage: node evaluator/check-replays.js [folder]   (default: replays/)
   Hard checks (see checkRound in adapters/ttrm.js): pieces, lines, attack, sent, garbage cleared, the final board,
   received garbage (engine identity, and counted at confirm vs stored), plus the timeline validator.
   Then the labels and stats (compareStats in adapters/ttrm.js): every clears.* count, tspins, topbtb, topcombo,
   garbage.maxspike, garbage.cleared and the end frame exactly; APM/PPS/VS to a relative 1e-9.
   Exits with code 1 if any round fails. */
'use strict';
const fs = require('fs');
const path = require('path');
const TT = require('./adapters/ttrm.js');
const S = require('./stats.js');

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
const statRows = [];
for (const file of files) {
  const json = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const info = TT.readReplay(json);
  info.rounds.forEach((round, r) => {
    const res = TT.rebuildRound(json, r);
    const statBad = TT.compareStats(res);
    const bad = TT.checkRound(res).concat(statBad);
    rounds++;
    if (bad.length) { failed++; problems.push(...bad.map(b => `${file} round ${r + 1}: ${b}`)); }
    res.rebuilt.forEach((m, i) => {
      const st = res.stored[i];
      console.log(`| ${i === 0 && r === 0 ? file : ''} | ${i === 0 ? round.round : ''} | ${round.players[i].name} | ` +
        `${cell(m.pieces, st.pieces)} | ${cell(m.lines, st.lines)} | ${cell(m.attack, st.attack)} | ${cell(m.sent, st.sent)} | ` +
        `${cell(m.cleared, st.cleared)} | ${res.finalBoard[i].match ? '✓' : '✗'} | ${cell(m.received, m.receivedIdentity)} | ` +
        `${cell(m.receivedAtConfirm, st.received)} |`);
    });
    S.roundStats(res.timeline).forEach((s, i) => {
      const stored = res.storedStats[i], agg = res.storedAggregate[i];
      const near = (a, b) => (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)) ? `${a.toFixed(2)} ✓` : `${a}/${b} ✗`);
      const mine = statBad.filter(b => b.startsWith(`player ${i}:`) || b.startsWith(`player ${i} `));
      statRows.push(`| ${i === 0 && r === 0 ? file : ''} | ${i === 0 ? round.round : ''} | ${round.players[i].name} | ` +
        `${near(s.apm, agg.apm)} | ${near(s.pps, agg.pps)} | ${near(s.vs, agg.vsscore)} | ${cell(s.maxSpike, stored.garbage.maxspike)} | ` +
        `${cell(s.topB2b + 1, stored.topbtb)} | ${cell(s.topCombo + 1, stored.topcombo)} | ${s.spikes} (${s.killSpikes}) | ` +
        `${s.surgeReleases === null ? '–' : `${s.surgeReleases} (${s.surgeReleased})`} | ${mine.length ? `${mine.length} ✗` : '✓'} |`);
    });
  });
}

console.log('\n| Replay | Round | Player | APM | PPS | VS | Max spike | Top B2B | Top combo | Spikes (kills) | Surge releases (lines) | All label/stat checks |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const row of statRows) console.log(row);

console.log(`\n${rounds - failed} of ${rounds} rounds match, rebuild and stats (${files.length} replays).`);
if (problems.length) {
  console.log('\nProblems:');
  for (const p of problems) console.log('  ' + p);
  process.exit(1);
}
