/* Worker-thread pool for the grader (grade.js). Node only; worker_threads is built into Node (no dependency).
   A task is a block of placements of one round: { file, round (0-based), indices, opts }. Each worker keeps the
   last replay and round it rebuilt, and grades each index with gradeAt. Results don't depend on which worker
   ran what, or in which order: every placement is graded on its own.

   runPool(tasks, { workers, onResult }) -> Promise of every task's { task, results, ms }.
     workers = 0 grades in this process (same results, used by the tests to compare).
   blocks(file, round, indices, size) -> tasks of at most `size` placements. */
'use strict';
const os = require('os');
const fs = require('fs');
const { Worker, isMainThread, parentPort } = require('worker_threads');

function makeGrader() {
  const G = require('./grade.js');
  let file = null, json = null, roundKey = null, prep = null;
  return task => {
    if (task.file !== file) { file = task.file; json = JSON.parse(fs.readFileSync(task.file, 'utf8')); roundKey = null; }
    if (roundKey !== task.round) { roundKey = task.round; prep = G.prepareRound(json, task.round); }
    const t0 = Date.now();
    const results = task.indices.map(i => G.gradeAt(prep, i, task.opts || {}));
    return { results, ms: Date.now() - t0 };
  };
}

if (!isMainThread) {
  const grade = makeGrader();
  parentPort.on('message', task => {
    try { parentPort.postMessage(Object.assign({ id: task.id }, grade(task))); } catch (e) { parentPort.postMessage({ id: task.id, error: e.stack || String(e) }); }
  });
}

const defaultWorkers = () => Math.max(1, Math.min(16, (os.availableParallelism ? os.availableParallelism() : os.cpus().length) - 2));

function blocks(file, round, indices, size) {
  const out = [];
  for (let k = 0; k < indices.length; k += size) out.push({ file, round, indices: indices.slice(k, k + size) });
  return out;
}

function runPool(tasks, { workers = defaultWorkers(), onResult = () => {} } = {}) {
  tasks.forEach((t, id) => { t.id = id; });
  if (workers === 0) {
    const grade = makeGrader();
    const out = tasks.map(task => { const r = Object.assign({ task }, grade(task)); onResult(r); return r; });
    return Promise.resolve(out);
  }
  return new Promise((resolve, reject) => {
    const out = new Array(tasks.length);
    let next = 0, done = 0, failed = false;
    const pool = [];
    const finish = err => {
      for (const w of pool) w.terminate();
      if (err) reject(err); else resolve(out);
    };
    const feed = w => {
      if (next < tasks.length) w.postMessage(tasks[next++]);
    };
    const n = Math.min(workers, tasks.length);
    if (!n) return resolve(out);
    for (let k = 0; k < n; k++) {
      const w = new Worker(__filename);
      w.on('message', msg => {
        if (failed) return;
        if (msg.error) { failed = true; return finish(new Error(`task ${msg.id}: ${msg.error}`)); }
        const r = { task: tasks[msg.id], results: msg.results, ms: msg.ms };
        out[msg.id] = r;
        done++;
        try { onResult(r); } catch (e) { failed = true; return finish(e); }
        if (done === tasks.length) return finish();
        feed(w);
      });
      w.on('error', e => { if (!failed) { failed = true; finish(e); } });
      pool.push(w);
      feed(w);
    }
  });
}

module.exports = { runPool, blocks, defaultWorkers };
