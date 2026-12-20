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

    // The M7 fit: candidate 3, evalFitted's features refitted on the M7 learning side only
    // (3,857 rounds), plus speed (pieces in the last 10 s, pieces per second so far = pieces / max(s, 10)) and a
    // confidence factor (x exp(-a) at the start rising to x1 at fullAtSeconds; up to x exp(b) as the player in more
    // danger nears topping out). It passed every success rule in cross-validation and its one-time eval test
    // (SS to X+ only). The default eval since then (eval.js DEFAULT); the move
    // grader still uses evalFitted. Frozen: the eval test is used up, so these weights are never refitted.
    evalM7: {
      linesFor3to1: 10,
      space: { rows: 20, dangerRows: 6, dangerExtra: 0.5224, perRow: 0.05666 },
      dirtyRow: 0.07058,
      bumpiness: 0.0181,
      surge: 0.514,
      b2b: 1.625,
      combo: { perLevel: 0.4632, max: 2.779 },
      wellRows: { perRow: 0.566, maxRows: 8 },
      ready: 2.432,
      pace: { windowFrames: 600, perLine: 0.07026 },
      netGarbage: 0.07818,
      speed: { recentPieces: 0.09127, pps: 1.063 },
      confidence: { a: 0.25, b: 0.5, fullAtSeconds: 20, dangerRows: 6 }
    },
    // The M7 eval test's net-garbage baseline: net garbage with its scale refitted on the same learning rounds.
    evalM7Net: {
      linesFor3to1: 10,
      space: { rows: 20, dangerRows: 6, dangerExtra: 0, perRow: 0 },
      dirtyRow: 0,
      bumpiness: 0,
      surge: 0,
      b2b: 0,
      combo: { perLevel: 0, max: 0 },
      wellRows: { perRow: 0, maxRows: 8 },
      ready: 0,
      pace: { windowFrames: 600, perLine: 0 },
      netGarbage: 0.4781
    },

    // Move grading (grade.js). Losses are in win chance (0..1) for the player who moved,
    // after the look-ahead, using evalFitted. The default is Two judges at 1 placement, chosen by the one-time test.
    // The grader before that fix is gradingOld (below the table).
    grading: {
      earlySeconds: 20,       // placements before this aren't searched or graded (the eval isn't shown reliable there)
      lostBelow: 0.10,        // best move found under this win chance: a lost position, not graded
      depth: 1,               // placements per look-ahead line (Two judges: 1; the old grader: 5, this piece plus 4 more)
      screen: 12,             // moves given the full search in the first pass, by their 2-piece score (plus the played move)
      width: 16,              // first pass: boards kept per step
      recheckWidth: 32,       // second pass, for every placement the first pass grades Inaccuracy or worse; final
      // chess.com's cutoffs: Best = the played move is the best found; then loss at most excellent, good, ...; Blunder above mistake.
      cutoffs: { excellent: 0.02, good: 0.05, inaccuracy: 0.10, mistake: 0.20 },
      missedAttack: { lines: 2 },              // an alternative with this much more attack (before cancelling)
      misdrop: { nearLoss: 0.05, gap: 0.10 },  // the near move's own loss at most nearLoss, and at least gap better
      kill: { preSafeRows: 2 },                // run the kill test only if the opponent would have at most this many safe rows
      great: { within: 0.02, gap: 0.10 },
      // Fixes compared by compare-graders.js. twoJudges is on (the default grader).
      plausible: 0,           // L: > 0 keeps only the strong-player model's plausible moves (probabilities adding up to this); needs `policy`
      opponentActs: false,    // S1: the opponent's attack cancels what a line sends, at their recent rate; entered garbage can't be cancelled
      noNonTSpin: false,      // S2: no non-T spins after a line's first placement, unless the player made one earlier in the match
      twoJudges: true         // a move is suggested only if the model rates it at least as likely as the played move and its value is higher;
                              // among those within cutoffs.excellent of the best value, the one the model rates highest
    },

    // The match review page (review.html). Not used by the eval or the grader.
    review: {
      // A big eval swing: player 0's win chance moves at least minChange within windowFrames. Overlapping swings are
      // merged (the biggest change in each group is shown). Swings starting in the first grading.earlySeconds aren't
      // marked, because the eval isn't shown to be reliable there.
      swing: { minChange: 0.15, windowFrames: 120 },
      // "Why the odds moved": parts that moved at least this many lines are listed; the rest are summed as small changes.
      whyMinLines: 0.3,
      // The default "Why" range: the current player's last this-many pieces.
      whyPieces: 7
    },

    // The strong-player move model (policy.js), fitted by fit-policy.js on the fitting side of the strong split only.
    // eval and evalFitted aren't touched by it.
    policy: {
      // Features in policy.js order (FEATURES); full = every feature, oneply = without v2 (used inside the look-ahead).
      // Fitted on the strong split's fitting side (13 matches, 12,299 placements: a seeded half after 20 s);
      // penalty by leave-one-group-out cross-validation. Report: replays/m4-policy/report.md. Frozen before the test.
      full: {
        mean: [7.58311, 1.67448, 2.23361, 1.75768, 1.51763, 0.0931747, 0.054572, 0.145178, 11.2025, 10.0718, 0.0382882, 0.00716274, 0.00171857, 0.00198096, 0.00396192, 0.00424169, 0.00173769, 0.00000173769, 0.0236708, 0.0119223, 0.0192344, 0.118847, 0.0212276, 0.505072, -0.0883241, 0.0959907],
        sd: [5.17133, 1.77266, 2.45435, 2.81534, 1.7962, 0.290677, 0.227143, 0.352281, 4.29157, 4.27275, 0.191891, 0.0843293, 0.04142, 0.0444639, 0.062819, 0.06499, 0.0416493, 0.00131821, 0.152021, 0.108536, 0.204285, 0.982149, 0.295464, 0.499974, 1.05663, 1.09797],
        w: [0.00195167, 0.630283, -4.10531, -1.18573, -1.42774, -0.124801, 0.387057, -0.226019, -0.000595516, -0.581563, -0.161904, -0.082603, -0.104703, -0.120942, 0.0458413, 0.00749393, 0.00856709, 0.00735751, -0.219203, -0.0152394, 0.110535, -0.186828, 0.0255092, -0.177263, 0.783489, 4.80355]
      },
      oneply: {
        mean: [7.58311, 1.67448, 2.23361, 1.75768, 1.51763, 0.0931747, 0.054572, 0.145178, 11.2025, 10.0718, 0.0382882, 0.00716274, 0.00171857, 0.00198096, 0.00396192, 0.00424169, 0.00173769, 0.00000173769, 0.0236708, 0.0119223, 0.0192344, 0.118847, 0.0212276, 0.505072, -0.0883241],
        sd: [5.17133, 1.77266, 2.45435, 2.81534, 1.7962, 0.290677, 0.227143, 0.352281, 4.29157, 4.27275, 0.191891, 0.0843293, 0.04142, 0.0444639, 0.062819, 0.06499, 0.0416493, 0.00131821, 0.152021, 0.108536, 0.204285, 0.982149, 0.295464, 0.499974, 1.05663],
        w: [0.0420861, 0.850666, -4.47425, -1.18718, -1.41686, -0.178064, 0.459108, -0.320579, -0.0493716, -0.568058, -0.173238, -0.0908752, -0.112894, -0.121299, 0.066572, 0.000613937, 0.0105619, 0.00824015, -0.196331, -0.00674112, 0.129073, -0.295934, 0.0194922, -0.200773, 4.51646]
      },
      lambda: { full: 0.0001, oneply: 0.0001 }
    }
  };

  // The grader before the move-choice fix (M4 as first built): 5-placement look-ahead, no model. Kept as an option
  // (grade-round.js --old; compare-graders.js builds its methods on it, as in the one-time test).
  CONFIG.gradingOld = Object.assign({}, CONFIG.grading, { depth: 5, twoJudges: false });

  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;
  else root.StackEvalConfig = CONFIG;
})(typeof window !== 'undefined' ? window : globalThis);
