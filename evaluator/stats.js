/* Stack Lab evaluator: per-player stats for one round of a MatchTimeline.
   Reads only the timeline; attack, b2b, combo and surge come from the records as they are. No DOM.

   Time: seconds = the player's end frame / 60, in whole frames (endOf in timeline.js). For a TETR.IO replay
   that's the frame their game ended, which matches TETR.IO's own APM/PPS/VS. Without an end (version 1),
   it's their last placement's frame, and fromLastPiece is true.

   Formulas (Tetra Stats):
     APM = attack / seconds * 60, PPS = pieces / seconds, VS = (attack + garbage rows cleared) / seconds * 100
     APP = APM / (PPS * 60), DS/S = VS / 100 - APM / 60, DS/P = DS/S / PPS, GbE = APP * DS/S / PPS * 2
     cheese = DS/P * 150 + (VS / APM - 2) * 50 + (0.6 - APP) * 125
   With 0 seconds the rates (APM, PPS, VS, DS/S) are 0, as TETR.IO stores them. A ratio whose denominator is 0
   (APP, DS/P, GbE with no pieces; cheese also with no attack) is null. Never NaN or Infinity.

   bySpin counts placements by spin and lines: bySpin.none[2] = doubles, bySpin.full[2] = full-spin doubles,
   bySpin.mini[0] = mini spins that cleared nothing, any piece. allSpins = spins by pieces other than T (with or
   without lines). topB2b, topCombo, endB2b and endCombo use the record convention (-1 = none). */
(function (root) {
  'use strict';
  const T = root.StackTimeline || require('./timeline.js');
  const CONFIG = root.StackEvalConfig || require('./config.js');
  const L = root.StackLabels || require('./labels.js');

  const H = 40; // board height; records hold the bottom rows of it

  // Garbage rows this placement cleared: rows that are full once the piece is in and hold a 'G' cell.
  function garbageRowsCleared(r) {
    if (!r.lines) return 0;
    const rows = r.boardBefore.map(row => row.split(''));
    const top = H - rows.length;
    for (const [x, y] of r.cells) if (y >= top) rows[y - top][x] = r.piece;
    return rows.filter(row => !row.includes('.') && row.includes('G')).length;
  }

  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

  // The rate formulas at the top of this file, from totals.
  function rates(attack, pieces, garbageCleared, seconds) {
    const rate = x => (seconds > 0 ? x / seconds : 0);
    const apm = rate(attack) * 60;
    const pps = rate(pieces);
    const vs = rate(attack + garbageCleared) * 100;
    const dss = vs / 100 - apm / 60;
    const app = pps > 0 ? apm / (pps * 60) : null;
    const dsp = pps > 0 ? dss / pps : null;
    const gbe = pps > 0 ? app * dss / pps * 2 : null;
    const cheese = pps > 0 && apm > 0 ? dsp * 150 + (vs / apm - 2) * 50 + (0.6 - app) * 125 : null;
    return { apm, pps, vs, app, dss, dsp, gbe, cheese };
  }

  function playerStats(tl, player, spikes, cfg) {
    const recs = tl.placements.filter(r => r.player === player);
    const end = T.endOf(tl, player);
    const seconds = end.frame / 60;
    const pieces = recs.length;
    const attack = sum(recs, r => r.attack);
    const garbageCleared = sum(recs, garbageRowsCleared);

    const { apm, pps, vs, app, dss, dsp, gbe, cheese } = rates(attack, pieces, garbageCleared, seconds);

    const bySpin = { none: [0, 0, 0, 0, 0], full: [0, 0, 0, 0, 0], mini: [0, 0, 0, 0, 0] };
    for (const r of recs) bySpin[r.spin || 'none'][r.lines]++;
    const last = recs[recs.length - 1];
    const hasSurge = recs.some(r => r.surge !== null && r.surgeReleased != null);
    const releases = recs.filter(r => r.surgeReleased > 0);
    const runs = L.sendRuns(tl, player, cfg);
    const mine = spikes.filter(s => s.player === player);

    return {
      player, name: tl.players[player].name, end,
      pieces, seconds, attack, sent: sum(recs, r => r.sent), cancelled: sum(recs, r => r.cancelled),
      garbageIn: sum(recs, r => r.garbageIn), garbageCleared, lines: sum(recs, r => r.lines),
      apm, pps, vs, app, dss, dsp, gbe, cheese,
      bySpin, allSpins: recs.filter(r => r.allSpin).length, allClears: recs.filter(r => r.allClear).length,
      topB2b: Math.max(-1, ...recs.map(r => r.b2b)), topCombo: Math.max(-1, ...recs.map(r => r.combo)),
      endB2b: last ? last.b2b : -1, endCombo: last ? last.combo : -1,
      maxSpike: Math.max(0, ...runs.map(s => s.lines)), spikes: mine.length, killSpikes: mine.filter(s => s.kill).length,
      surgeReleases: hasSurge ? releases.length : null,
      surgeReleased: hasSurge ? sum(releases, r => r.surgeReleased) : null
    };
  }

  // [player 0 stats, player 1 stats]
  function roundStats(tl, cfg = CONFIG) {
    const spikes = L.findSpikes(tl, cfg);
    return [0, 1].map(p => playerStats(tl, p, spikes, cfg));
  }

  // [player 0, player 1] over a whole match (a list of timelines with the same players): totals added over the
  // rounds, rates from the totals and the total time (each round's time is that player's own, as in roundStats).
  function matchStats(timelines, cfg = CONFIG) {
    const per = timelines.map(tl => roundStats(tl, cfg));
    return [0, 1].map(p => {
      const rs = per.map(r => r[p]);
      const tot = k => sum(rs, x => x[k]);
      const t = { pieces: tot('pieces'), seconds: tot('seconds'), attack: tot('attack'), sent: tot('sent'), cancelled: tot('cancelled'),
        garbageIn: tot('garbageIn'), garbageCleared: tot('garbageCleared'), lines: tot('lines') };
      const surge = rs.every(x => x.surgeReleases === null) ? null : rs;
      return Object.assign({ player: p, name: timelines[0].players[p].name, rounds: timelines.length,
        wins: timelines.filter(tl => tl.winner === p).length }, t, rates(t.attack, t.pieces, t.garbageCleared, t.seconds), {
        allSpins: tot('allSpins'), allClears: tot('allClears'),
        topB2b: Math.max(-1, ...rs.map(x => x.topB2b)), topCombo: Math.max(-1, ...rs.map(x => x.topCombo)),
        maxSpike: Math.max(0, ...rs.map(x => x.maxSpike)), spikes: tot('spikes'), killSpikes: tot('killSpikes'),
        surgeReleases: surge && sum(rs, x => x.surgeReleases || 0), surgeReleased: surge && sum(rs, x => x.surgeReleased || 0)
      });
    });
  }

  const api = { roundStats, matchStats, rates, garbageRowsCleared };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackStats = api;
})(typeof window !== 'undefined' ? window : globalThis);
