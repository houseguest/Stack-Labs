/* Prints a readable timeline of one round, its spikes, how it ended, and both players' stats.
   Usage: node evaluator/print-round.js <file.ttrm | timeline.json> [round] [--all] [--terms] [--fitted | --m3]
     round: 1-based, for .ttrm files (default 1). A .json file is one MatchTimeline (for example a Stack lab game).
     --all: print every placement, not only the ones with a label.
     --terms: add the eval's four terms (health, threat, tempo, pressure) in lines, player 0's side.
     --fitted: the M6 fit's eval weights (config.js evalFitted); --m3: M3's. Default: M7's (evalM7).
   The eval column is player 0's win chance after the placement (eval.js). M7 passed its eval test on SS to X+ matches
   only, and in the first 20 s of X+ rounds it was no better than 50%.
   Reads labels.js, stats.js and eval.js, which see only the MatchTimeline. */
'use strict';
const fs = require('fs');
const T = require('./timeline.js');
const L = require('./labels.js');
const S = require('./stats.js');
const E = require('./eval.js');
const CONFIG = require('./config.js');

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
// Rounds -0.000 (float noise, for example in DS/S = VS/100 - APM/60) to 0.000.
const num = (x, d = 2) => (x === null || x === undefined ? '–' : (Math.abs(x) < 0.5 / 10 ** d ? 0 : x).toFixed(d));
const zeroDash = x => (x ? String(x) : '-');
const secs = t => (t / 1000).toFixed(2);
const pct = p => `${(100 * p).toFixed(0)}%`;
const signed = x => (Math.abs(x) < 0.05 ? '0.0' : (x > 0 ? '+' : '') + x.toFixed(1));
const TERM_COLUMNS = [['health', 'health'], ['threat', 'threat'], ['tempo', 'tempo'], ['pressure', 'press']];

function note(tag) {
  switch (tag.kind) {
    case 'allClear': return 'ALL CLEAR';
    case 'b2b':
      if (tag.what === 'start') return tag.level ? `B2B on, ×${tag.level}` : 'B2B on';
      if (tag.what === 'continue') return `B2B ×${tag.level}`;
      if (tag.what === 'break') return tag.from ? `B2B broken (was ×${tag.from})` : 'B2B lost';
      return `B2B ×${tag.level} (was ×${tag.from})`;
    case 'surge': return tag.what === 'release' ? `SURGE released ${tag.amount}` : tag.from ? `surge ${tag.level}` : `surge charging: ${tag.level}`;
    case 'combo': return `combo ${tag.level}`;
    case 'spike': return `SPIKE ${tag.lines} lines${tag.kill ? ', KILL' : ''}`;
    default: return null; // clear, cancel and garbageIn have their own columns
  }
}

function endText(tl, e) {
  switch (e.reason) {
    case 'winner': return 'won';
    case 'topout': return 'topped out';
    case 'garbage': return 'pushed out by garbage';
    case 'disconnect': return 'disconnected';
    default: return tl.winner === 1 - e.player ? 'lost, cause not recorded' : 'no result recorded';
  }
}

function clearsText(st) {
  const { none, full, mini } = st.bySpin;
  const parts = [['singles', none[1]], ['doubles', none[2]], ['triples', none[3]], ['quads', none[4]],
    ['full spin 1/2/3', full[1] + full[2] + full[3] ? `${full[1]}/${full[2]}/${full[3]}` : 0],
    ['mini spin 1/2', mini[1] + mini[2] ? `${mini[1]}/${mini[2]}` : 0],
    ['spins, no lines', full[0] + mini[0]], ['non-T spins', st.allSpins], ['All Clears', st.allClears]];
  return parts.filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
}

// What the eval column is, per weight set (a hand-made config without the block uses its own weights: M3's text).
const WEIGHT_TEXT = {
  m7: cfg => (cfg.evalM7 ? 'M7 weights; tested on SS to X+ only' : "M3's weights"),
  fitted: cfg => (cfg.evalFitted ? 'M6 fitted weights; not shown reliable in the first 20 s' : "M3's weights"),
  m3: () => "M3's weights"
};

