/* The split of the strong matches. Node only. Decided once, by a fixed
   rule that never looks at games or results.
   Usage: node evaluator/split-strong.js   (writes replays/split-strong.json; refuses to overwrite it; prints counts only)

   Rule:
   1. Matches = replays/new2/strong/*.ttrm (only files directly in the folder).
   2. A strong match that shares a player (user ID) with a final or top match of the M6 split is left out
      ('excluded'), so the M4 prediction run never grades players the model learned from. Only the leaderboard's
      user IDs are read from final and top files; nothing else in them. Sharing a player with learning is allowed.
   3. The rest are linked into groups by shared players. If one group holds more than 2/3 of them, that group is
      split into single matches.
   4. Groups, ordered by SHA-256 of SALT + their sorted replay IDs, go to the test side until it holds
      round(TEST_SHARE * matches); a group that would overshoot is skipped. The rest is the fitting side ('fit').
   split-strong.json lives in replays/ (gitignored): it names files. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SP = require('./split.js');

const RULE_VERSION = 1;
const SALT = 'stack-lab-m4-strong-split-1';
const TEST_SHARE = 1 / 3;
const BIG_GROUP = 2 / 3;
const REPLAYS = path.join(__dirname, '..', 'replays');
const STRONG_DIR = 'new2/strong';
const SPLIT_FILE = path.join(REPLAYS, 'split-strong.json');
const SIDES = ['fit', 'test', 'excluded'];

const hashOf = ids => crypto.createHash('sha256').update(SALT + ids.slice().sort().join(',')).digest('hex');
// User IDs only: the leaderboard of a .ttrm. Nothing else in the file is read.
const playerIds = json => json.replay.leaderboard.map(l => l.id);

// matches: [{ file, replayId, players, rounds }]; blocked: Set of user IDs (final and top players).
// Pure: the same input always gives the same output.
function makeStrongSplit(matches, blocked, share = TEST_SHARE) {
  const side = new Map();
  const free = matches.filter(m => {
    const out = m.players.some(p => blocked.has(p));
    if (out) side.set(m, 'excluded');
    return !out;
  });
  const g = SP.linkGroups(free);
  let groups = [];
  free.forEach((m, i) => { (groups[g[i]] = groups[g[i]] || []).push(m); });
  groups = groups.filter(Boolean);
  const big = groups.find(gr => gr.length > BIG_GROUP * free.length);
  let bigSplit = false;
  if (big && free.length > 1) { groups = groups.filter(gr => gr !== big).concat(big.map(m => [m])); bigSplit = true; }
  const target = Math.round(share * free.length);
  const order = groups.map(members => ({ members, hash: hashOf(members.map(m => m.replayId)) }))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  let inTest = 0;
  const groupOf = new Map();
  order.forEach(({ members }, k) => {
    const toTest = inTest + members.length <= target;
    if (toTest) inTest += members.length;
    for (const m of members) { side.set(m, toTest ? 'test' : 'fit'); groupOf.set(m, k); }
  });
  const files = matches.map(m => ({ file: m.file, side: side.get(m), group: groupOf.has(m) ? groupOf.get(m) : null, rounds: m.rounds,
    players: m.players }));
  return { version: RULE_VERSION, salt: SALT, testShare: share, target, bigGroupSplit: bigSplit, files };
}

function scanStrong(root = REPLAYS) {
  const TT = require('./adapters/ttrm.js');
  const dir = path.join(root, STRONG_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.ttrm')).map(e => e.name).sort().map(name => {
    const json = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const info = TT.readReplay(json);
    return { file: path.posix.join(STRONG_DIR, name), replayId: String(json.id || name), players: info.players.map(p => p.id), rounds: info.rounds.length };
  });
}

// User IDs of every final and top match of the M6 split (leaderboard only), and of learning (for the report).
function splitPlayers(root = REPLAYS) {
  const split = SP.readSplit();
  const out = { blocked: new Set(), learning: new Set() };
  for (const f of split.files) {
    const ids = playerIds(JSON.parse(fs.readFileSync(path.join(root, f.file), 'utf8')));
    for (const id of ids) (f.side === 'learning' ? out.learning : out.blocked).add(id);
  }
  return out;
}

function readStrongSplit(file = SPLIT_FILE) {
  if (!fs.existsSync(file)) throw new Error(`no strong split at ${file}: run node evaluator/split-strong.js first`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The files on one side, as absolute paths. Asking for 'test' needs { test: true } (the test side is used once).
function strongFiles(split, side, { test = false, root = REPLAYS } = {}) {
  if (!SIDES.includes(side)) throw new Error(`side must be one of ${SIDES.join(', ')}`);
  if (side === 'test' && !test) throw new Error('the strong test side is only for the one-time test (compare-graders.js test)');
  return split.files.filter(f => f.side === side).map(f => Object.assign({ path: path.join(root, f.file) }, f));
}

function counts(split) {
  return SIDES.map(side => {
    const fs_ = split.files.filter(f => f.side === side);
    return { side, matches: fs_.length, rounds: fs_.reduce((s, f) => s + f.rounds, 0), groups: new Set(fs_.map(f => f.group).filter(g => g !== null)).size };
  });
}

function main() {
  if (fs.existsSync(SPLIT_FILE)) {
    console.error(`${SPLIT_FILE} already exists. The strong split is frozen; delete it by hand only if you really mean to remake it.`);
    process.exit(1);
  }
  const matches = scanStrong();
  if (!matches.length) throw new Error(`no .ttrm files in replays/${STRONG_DIR}`);
  const { blocked, learning } = splitPlayers();
  const split = Object.assign(makeStrongSplit(matches, blocked), { created: new Date().toISOString() });
  fs.writeFileSync(SPLIT_FILE, JSON.stringify(split, null, 2) + '\n', { flag: 'wx' });
  console.log(`Strong split written to replays/split-strong.json (rule ${split.version}, test target ${split.target} matches${split.bigGroupSplit ? ', the big group split into single matches' : ''}).`);
  console.log('| Side | Matches | Rounds | Groups |\n|---|---|---|---|');
  for (const c of counts(split)) console.log(`| ${c.side} | ${c.matches} | ${c.rounds} | ${c.groups} |`);
  const fitPlayers = new Set(split.files.filter(f => f.side === 'fit').flatMap(f => f.players));
  const testShared = split.files.filter(f => f.side === 'test' && f.players.some(p => fitPlayers.has(p))).length;
  console.log(`Test matches with a player also on the fitting side: ${testShared}. Strong matches sharing a player with learning: ` +
    `${split.files.filter(f => f.players.some(p => learning.has(p))).length}.`);
}

if (require.main === module) { try { main(); } catch (e) { console.error(e.message || e); process.exit(1); } }
module.exports = { makeStrongSplit, scanStrong, splitPlayers, readStrongSplit, strongFiles, counts, SPLIT_FILE, SIDES, SALT, STRONG_DIR };
