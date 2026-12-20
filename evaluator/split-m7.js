/* The M7 split: learning / eval test / bot test, by PLAYER. Node only.
   Usage: node evaluator/split-m7.js   (writes replays/split-m7.json once; refuses to overwrite it; prints counts only)

   Nearly every new match is linked to every other one by shared players, so players (not matches) get a side, and a
   match belongs to a side only when both its players are on it. Other matches are dropped, with their two sides kept.
   The rule reads leaderboard user IDs, replay IDs and round counts only. It never looks at games or results.

   Rule:
   1. Older replays (replays/*.ttrm, new/similar-a-s, new/personal, new/top, new2/strong) -> learning; their players
      are fixed to learning. A new match with the same replay ID as an older one isn't used ('duplicate').
   2. Greedy, by rank (x+, x, u, ss): unplaced players in SHA-256(SALT + ':' + user ID) order, each to the side holding
      most of their already-placed opponents in that rank, times the room that side has left against SHARES of the
      rank's player-matches; no placed opponent -> the side with the most room.
   3. Refinement: free players in SHA-256(SALT + ':refine:' + user ID) order move to the side holding more of their
      opponents (more matches kept), unless a test side would fall below FLOOR x the rank's test-eligible matches
      (no older player). Repeated until nothing moves.
   4. Both players on one side -> that side; otherwise 'dropped', with dropSides such as 'learning+evaltest'.
   Checks (any failure: nothing is written): no player on two sides, no older player on a test side, every rank in
   both test sides, every new file accepted by checkReplay.

   The bot test is locked: m7Files() always refuses it and every dropped match. botTestFiles() is for the later bot
   project only; no M7 script may call it. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RULE_VERSION = 1;
const SALT = 'stack-lab-m7-split-1';
const REPLAYS = path.join(__dirname, '..', 'replays');
const RANKS = ['x+', 'x', 'u', 'ss'];                 // fixed order of the greedy placement
const OLDER = [['.', 'as'], ['new/similar-a-s', 'as'], ['new/personal', 'as'], ['new/top', 'strongtop'], ['new2/strong', 'strongtop']];
const SIDES = ['learning', 'evaltest', 'bottest'];
const SHARES = [0.6, 0.2, 0.2];
const FLOOR = 0.12;
const SPLIT_FILE = path.join(REPLAYS, 'split-m7.json');

const hash = (salt, id) => crypto.createHash('sha256').update(salt + ':' + id).digest('hex');
const byHash = (salt, ids) => ids.slice().sort((a, b) => { const x = hash(salt, a), y = hash(salt, b); return x < y ? -1 : x > y ? 1 : 0; });

// Assigns players to sides. matches: [{ players: [a, b], group }]; groups: the order in which groups are placed;
// shares: per side; fixed: Map player -> side (never moved); floors: null (no refinement) or per side either null
// (no floor) or { group: minimum kept matches }. Returns Map player -> side index. Pure and deterministic.
function assignPlayers(matches, groups, shares, salt, fixed = new Map(), floors = null) {
  const players = [...new Set(matches.flatMap(m => m.players))];
  const opp = new Map(players.map(p => [p, []]));
  for (const m of matches) {
    opp.get(m.players[0]).push([m.players[1], m.group]);
    opp.get(m.players[1]).push([m.players[0], m.group]);
  }
  const side = new Map(fixed);
  for (const g of groups) {
    const deg = p => opp.get(p).filter(([, gg]) => gg === g).length;
    const inG = players.filter(p => deg(p) > 0);
    const D = inG.reduce((s, p) => s + deg(p), 0);
    const cap = shares.map(s => s * D), load = shares.map(() => 0);
    for (const p of inG) if (side.has(p)) load[side.get(p)] += deg(p);
    for (const p of byHash(salt, inG.filter(p => !side.has(p)))) {
      const n = shares.map(() => 0);
      for (const [q, gg] of opp.get(p)) if (gg === g && side.has(q)) n[side.get(q)]++;
      let best = 0, bestScore = -Infinity;
      shares.forEach((s, i) => {
        if (!s) return;
        const room = Math.max(0, 1 - load[i] / cap[i]);
        const score = (n[i] + 1e-6) * room;     // no placed opponents: the side with the most room
        if (score > bestScore) { bestScore = score; best = i; }
      });
      side.set(p, best);
      load[best] += deg(p);
    }
  }
  if (floors) {
    const kept = shares.map(() => Object.fromEntries(groups.map(g => [g, 0])));
    for (const m of matches) { const a = side.get(m.players[0]); if (a === side.get(m.players[1])) kept[a][m.group]++; }
    const free = byHash(salt + ':refine', players.filter(p => !fixed.has(p)));
    for (let moved = 1; moved;) {
      moved = 0;
      for (const p of free) {
        const cur = side.get(p);
        const n = shares.map(() => ({})), tot = shares.map(() => 0);
        for (const [q, g] of opp.get(p)) { const s = side.get(q); n[s][g] = (n[s][g] || 0) + 1; tot[s]++; }
        let best = cur;
        shares.forEach((s, i) => { if (s && tot[i] > tot[best]) best = i; });
        if (best === cur) continue;
        if (floors[cur] && groups.some(g => kept[cur][g] - (n[cur][g] || 0) < floors[cur][g])) continue;
        side.set(p, best);
        for (const g of groups) { kept[cur][g] -= n[cur][g] || 0; kept[best][g] += n[best][g] || 0; }
        moved++;
      }
    }
  }
  return side;
}

// matches: [{ file, folder: 'older' | rank, bucket: 'as' | 'strongtop' | rank, replayId, players, rounds }].
// Returns the split (without the timestamp) or throws if a check fails. Pure.
function makeSplitM7(matches, { salt = SALT, shares = SHARES, floor = FLOOR } = {}) {
  const older = matches.filter(m => m.folder === 'older');
  const olderIds = new Set(older.map(m => m.replayId));
  const olderPlayers = new Set(older.flatMap(m => m.players));
  const seen = new Set();
  const pool = [], duplicates = [];
  for (const m of matches.filter(x => x.folder !== 'older')) {
    if (!RANKS.includes(m.folder)) throw new Error(`unknown folder ${m.folder}`);
    if (olderIds.has(m.replayId) || seen.has(m.replayId)) duplicates.push(m); else { seen.add(m.replayId); pool.push(m); }
  }
  const fixed = new Map([...olderPlayers].map(p => [p, 0]));
  const eligible = Object.fromEntries(RANKS.map(r => [r, pool.filter(m => m.folder === r && !m.players.some(p => olderPlayers.has(p))).length]));
  const floors = [null, ...[1, 2].map(() => Object.fromEntries(RANKS.map(r => [r, Math.round(floor * eligible[r])])))];
  const side = assignPlayers(pool.map(m => ({ players: m.players, group: m.folder })), RANKS, shares, salt, fixed, floors);

  const files = [];
  for (const m of older) files.push({ file: m.file, folder: 'older', bucket: m.bucket, rank: null, side: 'learning', dropSides: null, rounds: m.rounds, players: m.players });
  for (const m of duplicates) files.push({ file: m.file, folder: m.folder, bucket: m.folder, rank: m.folder, side: 'duplicate', dropSides: null, rounds: m.rounds, players: m.players });
  for (const m of pool) {
    const [a, b] = m.players.map(p => side.get(p));
    const out = { file: m.file, folder: m.folder, bucket: m.folder, rank: m.folder, side: 'dropped', dropSides: null, rounds: m.rounds, players: m.players };
    if (a === b) out.side = SIDES[a]; else out.dropSides = [SIDES[Math.min(a, b)], SIDES[Math.max(a, b)]].join('+');
    files.push(out);
  }

  // Checks.
  const sideOf = new Map();
  for (const f of files) {
    if (!SIDES.includes(f.side)) continue;
    for (const p of f.players) {
      if (sideOf.has(p) && sideOf.get(p) !== f.side) throw new Error(`check failed: a player is on two sides (${sideOf.get(p)}, ${f.side})`);
      sideOf.set(p, f.side);
    }
  }
  for (const p of olderPlayers) if (sideOf.has(p) && sideOf.get(p) !== 'learning') throw new Error('check failed: a player from the older replays is on a test side');
  for (const s of ['evaltest', 'bottest']) {
    for (const r of RANKS) if (!files.some(f => f.side === s && f.rank === r)) throw new Error(`check failed: no ${r} match on the ${s} side`);
  }
  return { version: RULE_VERSION, salt, shares, floor, ranks: RANKS, eligible, floors: floors[1], files };
}

// Reads every .ttrm directly in the older folders and the rank folders (leaderboard IDs, replay ID, round count).
function scanM7(root = REPLAYS) {
  const TT = require('./adapters/ttrm.js');
  const out = [];
  const list = rel => {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.ttrm')).map(e => e.name).sort();
  };
  const add = (rel, folder, bucket) => {
    for (const name of list(rel)) {
      const json = JSON.parse(fs.readFileSync(path.join(root, rel, name), 'utf8'));
      if (folder !== 'older') {
        const c = TT.checkReplay(json);
        if (c.error) throw new Error(`check failed: checkReplay refuses a ${folder} file (${c.error.kind})`);
      }
      const info = TT.readReplay(json);
      out.push({ file: path.posix.join(rel === '.' ? '' : rel, name), folder, bucket, replayId: String(json.id || name), players: info.players.map(p => String(p.id)), rounds: info.rounds.length });
    }
  };
  for (const [rel, bucket] of OLDER) add(rel, 'older', bucket);
  for (const r of RANKS) add(r, r, r);
  return out;
}

function readSplitM7(file = SPLIT_FILE) {
  if (!fs.existsSync(file)) throw new Error(`no M7 split at ${file}: run node evaluator/split-m7.js first`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const withPath = (f, root) => Object.assign({ path: path.join(root, f.file) }, f);

// The files M7 may load. 'evaltest' needs { evalTest: true } (only test-m7.js passes it, after its guards). The bot
// test and every dropped match are always refused.
function m7Files(split, side, { evalTest = false, root = REPLAYS } = {}) {
  if (side === 'bottest' || side === 'dropped' || side === 'duplicate') throw new Error(`M7 never loads the ${side} side`);
  if (side !== 'learning' && side !== 'evaltest') throw new Error("side must be 'learning' or 'evaltest'");
  if (side === 'evaltest' && !evalTest) throw new Error('the eval test side is only for the one-time test (test-m7.js evaltest)');
  return split.files.filter(f => f.side === side).map(f => withPath(f, root));
}

// For the later bot project only. No M7 script may call this.
function botTestFiles(split, root = REPLAYS) {
  return split.files.filter(f => f.side === 'bottest').map(f => withPath(f, root));
}

// Counts per side and rank: matches, rounds, players.
function countsM7(split) {
  const rows = [];
  for (const side of [...SIDES, 'dropped', 'duplicate']) {
    for (const r of [...RANKS, 'older', 'all']) {
      const fs_ = split.files.filter(f => f.side === side && (r === 'all' || (r === 'older' ? f.folder === 'older' : f.rank === r)));
      if (!fs_.length && r !== 'all') continue;
      rows.push({ side, rank: r, matches: fs_.length, rounds: fs_.reduce((s, f) => s + f.rounds, 0), players: new Set(fs_.flatMap(f => f.players)).size });
    }
  }
  return rows;
}

function main() {
  if (fs.existsSync(SPLIT_FILE)) {
    console.error(`${SPLIT_FILE} already exists. The M7 split is frozen; delete it by hand only if you really mean to remake it.`);
    process.exit(1);
  }
  const split = Object.assign(makeSplitM7(scanM7()), { created: new Date().toISOString() });
  fs.writeFileSync(SPLIT_FILE, JSON.stringify(split, null, 1) + '\n', { flag: 'wx' });
  console.log(`M7 split written to replays/split-m7.json (rule ${split.version}, salt ${split.salt}, shares ${split.shares.join('/')}, floor ${split.floor}).`);
  console.log(`Test-eligible matches per rank (no older player): ${RANKS.map(r => `${r} ${split.eligible[r]}`).join(', ')}; floors ${RANKS.map(r => `${r} ${split.floors[r]}`).join(', ')}.\n`);
  console.log('| Side | Rank | Matches | Rounds | Players |\n|---|---|---|---|---|');
  for (const c of countsM7(split)) console.log(`| ${c.side} | ${c.rank} | ${c.matches} | ${c.rounds} | ${c.players} |`);
  const kept = split.files.filter(f => SIDES.includes(f.side) && f.folder !== 'older').length;
  const pairs = {};
  for (const f of split.files.filter(f => f.side === 'dropped')) pairs[f.dropSides] = (pairs[f.dropSides] || 0) + 1;
  console.log(`\nDropped by side pair: ${Object.entries(pairs).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  console.log(`Share of kept new matches: ${SIDES.map(s => `${s} ${(100 * split.files.filter(f => f.side === s && f.folder !== 'older').length / kept).toFixed(1)}%`).join(', ')}.`);
}

if (require.main === module) { try { main(); } catch (e) { console.error(e.message || e); process.exit(1); } }
module.exports = { assignPlayers, makeSplitM7, scanM7, readSplitM7, m7Files, botTestFiles, countsM7, byHash, SALT, RANKS, SIDES, SHARES, FLOOR, SPLIT_FILE, RULE_VERSION };
