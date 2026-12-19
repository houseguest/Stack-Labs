/* Prints one round's eval over time as JSON (evalRound in eval.js).
   Usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round]
     round: 1-based, for .ttrm files (default 1). A .json file is one MatchTimeline (for example a Stack lab game).
   The output has no round result in it: the eval never sees one. */
'use strict';
const E = require('./eval.js');
const CONFIG = require('./config.js');
const { loadTimeline } = require('./print-round.js');

const args = process.argv.slice(2);
if (!args[0]) {
  console.error('usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round]');
  process.exit(1);
}
console.log(JSON.stringify(E.evalRound(loadTimeline(args[0], args[1]), CONFIG), null, 1));