// The whole printout as one string. opts = { all: false, terms: false, fitted: false, m3: false } (eval weights:
// M7 by default, fitted = the M6 fit, m3 = M3's).
function formatRound(tl, cfg = CONFIG, opts = {}) {
  const lab = L.labelRound(tl, cfg);
  const stats = S.roundStats(tl, cfg);
  const weights = opts.m3 ? 'm3' : opts.fitted ? 'fitted' : 'm7';
  const ev = E.evalRound(tl, E.withWeights(cfg, weights)); // ev.points[0] is the start, ev.points[i + 1] is after placement i
  const names = tl.players.map(p => p.name);
  const w = Math.max(6, ...names.map(n => n.length));
  const out = [];

  out.push(`Round ${tl.round} (${tl.source}): ${names[0]} vs ${names[1]}`);
  for (const e of lab.ends) {
    const when = e.fromLastPiece ? `last piece at ${secs(e.t)} s (no end recorded)` : `at ${secs(e.t)} s (frame ${e.frame})`;
    out.push(`  ${pad(names[e.player], w)}  ${endText(tl, e)}, ${when}${e.surgeHeld ? `, holding ${e.surgeHeld} surge` : ''}`);
  }

  const termHead = opts.terms ? TERM_COLUMNS.map(([, h]) => ' ' + lpad(h, 6)).join('') : '';
  out.push('', `eval = ${names[0]}'s win chance after the placement (${WEIGHT_TEXT[weights](cfg)})${opts.terms ? `; health, threat, tempo, press = the eval's terms in lines, ${names[0]}'s side` : ''}`);
  out.push(`${lpad('time', 8)}  ${pad('player', w)} ${lpad('#', 4)}  piece  ${pad('clear', 20)} ${lpad('atk', 4)} ${lpad('sent', 4)} ${lpad('canc', 4)} ${lpad('in', 4)} ${lpad('eval', 5)}${termHead}  notes`);
  let hidden = 0;
  lab.placements.forEach((p, i) => {
    if (!opts.all && !p.tags.length) { hidden++; return; }
    const r = tl.placements[i];
    const clear = p.tags.find(t => t.kind === 'clear');
    const notes = p.tags.map(note).filter(Boolean).join(', ');
    const pt = ev.points[i + 1];
    const terms = opts.terms ? TERM_COLUMNS.map(([k]) => ' ' + lpad(signed(pt.terms[k].total), 6)).join('') : '';
    out.push(`${lpad(secs(r.t), 6)} s  ${pad(names[r.player], w)} ${lpad(r.n, 4)}  ${pad(r.piece, 5)}  ${pad(clear ? clear.name : '', 20)} ` +
      `${lpad(zeroDash(r.attack), 4)} ${lpad(zeroDash(r.sent), 4)} ${lpad(zeroDash(r.cancelled), 4)} ${lpad(zeroDash(r.garbageIn), 4)} ` +
      `${lpad(pct(pt.p[0]), 5)}${terms}  ${notes}`.trimEnd());
  });
  if (hidden) out.push(`(${hidden} placements with no label hidden; --all shows them)`);

  out.push('', `Spikes (${cfg.spike.minLines}+ lines sent, each send under ${cfg.spike.gapFrames} frames after the last):`);
  if (!lab.spikes.length) out.push('  none');
  for (const s of lab.spikes) {
    const first = tl.placements[s.first], last = tl.placements[s.last];
    out.push(`  ${secs(s.startT)}–${secs(s.endT)} s  ${pad(names[s.player], w)}  #${first.n}–#${last.n}  ${s.lines} lines in ${s.sends} sends (attack ${s.attack})${s.kill ? '  KILL' : ''}`);
  }

  const rows = [
    ['pieces', st => st.pieces], ['time (s)', st => num(st.seconds) + (st.end.fromLastPiece ? ' ≈' : '')],
    ['attack', st => st.attack], ['sent', st => st.sent], ['garbage cleared', st => st.garbageCleared],
    ['APM', st => num(st.apm)], ['PPS', st => num(st.pps)], ['VS', st => num(st.vs)], ['APP', st => num(st.app, 3)],
    ['DS/S', st => num(st.dss, 3)], ['DS/P', st => num(st.dsp, 3)], ['GbE', st => num(st.gbe, 3)], ['cheese index', st => num(st.cheese, 1)],
    ['top B2B', st => (st.topB2b >= 0 ? `×${st.topB2b}` : '–')], ['top combo', st => (st.topCombo >= 1 ? st.topCombo : '–')],
    ['max spike', st => st.maxSpike], ['spikes (kills)', st => `${st.spikes} (${st.killSpikes})`],
    ['surge releases', st => (st.surgeReleases === null ? '–' : `${st.surgeReleases} (${st.surgeReleased} lines)`)]
  ];
  const cw = Math.max(12, w);
  out.push('', `Stats${stats.some(st => st.end.fromLastPiece) ? ' (≈: time taken from the last piece)' : ''}`);
  out.push(`  ${pad('', 16)} ${lpad(names[0], cw)} ${lpad(names[1], cw)}`);
  for (const [k, f] of rows) out.push(`  ${pad(k, 16)} ${lpad(f(stats[0]), cw)} ${lpad(f(stats[1]), cw)}`);
  for (const st of stats) out.push(`  clears, ${names[st.player]}: ${clearsText(st)}`);
  return out.join('\n');
}

// One round's MatchTimeline from a .ttrm (round is 1-based, default 1) or a timeline .json file.
// Prints the problem and exits if the round is out of range or the timeline isn't valid. Also used by eval-round.js.
function loadTimeline(file, roundArg) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  let tl;
  if (json.replay) {
    const TT = require('./adapters/ttrm.js'); // Node only; loads the replay engine
    const rounds = json.replay.rounds.length;
    const round = roundArg ? Number(roundArg) : 1;
    if (!Number.isInteger(round) || round < 1 || round > rounds) {
      console.error(`round must be 1..${rounds}`);
      process.exit(1);
    }
    tl = TT.rebuildRound(json, round - 1).timeline;
  } else {
    tl = json;
  }
  const problems = T.validateTimeline(tl);
  if (problems.length) {
    console.error('not a valid MatchTimeline:\n  ' + problems.slice(0, 10).join('\n  '));
    process.exit(1);
  }
  return tl;
}

function main(argv) {
  const args = argv.filter(a => !['--all', '--terms', '--fitted', '--m3'].includes(a));
  if (!args[0] || (argv.includes('--fitted') && argv.includes('--m3'))) {
    console.error('usage: node evaluator/print-round.js <file.ttrm | timeline.json> [round] [--all] [--terms] [--fitted | --m3]');
    process.exit(1);
  }
  const tl = loadTimeline(args[0], args[1]);
  console.log(formatRound(tl, CONFIG, { all: argv.includes('--all'), terms: argv.includes('--terms'), fitted: argv.includes('--fitted'), m3: argv.includes('--m3') }));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { formatRound, loadTimeline };
