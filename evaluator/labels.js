/* Stack Lab evaluator: labels for each placement of a MatchTimeline, plus its spikes and how the round ended.
   Reads only the timeline (evaluator/timeline.js), so it works the same on Stack lab games and TETR.IO replays.
   Attack, b2b, combo and surge are taken from the records as they are; nothing is recomputed.
   Thresholds come from evaluator/config.js. No DOM.

   labelRound(tl, cfg) -> {
     placements: [{ i, player, n, t, tags }],   // one per tl.placements entry, same order; i = index in tl.placements
     spikes: [{ player, lines, attack, first, last, firstFrame, lastFrame, startT, endT, sends, kill }],
     ends: [{ player, frame, t, reason, fromLastPiece, surgeHeld }]
   }
   Tags (each has a `kind`):
     clear     { name, clearType, spin, allSpin, piece, lines }   a line clear, or a spin that cleared nothing
     allClear  {}
     b2b       { what: 'start' | 'continue' | 'break' | 'reset', level, from }   level = record b2b after, from = before
     surge     { what: 'charge', level, from } | { what: 'release', amount }      only when the record has surge data
     combo     { level }
     cancel    { lines }       pending garbage this placement cancelled
     garbageIn { lines }       garbage rows that entered
     spike     { lines, attack, kill }   on the placement that ends a spike (index into `spikes` as spike) */
(function (root) {
  'use strict';
  const T = root.StackTimeline || require('./timeline.js');
  const CONFIG = root.StackEvalConfig || require('./config.js');

  const LINE_NAMES = ['', 'single', 'double', 'triple', 'quad'];

  // A readable name: 'quad', 'T-spin double', 'T-spin mini single', 'L-spin mini single', 'T-spin' (no lines).
  function clearName(r) {
    const lines = LINE_NAMES[r.lines] || `${r.lines} lines`;
    if (!r.spin) return lines;
    const spin = `${r.piece}-spin${r.spin === 'mini' ? ' mini' : ''}`;
    return r.lines ? `${spin} ${lines}` : spin;
  }

  // Every run of sends for one player: placements with sent > 0, each less than gapFrames after the previous send.
  // Placements that send nothing neither add to a run nor keep it going (the same as TETR.IO's spike counter).
  function sendRuns(tl, player, cfg = CONFIG) {
    const runs = [];
    let cur = null;
    tl.placements.forEach((r, i) => {
      if (r.player !== player || r.sent <= 0) return;
      if (cur && r.frame - cur.lastFrame < cfg.spike.gapFrames) {
        cur.lines += r.sent; cur.attack += r.attack; cur.sends++;
        cur.last = i; cur.lastFrame = r.frame; cur.endT = r.t;
      } else {
        cur = { player, lines: r.sent, attack: r.attack, first: i, last: i, firstFrame: r.frame, lastFrame: r.frame, startT: r.t, endT: r.t, sends: 1 };
        runs.push(cur);
      }
    });
    return runs;
  }

  // Did this spike kill? The opponent ended by topout or garbage within windowFrames of its last send,
  // and took garbage between its first send and their death.
  function isKill(tl, spike, cfg) {
    const opp = 1 - spike.player;
    const end = T.endOf(tl, opp);
    if (end.reason !== 'topout' && end.reason !== 'garbage') return false;
    const gap = end.frame - spike.lastFrame;
    if (gap < 0 || gap > cfg.killSpike.windowFrames) return false;
    return tl.placements.some(r => r.player === opp && r.t >= spike.startT && r.t <= end.t && r.garbageIn > 0);
  }

  // Spikes for both players (runs of at least spike.minLines), in time order of their first send.
  function findSpikes(tl, cfg = CONFIG) {
    const spikes = [0, 1].flatMap(p => sendRuns(tl, p, cfg)).filter(s => s.lines >= cfg.spike.minLines);
    for (const s of spikes) s.kill = isKill(tl, s, cfg);
    return spikes.sort((a, b) => a.startT - b.startT || a.player - b.player);
  }

  function placementTags(r, prev, cfg) {
    const tags = [];
    if (r.lines > 0 || r.spin) {
      tags.push({ kind: 'clear', name: clearName(r), clearType: r.clearType, spin: r.spin, allSpin: r.allSpin, piece: r.piece, lines: r.lines });
    }
    if (r.allClear) tags.push({ kind: 'allClear' });

    const b2bBefore = prev ? prev.b2b : -1;
    if (r.b2b !== b2bBefore) {
      let what;
      if (r.b2b === -1) what = 'break';
      else if (b2bBefore === -1) what = 'start';
      else what = r.b2b > b2bBefore ? 'continue' : 'reset';
      tags.push({ kind: 'b2b', what, level: r.b2b, from: b2bBefore });
    }

    if (r.surge !== null) {
      const surgeBefore = prev && prev.surge !== null ? prev.surge : 0;
      if (r.surge > surgeBefore) tags.push({ kind: 'surge', what: 'charge', level: r.surge, from: surgeBefore });
      // Only the engine's own released amount is used; without it (null or missing) there's no release label.
      if (r.surgeReleased > 0) tags.push({ kind: 'surge', what: 'release', amount: r.surgeReleased });
    }

    if (r.lines > 0 && r.combo >= cfg.combo.minShown) tags.push({ kind: 'combo', level: r.combo });
    if (r.cancelled > 0) tags.push({ kind: 'cancel', lines: r.cancelled });
    if (r.garbageIn > 0) tags.push({ kind: 'garbageIn', lines: r.garbageIn });
    return tags;
  }

  function labelRound(tl, cfg = CONFIG) {
    const prev = [null, null];
    const placements = tl.placements.map((r, i) => {
      const tags = placementTags(r, prev[r.player], cfg);
      prev[r.player] = r;
      return { i, player: r.player, n: r.n, t: r.t, tags };
    });
    const spikes = findSpikes(tl, cfg);
    spikes.forEach((s, k) => placements[s.last].tags.push({ kind: 'spike', spike: k, lines: s.lines, attack: s.attack, kill: s.kill }));
    const ends = [0, 1].map(p => {
      const last = prev[p];
      return Object.assign({ player: p }, T.endOf(tl, p), { surgeHeld: last && last.surge ? last.surge : 0 });
    });
    return { placements, spikes, ends };
  }

  const api = { labelRound, findSpikes, sendRuns, clearName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackLabels = api;
})(typeof window !== 'undefined' ? window : globalThis);
