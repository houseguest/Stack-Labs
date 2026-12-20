/* Prints one round's eval over time as JSON (evalRound in eval.js).
   Usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round] [--fitted | --m3]
     round: 1-based, for .ttrm files (default 1). A .json file is one MatchTimeline (for example a Stack lab game).
     Default weights: M7 (config.js evalM7; tested on SS to X+ only). --fitted: the M6 fit (evalFitted); --m3: M3's.
     The output's config field says which weights were used.
   The output has no round result in it: the eval never sees one. */
'use strict';
const E = require('./eval.js');
const CONFIG = require('./config.js');
const { loadTimeline } = require('./print-round.js');

const FLAGS = { '--fitted': 'fitted', '--m3': 'm3' };
const flags = process.argv.slice(2).filter(a => a in FLAGS);
const args = process.argv.slice(2).filter(a => !(a in FLAGS));
if (!args[0] || flags.length > 1) {
  console.error('usage: node evaluator/eval-round.js <file.ttrm | timeline.json> [round] [--fitted | --m3]');
  process.exit(1);
}
console.log(JSON.stringify(E.evalRound(loadTimeline(args[0], args[1]), E.withWeights(CONFIG, flags.length ? FLAGS[flags[0]] : 'm7')), null, 1));
