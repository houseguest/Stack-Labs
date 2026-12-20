/* Worker thread for fit-m7.js: cross-validates a list of settings for one feature spec and returns each setting's
   per-round scores (scored rounds only). Builds the same context from the learning cache, so the results are the
   same as in one process. Learning side only. */
'use strict';
const { parentPort, workerData } = require('worker_threads');
const M7 = require('./m7.js');
const S7 = require('./split-m7.js');

const { matches } = M7.learningRows(S7.readSplitM7());
const ctx = M7.buildContext(matches, M7.makeFolds(matches, M7.m6LearningFiles()));
const mat = M7.matrixFor(ctx, workerData.spec);
const out = workerData.settings.map(setting => {
  const cv = M7.crossValidateM7(ctx, mat, setting);
  return { setting, scores: M7.scoresOf(ctx, cv.p, cv.pLate), zeroCounts: cv.zeroCounts };
});
parentPort.postMessage(out);
