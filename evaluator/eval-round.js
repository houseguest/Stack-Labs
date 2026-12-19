/* Prints one round's eval over time as JSON (evalRound in eval.js).
   Usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round] [--m3]
     round: 1-based, for .ttrm files (default 1). A .json file is one MatchTimeline (for example a Stack lab game).
     --m3: M3's eval weights instead of the M6 fit (config.js evalFitted, the default). The output's config field
     says which weights were used. Not shown to be reliable in the first 20 s of a round.
   The output has no round result in it: the eval never sees one. */
'use strict';
const E = require('./eval.js');
const CONFIG = require('./config.js');
const { loadTimeline } = require('./print-round.js');

const m3 = process.argv.includes('--m3');
const args = process.argv.slice(2).filter(a => a !== '--m3');
if (!args[0]) {
  console.error('usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round] [--m3]');
  process.exit(1);
}
console.log(JSON.stringify(E.evalRound(loadTimeline(args[0], args[1]), E.withWeights(CONFIG, m3 ? 'm3' : 'fitted')), null, 1));
