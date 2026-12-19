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
    combo: { minShown: 1 }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;
  else root.StackEvalConfig = CONFIG;
})(typeof window !== 'undefined' ? window : globalThis);
