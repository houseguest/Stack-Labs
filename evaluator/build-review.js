/* Stack Lab evaluator: builds a review file (format: evaluator/review-data.js) from a parsed TETR.IO .ttrm.
   Runs in Node (make-review.js) and in the browser (review.html, which opens .ttrm files itself), so both give the
   same file from the same code.

   Before anything runs, the file goes through ttrm.js checkReplay (format, game mode, rules, size limits). Then every
   round is rebuilt with the replay engine and gets the same checks: checkRound, compareStats, every falling-piece path
   ends in its placement's cells, and unpacking gives back the same timeline. make-review.js writes nothing if any
   round fails; the page shows the rounds that passed and a warning on each round that didn't.

   reviewSteps(json, opts) is a generator: it yields progress between slices of frames and returns the result.
   makeReview(json, opts) runs it to the end (Node). runReview(json, opts) runs it a few milliseconds at a time and
   returns a Promise (browser), so the page keeps drawing while it works. */
(function (root) {
  'use strict';
  const TT = root.StackTtrm || require('./adapters/ttrm.js');
  const R = root.StackReviewData || require('./review-data.js');
  const S = root.StackStats || require('./stats.js');
  const E = root.StackEngine || require('../js/engine.js');

  const DEMO_TITLE = 'Demo match';
  const ANON_NAMES = ['Player A', 'Player B'];

  // Same values, ignoring key order.
  function sameValue(a, b) {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
  }

  // The piece and cells where a path ends, to check it against the placement.
  function pathEnd(path) {
    let piece = null;
    for (const e of path) if (e.length > 4) piece = e[4];
    const [, x, y, r] = path[path.length - 1];
    return { piece, cells: E.ROT[piece][r].map(([cx, cy]) => [cx + x, cy + y]) };
  }
  const cellKey = cells => cells.map(c => c.join(',')).sort().join(' ');

  // One round: rebuild in slices of sliceFrames (yielding after each), run every check, pack.
  // Returns { packed, problems }; packed is null when any check failed.
  function* buildRound(json, r, names, sliceFrames, progress) {
    const problems = [];
    let packed = null;
    try {
      const job = TT.startRound(json, r, { paths: true });
      while (!job.done) {
        job.step(sliceFrames);
        yield progress(job.frame);
      }
      const res = job.finish();
      for (const p of TT.checkRound(res).concat(TT.compareStats(res))) problems.push(p);
      const tl = res.timeline;
      for (const rec of tl.placements) {
        const end = rec.path && rec.path.length ? pathEnd(rec.path) : null;
        if (!end || end.piece !== rec.piece || cellKey(end.cells) !== cellKey(rec.cells)) {
          problems.push(`player ${rec.player} piece ${rec.n}: the falling piece's path doesn't end in its cells`);
        }
      }
      tl.players.forEach((p, i) => { p.name = names[i]; });
      packed = R.packTimeline(tl);
      if (!sameValue(R.unpackTimeline(JSON.parse(JSON.stringify(packed))), tl)) problems.push('unpacking doesn\'t give back the same timeline');
    } catch (e) {
      problems.push(`the replay engine stopped with an error: ${e && e.message ? e.message : String(e)}`);
    }
    return { packed: problems.length ? null : packed, problems };
  }

  // The whole match. Yields { round, rounds, done, total } (frames done and to do, all rounds) between slices.
  // Returns { error, warnings, names, rounds: [{ round, winner, packed, problems }] }; error is checkReplay's
  // { kind, message } or null. opts: anonymize, demo, sliceFrames (default: each round in one go).
  function* reviewSteps(json, opts = {}) {
    const check = TT.checkReplay(json);
    if (check.error) return { error: check.error, warnings: [], names: null, rounds: [] };
    let info;
    try { info = TT.readReplay(json); } catch (e) {
      return { error: { kind: 'broken', message: `The replay couldn't be read, so the file is damaged: ${e.message}` }, warnings: [], names: null, rounds: [] };
    }
    const anonymize = !!(opts.anonymize || opts.demo);
    const names = anonymize ? ANON_NAMES.slice() : info.players.map(p => p.name);
    const sizes = info.rounds.map(rd => Math.max(...rd.players.map(p => p.frames)) + 2);
    const total = sizes.reduce((s, x) => s + x, 0);
    const rounds = [];
    let before = 0;
    for (let r = 0; r < info.rounds.length; r++) {
      const progress = frame => ({ round: r, rounds: info.rounds.length, done: before + frame, total });
      const { packed, problems } = yield* buildRound(json, r, names, opts.sliceFrames || Infinity, progress);
      rounds.push({ round: r + 1, winner: info.rounds[r].winner, packed, problems });
      before += sizes[r];
    }
    return { error: null, warnings: check.warnings, names, rounds };
  }

  // The review file from a finished reviewSteps result, holding the rounds that passed every check.
  function fileOf(result, json, opts = {}) {
    const anonymize = !!(opts.anonymize || opts.demo);
    const date = !anonymize && json.ts ? new Date(json.ts).toISOString().slice(0, 10) : null;
    return {
      format: R.FORMAT, version: R.VERSION,
      title: opts.demo ? DEMO_TITLE : `${result.names[0]} vs ${result.names[1]}`,
      players: result.names.slice(), date, anonymized: anonymize,
      rounds: result.rounds.filter(x => x.packed).map(x => x.packed)
    };
  }

  const finish = it => { let x; do x = it.next(); while (!x.done); return x.value; };

  // Node: returns { file, problems, matchCheck }; file is null (and problems lists every failed check) if anything failed.
  function makeReview(json, opts = {}) {
    const result = finish(reviewSteps(json, opts));
    if (result.error) return { file: null, problems: [result.error.message] };
    const problems = [];
    for (const x of result.rounds) for (const p of x.problems) problems.push(`round ${x.round}: ${p}`);
    if (problems.length) return { file: null, problems };
    const file = fileOf(result, json, opts);
    const ours = S.matchStats(file.rounds.map(R.unpackTimeline));
    const tetrio = TT.readReplay(json).players.map(p => {
      const l = json.replay.leaderboard.find(x => x.id === p.id);
      return l && l.stats ? { apm: l.stats.apm, pps: l.stats.pps, vs: l.stats.vsscore, wins: l.wins } : null;
    });
    return { file, problems, matchCheck: ours.map((m, i) => ({ ours: { apm: m.apm, pps: m.pps, vs: m.vs, wins: m.wins }, tetrio: tetrio[i] })) };
  }

  // Browser: runs reviewSteps about budgetMs at a time, then lets the page draw. Resolves to
  // { error, warnings, file, failed: [{ round, problems }], winners } where file holds the rounds that passed
  // (null if none did) and winners has every round's winner as the replay records it. When every round passes, file is
  // exactly what makeReview gives. opts: onProgress(p), isCancelled() (resolves to { cancelled: true }), budgetMs.
  function runReview(json, opts = {}) {
    const it = reviewSteps(json, { sliceFrames: opts.sliceFrames || 240 });
    const budget = opts.budgetMs || 25;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    return new Promise((resolve, reject) => {
      function work() {
        try {
          if (opts.isCancelled && opts.isCancelled()) { resolve({ cancelled: true }); return; }
          const start = now();
          let x;
          do x = it.next(); while (!x.done && now() - start < budget);
          if (!x.done) {
            if (opts.onProgress) opts.onProgress(x.value);
            setTimeout(work, 0);
            return;
          }
          const result = x.value;
          if (result.error) { resolve({ error: result.error, warnings: [], file: null, failed: [], winners: [] }); return; }
          const file = fileOf(result, json, opts);
          resolve({
            error: null, warnings: result.warnings,
            file: file.rounds.length ? file : null,
            failed: result.rounds.filter(x2 => !x2.packed).map(x2 => ({ round: x2.round, problems: x2.problems })),
            winners: result.rounds.map(x2 => x2.winner)
          });
        } catch (e) { reject(e); }
      }
      setTimeout(work, 0);
    });
  }

  const api = { reviewSteps, makeReview, runReview, fileOf, sameValue, pathEnd, DEMO_TITLE, ANON_NAMES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackBuildReview = api;
})(typeof window !== 'undefined' ? window : globalThis);
