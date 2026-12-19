/* Stack Lab evaluator: every threshold the labels and stats use, in one table.
   Times are in frames (60 per second), the same clock as PlacementRecord.frame. */
(function (root) {
  'use strict';

  const CONFIG = {
    // A spike is a run of placements that send garbage (sent > 0), each less than gapFrames after the previous send.
    // It's labelled when its total sent reaches minLines. gapFrames = 60 is TETR.IO's spike timer (as in Triangle.js),
    // which reproduces the replays' stored garbage.maxspike.
    spike: { minLines: 10, gapFrames: 60 },
    // A kill-spike is a spike after which the opponent topped out or was pushed out by garbage within windowFrames
    // of the spike's last send, having taken garbage (garbageIn > 0) between its first send and their death.
    killSpike: { windowFrames: 180 },
    // Combos are labelled from this combo value up (record combo: 0 = first clear, 1 = second clear in a row).
    combo: { minShown: 1 },

    // The eval (eval.js). Every value is in lines of garbage
    // Set by reasoning before any replay results; fitting them is M6.
    eval: {
      // P(win) = 1 / (1 + 3^(-lines / linesFor3to1)): every 10 lines ahead triples the odds.
      linesFor3to1: 10,
      // Safe rows S = rows - stack height - incoming lines, valued S - extra * max(0, dangerRows - S):
      // the last 8 rows count double because 8 is the garbage cap, so one attack can kill inside them.
      space: { rows: 20, dangerRows: 8, dangerExtra: 1 },
      // Per row with a covered empty cell: about one extra piece to uncover, and a piece is about 0.4 lines of attack.
      dirtyRow: 0.5,
      // Per row of height step between neighbouring columns (not counting both sides of the lowest column).
      bumpiness: 0.1,
      // Per line of surge held: earned but not sent yet.
      surge: 0.75,
      // B2B active: the next quad or T-spin sends 1 more.
      b2b: 1,
      // Per combo level (record combo), at most max: the next clear sends extra while it runs.
      combo: { perLevel: 0.5, max: 3 },
      // Per row of the longest run of rows full except one cell, all in one column open to the sky (garbage rows too),
      // at most maxRows rows: 4 such rows are a quad once an I comes, about 1 line per row, halved as it isn't sent yet.
      wellRows: { perRow: 0.5, maxRows: 8 },
      // A TSD slot with the T in play or hold, or a quad well with the I in play or hold: half a 4-line attack.
      ready: 2,
      // Attack + garbage rows cleared in the last windowFrames (10 s), per line: "keep this pace for 3 more seconds".
      pace: { windowFrames: 600, perLine: 0.3 },
      // Per line of attack made so far (so the term is perLine * the attack difference); most of it already shows on the boards.
      netGarbage: 0.25
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;
  else root.StackEvalConfig = CONFIG;
})(typeof window !== 'undefined' ? window : globalThis);
