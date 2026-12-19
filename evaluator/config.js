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
    },

    // The M6 fit: same format and features as `eval`, weights fitted on the learning
    // side of the split only (164 rounds, 17 groups), candidate D (space split, danger zone = last 6 rows, lambda 0.1).
    // Frozen: don't refit after the final or top test. bumpiness is 0 because the data wanted it to help, the
    // opposite sign from M3, and signs are limited. `eval` (M3) stays the default until the tests are in.
    evalFitted: {
      linesFor3to1: 10,
      space: { rows: 20, dangerRows: 6, dangerExtra: 0.4814, perRow: 0.3551 },
      dirtyRow: 0.2188,
      bumpiness: 0,
      surge: 0.4942,
      b2b: 0.9517,
      combo: { perLevel: 0.1287, max: 0.7722 },
      wellRows: { perRow: 0.5556, maxRows: 8 },
      ready: 3.001,
      pace: { windowFrames: 600, perLine: 0.1667 },
      netGarbage: 0.1044
    },

    // Move grading (grade.js). Losses are in win chance (0..1) for the player who moved,
    // after the look-ahead, using evalFitted. Settled before any grading run.
    grading: {
      earlySeconds: 20,       // placements before this aren't searched or graded (the eval isn't shown reliable there)
      lostBelow: 0.10,        // best move found under this win chance: a lost position, not graded
      depth: 5,               // placements per look-ahead line: this piece plus 4 more, all visible
      screen: 12,             // moves given the full search in the first pass, by their 2-piece score (plus the played move)
      width: 16,              // first pass: boards kept per step
      recheckWidth: 32,       // second pass, for every placement the first pass grades Inaccuracy or worse; final
      // chess.com's cutoffs: Best = the played move is the best found; then loss at most excellent, good, ...; Blunder above mistake.
      cutoffs: { excellent: 0.02, good: 0.05, inaccuracy: 0.10, mistake: 0.20 },
      missedAttack: { lines: 2 },              // an alternative with this much more attack (before cancelling)
      misdrop: { nearLoss: 0.05, gap: 0.10 },  // the near move's own loss at most nearLoss, and at least gap better
      kill: { preSafeRows: 2 },                // run the kill test only if the opponent would have at most this many safe rows
      great: { within: 0.02, gap: 0.10 }
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;
  else root.StackEvalConfig = CONFIG;
})(typeof window !== 'undefined' ? window : globalThis);
