/* The M6 split: which replays are for learning, which for the final test,
   and which for the top test. Node only. Decided once, by a fixed rule that never looks at results.
   Usage: node evaluator/split.js   (writes replays/split.json; refuses to overwrite it; prints counts only)

   Rule:
   1. replays/*.ttrm (the 4 old matches) -> learning. replays/new/top/*.ttrm -> top.
   2. Pool = replays/new/similar-a-s/*.ttrm. Matches that share a player (user ID) are linked into groups, counting
      links to the old matches. A pool match that shares a player with a top match stops the script.
   3. Groups linked to an old match -> learning.
   4. The other groups, ordered by SHA-256 of SALT + their sorted replay IDs, go to the final test until it holds
      round(TEST_SHARE * pool matches) matches; a group that would overshoot is skipped. The rest -> learning.
   Top matches are grouped the same way (for resampling); they're all on the top side.
   Only files directly in each folder are read. split.json lives in replays/ (gitignored): it names files. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RULE_VERSION = 1;
const SALT = 'stack-lab-m6-split-1';
const TEST_SHARE = 0.4;
const REPLAYS = path.join(__dirname, '..', 'replays');
const FOLDERS = { old: '.', pool: 'new/similar-a-s', top: 'new/top' };
const SPLIT_FILE = path.join(REPLAYS, 'split.json');
const SIDES = ['learning', 'final', 'top'];

// Groups of matches linked by a shared player. matches: [{ players: [id, ...] }] -> group index per match.
function linkGroups(matches) {
  const parent = matches.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const byPlayer = new Map();
  matches.forEach((m, i) => {
    for (const p of m.players) {
      if (byPlayer.has(p)) parent[find(i)] = find(byPlayer.get(p));
      else byPlayer.set(p, i);
    }
  });
  const ids = new Map();
  return matches.map((_, i) => {
    const r = find(i);
    if (!ids.has(r)) ids.set(r, ids.size);
    return ids.get(r);
  });
}

const hashOf = ids => crypto.createHash('sha256').update(SALT + ids.slice().sort().join(',')).digest('hex');

// matches: [{ file, folder: 'old' | 'pool' | 'top', replayId, players, rounds }] -> the split (without timestamps).
// Pure: the same input always gives the same output.
function makeSplit(matches, share = TEST_SHARE) {
  const nonTop = matches.filter(m => m.folder !== 'top');
  const top = matches.filter(m => m.folder === 'top');
  const topPlayers = new Set(top.flatMap(m => m.players));
  for (const m of nonTop) {
    if (m.folder === 'pool' && m.players.some(p => topPlayers.has(p))) {
      throw new Error(`${m.file} shares a player with a top match: decide by hand before splitting`);
    }
  }

  const g = linkGroups(nonTop);
  const groups = [];
  nonTop.forEach((m, i) => { (groups[g[i]] = groups[g[i]] || []).push(m); });
  const poolCount = nonTop.filter(m => m.folder === 'pool').length;
  const target = Math.round(share * poolCount);

  const side = new Map();
  const free = [];
  for (const members of groups) {
    if (members.some(m => m.folder === 'old')) members.forEach(m => side.set(m, 'learning'));
    else free.push({ members, hash: hashOf(members.map(m => m.replayId)) });
  }
  free.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  let inTest = 0;
  for (const { members } of free) {
    const toTest = inTest + members.length <= target;
    if (toTest) inTest += members.length;
    members.forEach(m => side.set(m, toTest ? 'final' : 'learning'));
  }

  // Group numbers: non-top groups first (in the order found), then top groups.
  const tg = linkGroups(top);
  const nGroups = groups.length;
  const files = nonTop.map((m, i) => ({ file: m.file, folder: m.folder, side: side.get(m), group: g[i], rounds: m.rounds }))
    .concat(top.map((m, i) => ({ file: m.file, folder: 'top', side: 'top', group: nGroups + tg[i], rounds: m.rounds })));
  return { version: RULE_VERSION, salt: SALT, testShare: share, target, files };
}

// Reads every .ttrm directly in the three folders. Needs @haelp/teto only through readReplay (no engine run).
function scanReplays(root = REPLAYS) {
  const TT = require('./adapters/ttrm.js');
  const out = [];
  for (const [folder, rel] of Object.entries(FOLDERS)) {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    const names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.ttrm')).map(e => e.name).sort();
    for (const name of names) {
      const json = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const info = TT.readReplay(json);
      out.push({
        file: path.posix.join(rel, name), folder, replayId: String(json.id || name),
        players: info.players.map(p => p.id), rounds: info.rounds.length
      });
    }
  }
  return out;
}

function readSplit(file = SPLIT_FILE) {
  if (!fs.existsSync(file)) throw new Error(`no split at ${file}: run node evaluator/split.js first`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The files on one side, as absolute paths with their group numbers.
function filesFor(split, side, root = REPLAYS) {
  if (!SIDES.includes(side)) throw new Error(`side must be one of ${SIDES.join(', ')}`);
  return split.files.filter(f => f.side === side).map(f => Object.assign({ path: path.join(root, f.file) }, f));
}

// Counts per side: matches, rounds, groups.
function counts(split) {
  return SIDES.map(side => {
    const fs_ = split.files.filter(f => f.side === side);
    return { side, matches: fs_.length, rounds: fs_.reduce((s, f) => s + f.rounds, 0), groups: new Set(fs_.map(f => f.group)).size };
  });
}

// Writes the split, refusing to overwrite one: the split is frozen once made.
function writeSplit(split, file = SPLIT_FILE) {
  if (fs.existsSync(file)) throw new Error(`${file} already exists. The split is frozen; delete it by hand only if you really mean to remake it.`);
  fs.writeFileSync(file, JSON.stringify(split, null, 2) + '\n', { flag: 'wx' });
}

function main() {
  if (fs.existsSync(SPLIT_FILE)) {
    console.error(`${SPLIT_FILE} already exists. The split is frozen; delete it by hand only if you really mean to remake it.`);
    process.exit(1);
  }
  const split = Object.assign(makeSplit(scanReplays()), { created: new Date().toISOString() });
  writeSplit(split);
  console.log(`Split written to replays/split.json (rule ${split.version}, test share ${split.testShare}, target ${split.target} final-test matches).`);
  console.log('| Side | Matches | Rounds | Groups |\n|---|---|---|---|');
  for (const c of counts(split)) console.log(`| ${c.side} | ${c.matches} | ${c.rounds} | ${c.groups} |`);
  const forced = split.files.filter(f => f.folder === 'pool' && f.side === 'learning' &&
    split.files.some(o => o.folder === 'old' && o.group === f.group));
  console.log(`Pool matches linked to the old matches (forced to learning): ${forced.length}, ${forced.reduce((s, f) => s + f.rounds, 0)} rounds.`);
}

if (require.main === module) main();

module.exports = { makeSplit, writeSplit, linkGroups, scanReplays, readSplit, filesFor, counts, SPLIT_FILE, SIDES, SALT, RULE_VERSION };
