/* Blind review of the grader. Node only. Reads the learning run's results.
   Usage:
     node evaluator/blind-review.js make [--from <folder>] [--out <folder>]   (defaults: replays/m4-runs/learning, replays)
       Draws 10 placements graded Inaccuracy, 10 graded Mistake or Blunder, and 6 where the played move added a dirty
       row but was graded Excellent or Good (seeded; at most 2 per round), mixed in random order. Writes
       replays/m4-blind-review.html (open it directly; it draws with ../engine.js and ../draw.js) and the answer key
       replays/m4-blind-key.json. The page shows the position and the two moves as A and B in random order: no grade,
       no loss, nothing says which move is suggested or which group an item is from.
     node evaluator/blind-review.js score "<answer line from the page>" [--out <folder>]
       Prints, for each group and for the first two together, how often the suggested move was judged better, about
       equal, the played move better, and can't tell ("can't tell" doesn't count as better or equal), with how many
       you called big or small; checks the target (the dirty-row group is left out of it); then each item's grade,
       loss and both planned lines. Saves the answers and the result in replays/m4-blind-answers.json.
     node evaluator/blind-review.js make2 [--from <folder>] [--out <folder>]   (defaults: replays/m4-runs/blind2, replays)
       The second blind review from the blind2 sample (check-grades.js blind2,
       graded with the default grader, Two judges): the same 26 items drawn the same way, plus 4 where the old grader
       (config.js gradingOld, run here) suggests a different move, shown as the old suggestion against the new one.
       Every item also has a "both are bad" box and an optional "your move". Writes replays/m4-blind2-review.html and
       replays/m4-blind2-key.json; the first review's files are left as they are.
     node evaluator/blind-review.js score2 "<answer line from the page>" [--out <folder>]
       As score, plus "both are bad" by group, the old-against-new counts, and each "your move" graded with the
       default grader as if played. Saves replays/m4-blind2-answers.json. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SP = require('./split.js');
const T = require('./timeline.js');
const G = require('./grade.js');
const M = require('./moves.js');
const CONFIG = require('./config.js');

const ROOT = path.join(__dirname, '..');
// Output files, in replays/ unless --out <folder> is given (the page expects js/engine.js and js/draw.js one folder up).
function outPaths(argv) {
  const k = argv.indexOf('--out');
  const dir = k >= 0 ? path.resolve(argv[k + 1]) : path.join(ROOT, 'replays');
  return { html: path.join(dir, 'm4-blind-review.html'), key: path.join(dir, 'm4-blind-key.json'), answers: path.join(dir, 'm4-blind-answers.json') };
}
const SALT = 'stack-lab-m4-blind-1';
const GROUPS = [
  { id: 'mistakeBlunder', name: 'Mistake or Blunder', count: 10, test: p => p.grade === 'Mistake' || p.grade === 'Blunder' },
  { id: 'inaccuracy', name: 'Inaccuracy', count: 10, test: p => p.grade === 'Inaccuracy' },
  { id: 'dirtyRow', name: 'added a dirty row, graded Excellent or Good', count: 6, test: p => (p.grade === 'Excellent' || p.grade === 'Good') && p.playedDirtyAdded > 0 }
];
const TARGET = { together: 14, mistakeBlunder: 8, inaccuracy: 6, playedBetterAtMost: 3 };
const PER_ROUND = 2;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const moveText = m => `${m.fromHold ? 'hold: ' : ''}${m.piece} ${m.rot}, column ${Math.min(...m.cells.map(c => c[0]))}${m.spin ? ` (${m.spin} spin)` : ''}`;
const lineText = line => line.map(s => `${s.fromHold ? 'h:' : ''}${s.piece}${s.rot}@${s.x}${s.spin ? '*' : ''}${s.attack ? `(+${s.attack})` : ''}`).join(' > ');
const clearText = s => (s.lines ? `clears ${s.lines} line${s.lines > 1 ? 's' : ''}${s.move.spin ? ` (${s.move.piece}-spin${s.move.spin === 'mini' ? ' mini' : ''})` : ''}` : 'no clear') +
  `, attack ${s.attack}`;

function make(argv) {
  const OUT = outPaths(argv);
  const k = argv.indexOf('--from');
  const dir = k >= 0 ? path.resolve(argv[k + 1]) : path.join(ROOT, 'replays', 'm4-runs', 'learning');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error(`no learning results in ${path.relative(ROOT, dir) || dir}: run node evaluator/check-grades.js learning first`);
  const saved = files.map(f => readJson(path.join(dir, f)));
  const candidates = saved.flatMap(s => s.rounds.flatMap(rd => rd.placements.filter(p => p.state === 'graded')
    .map(p => ({ s, round: rd.round, p, key: `${s.label}|${rd.round}|${p.i}` }))));
  const perRound = new Map(), used = new Set(), items = [];
  for (const g of GROUPS) {
    const pool = candidates.filter(c => g.test(c.p) && !used.has(c.key)).sort((a, b) => (sha(SALT + g.id + a.key) < sha(SALT + g.id + b.key) ? -1 : 1));
    let got = 0;
    for (const c of pool) {
      if (got >= g.count) break;
      const rk = `${c.s.label}|${c.round}`;
      if ((perRound.get(rk) || 0) >= PER_ROUND) continue;
      perRound.set(rk, (perRound.get(rk) || 0) + 1);
      used.add(c.key);
      items.push(Object.assign({ group: g.id }, c));
      got++;
    }
    if (got < g.count) console.log(`Only ${got} of ${g.count} items found for "${g.name}" (pool ${pool.length}).`);
  }
  items.sort((a, b) => (sha(SALT + 'order' + a.key) < sha(SALT + 'order' + b.key) ? -1 : 1));

  // Rebuild each needed round once, for the position before the move.
  const preps = new Map();
  const prepOf = c => {
    const pk = `${c.s.file}|${c.round}`;
    if (!preps.has(pk)) preps.set(pk, G.prepareRound(readJson(path.join(SP.SPLIT_FILE, '..', c.s.file)), c.round - 1));
    return preps.get(pk);
  };
  const page = [], key = [];
  items.forEach((c, n) => {
    const prep = prepOf(c), { record, position } = prep.items[c.p.i];
    const base = G.baseBefore(prep.tl, c.p.i);
    const prev = prep.tl.placements.slice(0, c.p.i).filter(r => r.player === record.player).pop();
    const opp = base.players[1 - record.player];
    const playedSide = parseInt(sha(SALT + 'side' + c.key)[0], 16) < 8 ? 'A' : 'B';
    const sideOf = s => ({ cells: s.move.cells, piece: s.move.piece, caption: clearText(s) });
    const pair = playedSide === 'A' ? [c.p.played, c.p.best] : [c.p.best, c.p.played];
    page.push({
      n: n + 1, board: record.boardBefore, piece: position.piece, hold: position.hold, next: position.next,
      incoming: record.pendingBefore.reduce((s, g) => s + g.lines, 0),
      b2b: prev ? prev.b2b : -1, combo: prev ? prev.combo : -1, surge: prev && prev.surge ? prev.surge : 0,
      oppHeight: T.stackHeight(opp.board), oppIncoming: opp.queue.reduce((s, g) => s + g.lines, 0),
      A: sideOf(pair[0]), B: sideOf(pair[1])
    });
    key.push({
      n: n + 1, group: c.group, playedSide, where: `${c.s.label} round ${c.round} player ${record.player} piece ${record.n} (${(record.t / 1000).toFixed(2)} s)`,
      grade: c.p.grade, loss: c.p.loss, firstPass: c.p.firstPass, labels: c.p.labels,
      played: { move: moveText(c.p.played.move), value: c.p.played.value, line: lineText(c.p.played.line) },
      suggested: { move: moveText(c.p.best.move), value: c.p.best.value, line: lineText(c.p.best.line) }
    });
  });
  fs.writeFileSync(OUT.key, JSON.stringify({ created: new Date().toISOString(), salt: SALT, items: key }, null, 2));
  fs.writeFileSync(OUT.html, html(page));
  console.log(`${items.length} items: ${GROUPS.map(g => `${items.filter(i => i.group === g.id).length} ${g.name}`).join(', ')}.`);
  console.log(`Page: ${path.relative(ROOT, OUT.html)} (open it in a browser). Answer key: ${path.relative(ROOT, OUT.key)} (don't open it before answering).`);
}

function html(items) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>M4 blind review</title>
<style>
  body { background: #111318; color: #e6e6e6; font: 15px/1.45 system-ui, sans-serif; margin: 24px; }
  h1 { font-size: 20px; } .item { border-top: 1px solid #333; padding: 18px 0; }
  .boards { display: flex; gap: 28px; flex-wrap: wrap; align-items: flex-start; } .board { text-align: center; }
  .info { color: #b8b8b8; margin: 6px 0 10px; } .cap { margin-top: 4px; color: #cfcfcf; }
  label { margin-right: 14px; cursor: pointer; } .q { margin-top: 10px; }
  textarea { width: 100%; height: 70px; background: #1b1e25; color: #e6e6e6; border: 1px solid #444; font: 13px monospace; }
  button { font: inherit; padding: 4px 12px; }
</style></head><body>
<h1>M4 blind review: which move is better?</h1>
<p>Each item shows the position before the move (with the piece in play, hold, the next pieces and incoming garbage), then two moves, A and B, with the placed piece outlined. Garbage that would enter is not shown on the A and B boards. Answer both questions for every item. Your answers stay in this browser; when you're done, copy the answer line at the bottom.</p>
<div id="items"></div>
<h2>Answer line</h2>
<p>Paste it into: <code>node evaluator/blind-review.js score "&lt;answer line&gt;"</code></p>
<textarea id="line" readonly></textarea><br><button id="copy">Copy</button> <span id="left"></span>
<script src="../js/engine.js"></script><script src="../js/draw.js"></script>
<script>
const ITEMS = ${JSON.stringify(items)};
const KEY = 'm4-blind-review-v1';
const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
const E = window.StackEngine, D = window.StackDraw, C = 16;
function draw(canvas, rows, cells, incoming) {
  const ctx = canvas.getContext('2d'), top = 2 * C, bx = 12;
  canvas.width = 10 * C + 2 * bx; canvas.height = 22 * C + 8;
  const board = rows.map(r => r.split('').map(ch => (ch === '.' ? null : ch)));
  for (const [x, y] of cells || []) board[y][x] = board[y][x] || 'G';
  D.well(ctx, board, bx, top, C); D.wellBorder(ctx, bx, top, C);
  if (incoming) { ctx.fillStyle = '#e04848'; const h = Math.min(20, incoming) * C; ctx.fillRect(2, top + 20 * C - h, 6, h); }
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
  for (const [x, y] of cells || []) ctx.strokeRect(bx + x * C + 1.5, top + (y - E.VISIBLE_TOP) * C + 1.5, C - 3, C - 3);
}
function placed(rows, side) {   // the board with the move's cells filled in its piece letter
  const out = rows.map(r => r.split(''));
  for (const [x, y] of side.cells) out[y][x] = side.piece;
  return out.map(r => r.join(''));
}
function line() {
  const toks = ITEMS.map(it => { const a = saved[it.n] || {}; return (a.c || '-') + (a.s || '-'); });
  document.getElementById('line').value = 'M4BR1 ' + toks.join(' ');
  const left = ITEMS.filter(it => !(saved[it.n] && saved[it.n].c && saved[it.n].s)).length;
  document.getElementById('left').textContent = left ? left + ' item(s) not fully answered' : 'all answered';
  localStorage.setItem(KEY, JSON.stringify(saved));
}
const root = document.getElementById('items');
for (const it of ITEMS) {
  const div = document.createElement('div'); div.className = 'item';
  const b2b = it.b2b >= 0 ? 'B2B x' + it.b2b : 'no B2B';
  div.innerHTML = '<h3>Item ' + it.n + '</h3><div class="info">Piece in play <b>' + it.piece + '</b> · hold <b>' + (it.hold || '–') + '</b> · next <b>' + it.next.join(' ') +
    '</b> · incoming ' + it.incoming + ' · ' + b2b + ' · combo ' + Math.max(0, it.combo) + ' · surge ' + it.surge +
    ' · opponent: height ' + it.oppHeight + ', incoming ' + it.oppIncoming + '</div>' +
    '<div class="boards"><div class="board"><canvas></canvas><div class="cap">before</div></div>' +
    '<div class="board"><canvas></canvas><div class="cap"><b>A</b>: ' + it.A.caption + '</div></div>' +
    '<div class="board"><canvas></canvas><div class="cap"><b>B</b>: ' + it.B.caption + '</div></div></div>' +
    '<div class="q">Which is better? ' + [['A', 'A'], ['B', 'B'], ['E', 'about equal'], ['C', "can't tell"]].map(([v, t]) =>
      '<label><input type="radio" name="c' + it.n + '" value="' + v + '"> ' + t + '</label>').join('') + '</div>' +
    '<div class="q">Is the difference big or small? ' + [['b', 'big'], ['s', 'small']].map(([v, t]) =>
      '<label><input type="radio" name="s' + it.n + '" value="' + v + '"> ' + t + '</label>').join('') + '</div>';
  root.appendChild(div);
  const cv = div.querySelectorAll('canvas');
  draw(cv[0], it.board, null, it.incoming);
  draw(cv[1], placed(it.board, it.A), it.A.cells, 0);
  draw(cv[2], placed(it.board, it.B), it.B.cells, 0);
  for (const input of div.querySelectorAll('input')) {
    const a = saved[it.n] || {};
    if ((input.name[0] === 'c' && a.c === input.value) || (input.name[0] === 's' && a.s === input.value)) input.checked = true;
    input.addEventListener('change', () => { saved[it.n] = saved[it.n] || {}; saved[it.n][input.name[0]] = input.value; line(); });
  }
}
document.getElementById('copy').onclick = () => { const t = document.getElementById('line'); t.select(); navigator.clipboard ? navigator.clipboard.writeText(t.value) : document.execCommand('copy'); };
line();
</script></body></html>
`;
}

// Tallies for a list of answered items.
function tally(list) {
  const t = { n: list.length, suggested: 0, equal: 0, played: 0, cantTell: 0, unanswered: 0, big: { suggested: 0, equal: 0, played: 0 }, small: { suggested: 0, equal: 0, played: 0 } };
  for (const x of list) {
    t[x.verdict]++;
    if (x.size && t[x.size] && t[x.size][x.verdict] !== undefined) t[x.size][x.verdict]++;
  }
  t.betterOrEqual = t.suggested + t.equal;
  return t;
}

function score(argv) {
  const OUT = outPaths(argv);
  const o = argv.indexOf('--out');
  const line = argv.slice(1).filter((a, k) => !(o >= 0 && (k + 1 === o || k + 1 === o + 1))).join(' ').trim();
  const m = /^M4BR1\s+(.*)$/.exec(line);
  if (!m) throw new Error('usage: node evaluator/blind-review.js score "M4BR1 Ab Bs ..." (the answer line from the page)');
  const key = readJson(OUT.key).items;
  const toks = m[1].trim().split(/\s+/);
  if (toks.length !== key.length) throw new Error(`the answer line has ${toks.length} answers, the key has ${key.length} items`);
  const answers = key.map((k, n) => {
    const [c, s] = toks[n].split('');
    const verdict = c === 'E' ? 'equal' : c === 'C' ? 'cantTell' : c === 'A' || c === 'B' ? (c === k.playedSide ? 'played' : 'suggested') : 'unanswered';
    return Object.assign({ verdict, size: s === 'b' ? 'big' : s === 's' ? 'small' : null, answer: toks[n] }, k);
  });
  const groups = Object.fromEntries(GROUPS.map(g => [g.id, tally(answers.filter(a => a.group === g.id))]));
  const together = tally(answers.filter(a => a.group !== 'dirtyRow'));
  const row = (name, t) => `| ${name} | ${t.n} | ${t.suggested} | ${t.equal} | ${t.played} | ${t.cantTell} | ${t.unanswered} | **${t.betterOrEqual}** | ` +
    `${t.big.suggested}/${t.small.suggested} | ${t.big.played}/${t.small.played} |`;
  console.log('| Group | Items | Suggested better | About equal | Played better | Can\'t tell | Unanswered | Better or equal | Suggested better: big/small | Played better: big/small |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  console.log(row('Inaccuracy', groups.inaccuracy));
  console.log(row('Mistake or Blunder', groups.mistakeBlunder));
  console.log(row('**both together**', together));
  console.log(row('dirty row, Excellent/Good (not in the target)', groups.dirtyRow));
  const checks = [
    [`together: better or equal in at least ${TARGET.together} of ${together.n}`, together.betterOrEqual >= TARGET.together],
    [`Mistake or Blunder: at least ${TARGET.mistakeBlunder} of ${groups.mistakeBlunder.n}`, groups.mistakeBlunder.betterOrEqual >= TARGET.mistakeBlunder],
    [`Inaccuracy: at least ${TARGET.inaccuracy} of ${groups.inaccuracy.n}`, groups.inaccuracy.betterOrEqual >= TARGET.inaccuracy],
    [`played move better in at most ${TARGET.playedBetterAtMost} of ${together.n}`, together.played <= TARGET.playedBetterAtMost]
  ];
  console.log('\nTarget ("can\'t tell" doesn\'t count as better or equal):');
  for (const [text, ok] of checks) console.log(`  ${ok ? 'met    ' : 'NOT met'}  ${text}`);
  if (together.unanswered || groups.dirtyRow.unanswered) console.log('  (some items are unanswered)');
  console.log('\nEach item:');
  for (const a of answers) {
    console.log(`\n${a.n}. [${GROUPS.find(g => g.id === a.group).name}] ${a.where}: graded ${a.grade}, loss ${a.loss.toFixed(3)}` +
      `${a.firstPass ? ` (width 16: ${a.firstPass.grade} ${a.firstPass.loss.toFixed(3)})` : ''}${a.labels.length ? `, labels ${a.labels.map(l => l.kind).join(', ')}` : ''}`);
    console.log(`   you: ${a.verdict === 'suggested' ? 'suggested better' : a.verdict === 'played' ? 'played better' : a.verdict}${a.size ? `, ${a.size}` : ''} (played was ${a.playedSide})`);
    console.log(`   played    ${a.played.move}  -> ${(100 * a.played.value).toFixed(1)}%  line ${a.played.line}`);
    console.log(`   suggested ${a.suggested.move}  -> ${(100 * a.suggested.value).toFixed(1)}%  line ${a.suggested.line}`);
  }
  fs.writeFileSync(OUT.answers, JSON.stringify({ scored: new Date().toISOString(), line, groups, together, checks, answers }, null, 2));
  console.log(`\nSaved to ${path.relative(ROOT, OUT.answers)}.`);
}

// ---- Second blind review ----
// Same groups and target as the first, from the blind2 sample (check-grades.js blind2), graded with the default
// grader (Two judges), plus 4 items where the old grader (config.js gradingOld) and the new one suggest different
// moves, shown as the old suggestion against the new one (not part of the target). Each item also has a "both are
// bad" box and an optional "your move" (click its cells on the "before" board), scored with the default grader.
const SALT2 = 'stack-lab-m4-blind2-1';
const OLD_VS_NEW = { id: 'oldVsNew', name: 'old suggestion against the new one', count: 4, tries: 40 };
function outPaths2(argv) {
  const k = argv.indexOf('--out');
  const dir = k >= 0 ? path.resolve(argv[k + 1]) : path.join(ROOT, 'replays');
  return { html: path.join(dir, 'm4-blind2-review.html'), key: path.join(dir, 'm4-blind2-key.json'), answers: path.join(dir, 'm4-blind2-answers.json') };
}

function make2(argv) {
  const OUT = outPaths2(argv);
  const k = argv.indexOf('--from');
  const dir = k >= 0 ? path.resolve(argv[k + 1]) : path.join(ROOT, 'replays', 'm4-runs', 'blind2');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error(`no blind2 sample in ${path.relative(ROOT, dir) || dir}: run node evaluator/check-grades.js blind2 first`);
  const saved = files.map(f => readJson(path.join(dir, f)));
  if (saved.some(s => !s.settings.twoJudges)) throw new Error('the blind2 sample was not graded with Two judges');
  const candidates = saved.flatMap(s => s.rounds.flatMap(rd => rd.placements.filter(p => p.state === 'graded')
    .map(p => ({ s, round: rd.round, p, key: `${s.label}|${rd.round}|${p.i}` }))));
  const perRound = new Map(), used = new Set(), items = [];
  const roomIn = c => (perRound.get(`${c.s.label}|${c.round}`) || 0) < PER_ROUND;
  const take = (c, group, extra) => {
    const rk = `${c.s.label}|${c.round}`;
    perRound.set(rk, (perRound.get(rk) || 0) + 1);
    used.add(c.key);
    items.push(Object.assign({ group }, c, extra || {}));
  };
  const seeded = id => (a, b) => (sha(SALT2 + id + a.key) < sha(SALT2 + id + b.key) ? -1 : 1);
  for (const g of GROUPS) {
    const pool = candidates.filter(c => g.test(c.p) && !used.has(c.key)).sort(seeded(g.id));
    let got = 0;
    for (const c of pool) {
      if (got >= g.count) break;
      if (!roomIn(c)) continue;
      take(c, g.id);
      got++;
    }
    if (got < g.count) console.log(`Only ${got} of ${g.count} items found for "${g.name}" (pool ${pool.length}).`);
  }

  // Rebuild each needed round once, for the position before the move (and the old grader).
  const preps = new Map();
  const prepOf = c => {
    const pk = `${c.s.file}|${c.round}`;
    if (!preps.has(pk)) preps.set(pk, G.prepareRound(readJson(path.join(SP.SPLIT_FILE, '..', c.s.file)), c.round - 1));
    return preps.get(pk);
  };
  // Old against new: seeded graded placements, the old grader run on each until 4 suggest a different move.
  const pool = candidates.filter(c => !used.has(c.key)).sort(seeded(OLD_VS_NEW.id));
  let got = 0, tried = 0;
  for (const c of pool) {
    if (got >= OLD_VS_NEW.count || tried >= OLD_VS_NEW.tries) break;
    if (!roomIn(c)) continue;
    tried++;
    const old = G.gradeAt(prepOf(c), c.p.i, { grading: CONFIG.gradingOld });
    if (old.state !== 'graded' || M.cellKey(old.best.move.cells) === M.cellKey(c.p.best.move.cells)) continue;
    take(c, OLD_VS_NEW.id, { old });
    got++;
  }
  console.log(`Old against new: ${got} of ${OLD_VS_NEW.count} found (${tried} placements run with the old grader).`);
  items.sort(seeded('order'));

  const page = [], key = [];
  items.forEach((c, n) => {
    const prep = prepOf(c), { record, position } = prep.items[c.p.i];
    const base = G.baseBefore(prep.tl, c.p.i);
    const prev = prep.tl.placements.slice(0, c.p.i).filter(r => r.player === record.player).pop();
    const opp = base.players[1 - record.player];
    const firstSide = parseInt(sha(SALT2 + 'side' + c.key)[0], 16) < 8 ? 'A' : 'B';
    const sideOf = s => ({ cells: s.move.cells, piece: s.move.piece, caption: clearText(s) });
    // Normal items: the played move against the suggestion. Old against new: the old suggestion against the new one.
    const first = c.group === OLD_VS_NEW.id ? c.old.best : c.p.played, second = c.p.best;
    const pair = firstSide === 'A' ? [first, second] : [second, first];
    page.push({
      n: n + 1, board: record.boardBefore, piece: position.piece, hold: position.hold, next: position.next,
      incoming: record.pendingBefore.reduce((s, g) => s + g.lines, 0),
      b2b: prev ? prev.b2b : -1, combo: prev ? prev.combo : -1, surge: prev && prev.surge ? prev.surge : 0,
      oppHeight: T.stackHeight(opp.board), oppIncoming: opp.queue.reduce((s, g) => s + g.lines, 0),
      A: sideOf(pair[0]), B: sideOf(pair[1])
    });
    const entry = {
      n: n + 1, group: c.group, where: `${c.s.label} round ${c.round} player ${record.player} piece ${record.n} (${(record.t / 1000).toFixed(2)} s)`,
      file: c.s.file, round: c.round, i: c.p.i,
      grade: c.p.grade, loss: c.p.loss, labels: c.p.labels,
      played: { move: moveText(c.p.played.move), cells: c.p.played.move.cells, value: c.p.played.value, line: lineText(c.p.played.line) },
      suggested: { move: moveText(c.p.best.move), cells: c.p.best.move.cells, value: c.p.best.value, line: lineText(c.p.best.line) }
    };
    if (c.group === OLD_VS_NEW.id) {
      Object.assign(entry, { oldSide: firstSide, newSide: firstSide === 'A' ? 'B' : 'A',
        old: { grade: c.old.grade, loss: c.old.loss, move: moveText(c.old.best.move), cells: c.old.best.move.cells, value: c.old.best.value, line: lineText(c.old.best.line) } });
    } else entry.playedSide = firstSide;
    key.push(entry);
  });
  fs.writeFileSync(OUT.key, JSON.stringify({ created: new Date().toISOString(), salt: SALT2, grader: 'Two judges (config.js grading)', items: key }, null, 2));
  fs.writeFileSync(OUT.html, html2(page));
  const groups = GROUPS.concat([OLD_VS_NEW]);
  console.log(`${items.length} items: ${groups.map(g => `${items.filter(i => i.group === g.id).length} ${g.name}`).join(', ')}.`);
  console.log(`Page: ${path.relative(ROOT, OUT.html)} (open it in a browser). Answer key: ${path.relative(ROOT, OUT.key)} (don't open it before answering).`);
}

function html2(items) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>M4 blind review 2</title>
<style>
  body { background: #111318; color: #e6e6e6; font: 15px/1.45 system-ui, sans-serif; margin: 24px; }
  h1 { font-size: 20px; } .item { border-top: 1px solid #333; padding: 18px 0; }
  .boards { display: flex; gap: 28px; flex-wrap: wrap; align-items: flex-start; } .board { text-align: center; }
  .info { color: #b8b8b8; margin: 6px 0 10px; } .cap { margin-top: 4px; color: #cfcfcf; }
  label { margin-right: 14px; cursor: pointer; } .q { margin-top: 10px; } .mine { color: #f2c94c; }
  canvas.pick { cursor: crosshair; }
  textarea { width: 100%; height: 70px; background: #1b1e25; color: #e6e6e6; border: 1px solid #444; font: 13px monospace; }
  button { font: inherit; padding: 2px 10px; }
</style></head><body>
<h1>M4 blind review 2: which move is better?</h1>
<p>Each item shows the position before the move (with the piece in play, hold, the next pieces and incoming garbage), then two moves, A and B, with the placed piece outlined. Garbage that would enter is not shown on the A and B boards.</p>
<p>For every item: which is better, and is the difference big or small. Optional: tick <b>both are bad</b> if neither A nor B is a move you'd want; and mark <b>your move</b> by clicking its four cells on the "before" board (the piece in play or the hold piece; click a cell again to remove it). Your answers stay in this browser; when you're done, copy the answer line at the bottom.</p>
<div id="items"></div>
<h2>Answer line</h2>
<p>Paste it into: <code>node evaluator/blind-review.js score2 "&lt;answer line&gt;"</code></p>
<textarea id="line" readonly></textarea><br><button id="copy">Copy</button> <span id="left"></span>
<script src="../js/engine.js"></script><script src="../js/draw.js"></script>
<script>
const ITEMS = ${JSON.stringify(items)};
const KEY = 'm4-blind2-review-v1';
const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
const E = window.StackEngine, D = window.StackDraw, C = 16, BX = 12, TOP = 2 * C;
function draw(canvas, rows, cells, incoming, mine) {
  const ctx = canvas.getContext('2d');
  canvas.width = 10 * C + 2 * BX; canvas.height = 22 * C + 8;
  const board = rows.map(r => r.split('').map(ch => (ch === '.' ? null : ch)));
  for (const [x, y] of cells || []) board[y][x] = board[y][x] || 'G';
  D.well(ctx, board, BX, TOP, C); D.wellBorder(ctx, BX, TOP, C);
  if (incoming) { ctx.fillStyle = '#e04848'; const h = Math.min(20, incoming) * C; ctx.fillRect(2, TOP + 20 * C - h, 6, h); }
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
  for (const [x, y] of cells || []) ctx.strokeRect(BX + x * C + 1.5, TOP + (y - E.VISIBLE_TOP) * C + 1.5, C - 3, C - 3);
  ctx.fillStyle = 'rgba(242,201,76,0.75)';
  for (const [x, y] of mine || []) ctx.fillRect(BX + x * C + 3, TOP + (y - E.VISIBLE_TOP) * C + 3, C - 6, C - 6);
}
function placed(rows, side) {   // the board with the move's cells filled in its piece letter
  const out = rows.map(r => r.split(''));
  for (const [x, y] of side.cells) out[y][x] = side.piece;
  return out.map(r => r.join(''));
}
function token(a) {
  const mine = (a.m || []).length ? ':' + a.m.map(([x, y]) => x + '.' + y).join('_') : '';
  return (a.c || '-') + (a.s || '-') + (a.b ? 'x' : '-') + mine;
}
function line() {
  document.getElementById('line').value = 'M4BR2 ' + ITEMS.map(it => token(saved[it.n] || {})).join(' ');
  const left = ITEMS.filter(it => !(saved[it.n] && saved[it.n].c && saved[it.n].s)).length;
  const partial = ITEMS.filter(it => saved[it.n] && saved[it.n].m && saved[it.n].m.length && saved[it.n].m.length !== 4).length;
  document.getElementById('left').textContent = (left ? left + ' item(s) not fully answered' : 'all answered') + (partial ? '; ' + partial + ' "your move" with other than 4 cells' : '');
  localStorage.setItem(KEY, JSON.stringify(saved));
}
const root = document.getElementById('items');
for (const it of ITEMS) {
  const div = document.createElement('div'); div.className = 'item';
  const b2b = it.b2b >= 0 ? 'B2B x' + it.b2b : 'no B2B';
  div.innerHTML = '<h3>Item ' + it.n + '</h3><div class="info">Piece in play <b>' + it.piece + '</b> · hold <b>' + (it.hold || '–') + '</b> · next <b>' + it.next.join(' ') +
    '</b> · incoming ' + it.incoming + ' · ' + b2b + ' · combo ' + Math.max(0, it.combo) + ' · surge ' + it.surge +
    ' · opponent: height ' + it.oppHeight + ', incoming ' + it.oppIncoming + '</div>' +
    '<div class="boards"><div class="board"><canvas class="pick"></canvas><div class="cap">before <span class="mine"></span> <button class="clear">clear my move</button></div></div>' +
    '<div class="board"><canvas></canvas><div class="cap"><b>A</b>: ' + it.A.caption + '</div></div>' +
    '<div class="board"><canvas></canvas><div class="cap"><b>B</b>: ' + it.B.caption + '</div></div></div>' +
    '<div class="q">Which is better? ' + [['A', 'A'], ['B', 'B'], ['E', 'about equal'], ['C', "can't tell"]].map(([v, t]) =>
      '<label><input type="radio" name="c' + it.n + '" value="' + v + '"> ' + t + '</label>').join('') + '</div>' +
    '<div class="q">Is the difference big or small? ' + [['b', 'big'], ['s', 'small']].map(([v, t]) =>
      '<label><input type="radio" name="s' + it.n + '" value="' + v + '"> ' + t + '</label>').join('') + '</div>' +
    '<div class="q"><label><input type="checkbox" name="b' + it.n + '"> both are bad</label></div>';
  root.appendChild(div);
  const cv = div.querySelectorAll('canvas');
  const a = saved[it.n] = saved[it.n] || {};
  const mineText = div.querySelector('.mine');
  const redraw = () => { draw(cv[0], it.board, null, it.incoming, a.m); mineText.textContent = (a.m || []).length ? '(your move: ' + a.m.length + ' of 4 cells)' : ''; };
  redraw();
  draw(cv[1], placed(it.board, it.A), it.A.cells, 0);
  draw(cv[2], placed(it.board, it.B), it.B.cells, 0);
  cv[0].addEventListener('click', ev => {
    const r = cv[0].getBoundingClientRect();
    const px = (ev.clientX - r.left) * cv[0].width / r.width, py = (ev.clientY - r.top) * cv[0].height / r.height;
    const x = Math.floor((px - BX) / C), y = E.VISIBLE_TOP + Math.floor((py - TOP) / C);
    if (x < 0 || x > 9 || y < E.SPAWN_Y || y > 39 || it.board[y][x] !== '.') return;
    a.m = a.m || [];
    const k = a.m.findIndex(([cx, cy]) => cx === x && cy === y);
    if (k >= 0) a.m.splice(k, 1); else if (a.m.length < 4) a.m.push([x, y]);
    redraw(); line();
  });
  div.querySelector('.clear').addEventListener('click', () => { a.m = []; redraw(); line(); });
  for (const input of div.querySelectorAll('input')) {
    const t = input.name[0];
    if (t === 'b') input.checked = !!a.b;
    else if (a[t] === input.value) input.checked = true;
    input.addEventListener('change', () => { if (t === 'b') a.b = input.checked; else a[t] = input.value; line(); });
  }
}
document.getElementById('copy').onclick = () => { const t = document.getElementById('line'); t.select(); navigator.clipboard ? navigator.clipboard.writeText(t.value) : document.execCommand('copy'); };
line();
</script></body></html>
`;
}

// "Your move" from the page, graded with the default grader as if it had been played: the reachable move with those
// cells (piece in play or hold; if several spins reach them, the one worth most). Null if no listed move has them.
function gradeYourMove(prep, i, cells) {
  const ctx = G.contextAt(prep, i);
  const want = M.cellKey(cells);
  const found = M.findMoves(ctx.position);
  const matches = found.current.concat(found.hold || []).filter(m => M.cellKey(m.cells) === want);
  let best = null;
  for (const m of matches) {
    const r = G.gradePlacement(Object.assign({}, ctx, { played: { piece: m.piece, cells: m.cells, spin: m.spin } }));
    if (r.state !== 'graded') continue;
    if (!best || r.played.value > best.played.value) best = r;
  }
  return best;
}

function score2(argv) {
  const OUT = outPaths2(argv);
  const o = argv.indexOf('--out');
  const line = argv.slice(1).filter((a, k) => !(o >= 0 && (k + 1 === o || k + 1 === o + 1))).join(' ').trim();
  const m = /^M4BR2\s+(.*)$/.exec(line);
  if (!m) throw new Error('usage: node evaluator/blind-review.js score2 "M4BR2 Ab- Bsx:4.33_4.34_4.35_5.35 ..." (the answer line from the page)');
  const key = readJson(OUT.key).items;
  const toks = m[1].trim().split(/\s+/);
  if (toks.length !== key.length) throw new Error(`the answer line has ${toks.length} answers, the key has ${key.length} items`);
  const answers = key.map((k, n) => {
    const [head, cellsText] = toks[n].split(':');
    const [c, s, b] = head.split('');
    const mine = cellsText ? cellsText.split('_').map(t => t.split('.').map(Number)) : null;
    let verdict;
    if (c === 'E') verdict = 'equal';
    else if (c === 'C') verdict = 'cantTell';
    else if (c !== 'A' && c !== 'B') verdict = 'unanswered';
    else if (k.group === OLD_VS_NEW.id) verdict = c === k.newSide ? 'newBetter' : 'oldBetter';
    else verdict = c === k.playedSide ? 'played' : 'suggested';
    return Object.assign({ verdict, size: s === 'b' ? 'big' : s === 's' ? 'small' : null, bothBad: b === 'x', mine, answer: toks[n] }, k);
  });
  const groups = Object.fromEntries(GROUPS.map(g => [g.id, tally(answers.filter(a => a.group === g.id))]));
  const together = tally(answers.filter(a => a.group === 'mistakeBlunder' || a.group === 'inaccuracy'));
  const bad = list => list.filter(a => a.bothBad).length;
  const row = (name, t, list) => `| ${name} | ${t.n} | ${t.suggested} | ${t.equal} | ${t.played} | ${t.cantTell} | ${t.unanswered} | **${t.betterOrEqual}** | ` +
    `${t.big.suggested}/${t.small.suggested} | ${t.big.played}/${t.small.played} | ${bad(list)} |`;
  const of = id => answers.filter(a => a.group === id);
  console.log('| Group | Items | Suggested better | About equal | Played better | Can\'t tell | Unanswered | Better or equal | Suggested better: big/small | Played better: big/small | Both are bad |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  console.log(row('Inaccuracy', groups.inaccuracy, of('inaccuracy')));
  console.log(row('Mistake or Blunder', groups.mistakeBlunder, of('mistakeBlunder')));
  console.log(row('**both together**', together, of('inaccuracy').concat(of('mistakeBlunder'))));
  console.log(row('dirty row, Excellent/Good (not in the target)', groups.dirtyRow, of('dirtyRow')));
  const ovn = of(OLD_VS_NEW.id);
  const cnt = v => ovn.filter(a => a.verdict === v).length;
  console.log(`\nOld suggestion against the new one (not in the target), ${ovn.length} items: new better ${cnt('newBetter')}, about equal ${cnt('equal')}, old better ${cnt('oldBetter')}, can't tell ${cnt('cantTell')}, unanswered ${cnt('unanswered')}; both are bad ${bad(ovn)}.`);
  const checks = [
    [`together: better or equal in at least ${TARGET.together} of ${together.n}`, together.betterOrEqual >= TARGET.together],
    [`Mistake or Blunder: at least ${TARGET.mistakeBlunder} of ${groups.mistakeBlunder.n}`, groups.mistakeBlunder.betterOrEqual >= TARGET.mistakeBlunder],
    [`Inaccuracy: at least ${TARGET.inaccuracy} of ${groups.inaccuracy.n}`, groups.inaccuracy.betterOrEqual >= TARGET.inaccuracy],
    [`played move better in at most ${TARGET.playedBetterAtMost} of ${together.n}`, together.played <= TARGET.playedBetterAtMost]
  ];
  console.log('\nTarget ("can\'t tell" doesn\'t count as better or equal):');
  for (const [text, ok] of checks) console.log(`  ${ok ? 'met    ' : 'NOT met'}  ${text}`);
  const pass = checks.every(([, ok]) => ok);
  console.log(`  -> ${pass ? 'PASS' : 'FAIL'}`);
  if (answers.some(a => a.verdict === 'unanswered')) console.log('  (some items are unanswered)');

  // Your moves, graded with the default grader as if played.
  const preps = new Map();
  const prepOf = a => {
    const pk = `${a.file}|${a.round}`;
    if (!preps.has(pk)) preps.set(pk, G.prepareRound(readJson(path.join(SP.SPLIT_FILE, '..', a.file)), a.round - 1));
    return preps.get(pk);
  };
  for (const a of answers) {
    if (!a.mine) continue;
    if (a.mine.length !== 4) { a.yourMove = { error: `${a.mine.length} cells marked, not 4` }; continue; }
    const r = gradeYourMove(prepOf(a), a.i, a.mine);
    const same = cells => M.cellKey(cells) === M.cellKey(a.mine);
    a.yourMove = r ? { move: moveText(r.played.move), value: r.played.value, grade: r.grade, loss: r.loss, rank: r.playedRank, ties: r.playedTies,
      line: lineText(r.played.line), isPlayed: same(a.played.cells), isSuggested: same(a.suggested.cells), isOld: !!(a.old && same(a.old.cells)) }
      : { error: 'no reachable move has those cells' };
  }

  console.log('\nEach item:');
  for (const a of answers) {
    const g = GROUPS.concat([OLD_VS_NEW]).find(x => x.id === a.group).name;
    console.log(`\n${a.n}. [${g}] ${a.where}: graded ${a.grade}, loss ${a.loss.toFixed(3)}${a.labels.length ? `, labels ${a.labels.map(l => l.kind).join(', ')}` : ''}`);
    const side = a.group === OLD_VS_NEW.id ? `old was ${a.oldSide}, new was ${a.newSide}` : `played was ${a.playedSide}`;
    console.log(`   you: ${a.verdict}${a.size ? `, ${a.size}` : ''}${a.bothBad ? ', both are bad' : ''} (${side})`);
    console.log(`   played    ${a.played.move}  -> ${(100 * a.played.value).toFixed(1)}%  line ${a.played.line}`);
    console.log(`   suggested ${a.suggested.move}  -> ${(100 * a.suggested.value).toFixed(1)}%  line ${a.suggested.line}`);
    if (a.old) console.log(`   old       ${a.old.move}  -> ${(100 * a.old.value).toFixed(1)}% (old grader's own look-ahead; it graded the played move ${a.old.grade}, loss ${a.old.loss.toFixed(3)})  line ${a.old.line}`);
    if (a.yourMove) {
      const y = a.yourMove;
      if (y.error) console.log(`   your move: ${y.error}`);
      else console.log(`   your move ${y.move}  -> ${(100 * y.value).toFixed(1)}%, would be ${y.grade} (loss ${y.loss.toFixed(3)}), model rank ${y.rank}${y.ties ? ` (tied with ${y.ties})` : ''}` +
        `${y.isPlayed ? ' = the played move' : ''}${y.isSuggested ? ' = the suggestion' : ''}${y.isOld ? ' = the old suggestion' : ''}  line ${y.line}`);
    }
  }
  fs.writeFileSync(OUT.answers, JSON.stringify({ scored: new Date().toISOString(), line, groups, together, checks, pass, answers }, null, 2));
  console.log(`\nSaved to ${path.relative(ROOT, OUT.answers)}.`);
}

function main(argv) {
  if (argv[0] === 'make') return make(argv);
  if (argv[0] === 'score') return score(argv);
  if (argv[0] === 'make2') return make2(argv);
  if (argv[0] === 'score2') return score2(argv);
  console.error('usage: node evaluator/blind-review.js make|make2 [--from <folder>]  |  score|score2 "<answer line>"');
  process.exit(1);
}

if (require.main === module) { try { main(process.argv.slice(2)); } catch (e) { console.error(e.message || e); process.exit(1); } }
module.exports = { tally, GROUPS, TARGET, OLD_VS_NEW, gradeYourMove };
