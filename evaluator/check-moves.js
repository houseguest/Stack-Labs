/* Hard checks for the move finder (evaluator/moves.js) on every placement of every replay.
   Usage: node evaluator/check-moves.js [folder]   (default: replays/; only .ttrm files directly in it, never subfolders)

   For every placement:
   1. the move really played is in findMoves' list: same 4 cells, same spin, from the right piece (in play or hold);
   2. applying it gives exactly the recorded result (RESULT_FIELDS, all 40 rows of the board);
   3. topout: true on the last placement of a loser who topped out or was pushed out by garbage, false everywhere else.
   Every listed move is also applied once, so a move that can't be applied shows up as an error.
   Prints each miss as "file round R player P piece N: ..." and exits with code 1 if there is any. */
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('./moves.js');

const dir = process.argv[2] || path.join(__dirname, '..', 'replays');
const files = fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.ttrm')).map(e => e.name).sort()
  : [];

const show = v => (Array.isArray(v) ? '[board]' : JSON.stringify(v));
const misses = [];
const topoutMisses = [];
const totals = { rounds: 0, placements: 0, found: 0, exact: 0, topoutOk: 0, topoutTrue: 0, fromHold: 0, lockDelay: 0, moves: 0, maxMoves: 0 };
const t0 = Date.now();

for (const f of files) {
  const json = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const counts = { rounds: 0, placements: 0, found: 0, exact: 0 };
  json.replay.rounds.forEach((_, r) => {
    counts.rounds++;
    const { res, items } = M.replayPositions(json, r);
    const tl = res.timeline;
    const lastIndex = [-1, -1];
    items.forEach((it, i) => { lastIndex[it.record.player] = i; });
    items.forEach(({ record: rec, position }, i) => {
      counts.placements++;
      const where = `${f} round ${r + 1} player ${rec.player} piece ${rec.n}`;
      if (!position.hard) totals.lockDelay++;
      const moves = M.findMoves(position);
      const all = moves.current.concat(moves.hold || []);
      totals.moves += all.length;
      totals.maxMoves = Math.max(totals.maxMoves, all.length);
      for (const m of all) {
        try { M.applyMove(position, m); } catch (e) { misses.push(`${where}: listed move ${m.inputs.join(' ')} can't be applied: ${e.message}`); }
      }
      const played = M.findPlayed(moves, rec);
      if (!played) {
        misses.push(`${where}: played ${rec.piece} (spin ${rec.spin}) not in the list (piece in play ${position.piece}, hold ${position.hold}, ${all.length} moves)`);
        return;
      }
      counts.found++;
      if (played.list === 'hold') totals.fromHold++;
      const got = M.applyMove(position, moves[played.list][played.index]);
      const bad = M.RESULT_FIELDS.filter(k => JSON.stringify(got[k]) !== JSON.stringify(rec[k]));
      if (bad.length) misses.push(`${where}: ` + bad.map(k => `${k} got ${show(got[k])}, recorded ${show(rec[k])}`).join('; '));
      else counts.exact++;
      const end = tl.players[rec.player].end;
      const wantTopout = i === lastIndex[rec.player] && !!end && (end.reason === 'topout' || end.reason === 'garbage');
      if (wantTopout) totals.topoutTrue++;
      if (got.topout === wantTopout) totals.topoutOk++;
      else topoutMisses.push(`${where}: topout ${got.topout}, expected ${wantTopout} (end reason ${end ? end.reason : null}, ${i === lastIndex[rec.player] ? 'last' : 'not last'} placement)`);
    });
  });
  for (const k of Object.keys(counts)) totals[k] += counts[k];
  console.log(`${f}: ${counts.rounds} rounds, ${counts.placements} placements, played move found ${counts.found}, exact result ${counts.exact}`);
}

const secs = (Date.now() - t0) / 1000;
for (const m of misses) console.log('MISS ' + m);
for (const m of topoutMisses) console.log('TOPOUT ' + m);
console.log(`\n${files.length} replays, ${totals.rounds} rounds, ${totals.placements} placements` +
  ` (${totals.fromHold} played from hold, ${totals.lockDelay} locked by lock delay)`);
console.log(`played move in the list: ${totals.found} of ${totals.placements}`);
console.log(`applying it gives the recorded result exactly: ${totals.exact} of ${totals.placements}`);
console.log(`topout matches: ${totals.topoutOk} of ${totals.placements} (${totals.topoutTrue} placements should top out)`);
console.log(`moves listed: ${totals.moves} (${(totals.moves / Math.max(1, totals.placements)).toFixed(1)} per placement, at most ${totals.maxMoves}), every one applied`);
console.log(`time: ${secs.toFixed(1)} s (${(secs * 1000 / Math.max(1, totals.placements)).toFixed(2)} ms per placement)`);
if (misses.length || topoutMisses.length) process.exit(1);
