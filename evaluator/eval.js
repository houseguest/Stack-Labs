/* Stack Lab evaluator: each player's win probability after every placement (M3, a hand-set heuristic).
   How it was built and tested is in docs/eval.md; the weights are in config.js (eval).
   Reads only the MatchTimeline (timeline.js); no engine code, no DOM.

   Everything is valued in lines of garbage. A term's contribution is player 0's value minus player 1's, the
   total ("lines", player 0's advantage) is the sum of the terms, and P(player 0) = 1 / (1 + 3^(-lines / 10)).
   The probability is computed from |lines|, so swapping the players gives exactly 1 - P.

   position = {
     frame,                          // the moment (60 per second)
     players: [{                     // the eval treats index 0 and 1 the same
       board,                        // rows, top first (a record's boardAfter)
       queue,                        // incoming garbage, oldest first: [{ lines, readyFrame, estimated }]
       hold, next,                   // as in records: next[0] is the piece now in play
       b2b, combo, surge,            // as in records; surge null = no surge data (Stack lab)
       attack,                       // total attack made this round so far
       recentOutput, recentPieces,   // attack + garbage rows cleared, and pieces, in the last pace.windowFrames
       pieces                        // pieces placed so far this round (M7 speed; optional, positions without it score 0)
     }, { ... }]
   }

   No peeking: positionAfter(tl, i) reads only placements 0..i, the start boards, and the GarbageEvents those
   placements sent. Never winner, players[].end, later placements or whole-round numbers.
   Incoming garbage: the player's latest pendingBefore (with its timing), minus what that placement cancelled
   and took in (oldest first), plus every line the opponent sent since. Those newer lines only have
   GarbageEvent.readyFrame for timing, an estimate, so they're marked estimated: true.

   evaluate(position) -> { p: [p0, p1], lines, terms: { health, threat, tempo, pressure }, players: [features, features] }
     each term is { total, ...parts }, player 0's side in lines; the parts add up to total, the totals to lines.
   evalRound(tl, cfg = DEFAULT) -> { version, source, round, players, config, points }: the start position, then one point per
     placement. With a confidence factor (M7) each point also has
     `confidence`, the factor already applied to every part. Its default weights are M7's (config.js evalM7, passed its
     one-time eval test; tested on SS to X+ only). withWeights(CONFIG, 'fitted')
     gives the M6 fit (evalFitted, still used by the move grader), withWeights(CONFIG, 'm3') or CONFIG gives M3's. */
(function (root) {
  'use strict';
  const T = root.StackTimeline || require('./timeline.js');
  const S = root.StackStats || require('./stats.js');
  const CONFIG = root.StackEvalConfig || require('./config.js');

  const WIDTH = 10;
  const TERMS = {
    health: ['space', 'dirtyRows', 'bumpiness'],
    threat: ['surge', 'b2b', 'combo', 'wellRows', 'ready'],
    tempo: ['pace'],
    pressure: ['netGarbage']
  };
  const total = queue => queue.reduce((s, g) => s + g.lines, 0);

  // ---- Board features. rows = top first; '.' is empty. ----

  // Each column's height from the bottom row (0 = empty column).
  function columnHeights(rows) {
    const n = rows.length;
    const h = Array(WIDTH).fill(0);
    for (let x = 0; x < WIDTH; x++) {
      const y = rows.findIndex(r => r[x] !== '.');
      h[x] = y < 0 ? 0 : n - y;
    }
    return h;
  }

  // Rows with an empty cell that has a block somewhere above it.
  function dirtyRows(rows) {
    const covered = Array(WIDTH).fill(false);
    let dirty = 0;
    for (const r of rows) {
      let isDirty = false;
      for (let x = 0; x < WIDTH; x++) if (r[x] === '.' && covered[x]) isDirty = true;
      if (isDirty) dirty++;
      for (let x = 0; x < WIDTH; x++) if (r[x] !== '.') covered[x] = true;
    }
    return dirty;
  }

  // Height steps between neighbouring columns, not counting both sides of the lowest column (a well is a feature).
  function bumpiness(rows) {
    const h = columnHeights(rows);
    let low = 0;
    for (let x = 1; x < WIDTH; x++) if (h[x] < h[low]) low = x;
    let sum = 0;
    for (let x = 0; x + 1 < WIDTH; x++) if (x !== low && x + 1 !== low) sum += Math.abs(h[x] - h[x + 1]);
    return sum;
  }

  // For each row, the column of its only empty cell, or -1 if it has none or more than one.
  function singleGaps(rows) {
    return rows.map(r => {
      let gap = -1;
      for (let x = 0; x < WIDTH; x++) {
        if (r[x] !== '.') continue;
        if (gap >= 0) return -1;
        gap = x;
      }
      return gap;
    });
  }

  // The longest run of consecutive rows that are full except for one cell, all in the same column, with that column
  // open to the sky (nothing above the run in it). Garbage rows count too.
  function wellRows(rows) {
    const h = columnHeights(rows), gap = singleGaps(rows), n = rows.length;
    let best = 0;
    for (let c = 0; c < WIDTH; c++) {
      let run = 0;
      for (let y = 0; y < n - h[c]; y++) { // column c is empty in every row above its top block
        run = gap[y] === c ? run + 1 : 0;
        if (run > best) best = run;
      }
    }
    return best;
  }

  // A column whose 4 rows directly above its top block are full in every other column.
  function quadWell(rows) {
    const h = columnHeights(rows), gap = singleGaps(rows), n = rows.length;
    for (let c = 0; c < WIDTH; c++) {
      let ok = true;
      for (let k = 1; k <= 4 && ok; k++) {
        const y = n - h[c] - k;
        ok = y >= 0 && gap[y] === c;
      }
      if (ok) return true;
    }
    return false;
  }

  // A spot where a T pointing down fills two rows that are otherwise full, resting on a block or the floor, with
  // a block over one of its top corners (3 corners, with the full rows below) and the cell above its middle open.
  function tsdSlot(rows) {
    const n = rows.length;
    const filled = (x, y) => x < 0 || x >= WIDTH || y >= n || (y >= 0 && rows[y][x] !== '.');
    const fullExcept = (y, skip) => {
      for (let x = 0; x < WIDTH; x++) if (!skip.includes(x) && rows[y][x] === '.') return false;
      return true;
    };
    for (let y = 0; y + 2 < n; y++) {
      for (let x = 0; x + 2 < WIDTH; x++) {
        if (filled(x, y + 1) || filled(x + 1, y + 1) || filled(x + 2, y + 1) || filled(x + 1, y + 2)) continue;
        if (!filled(x + 1, y + 3)) continue;
        if (!fullExcept(y + 1, [x, x + 1, x + 2]) || !fullExcept(y + 2, [x + 1])) continue;
        if (!filled(x, y) && !filled(x + 2, y)) continue;
        if (filled(x + 1, y)) continue;
        return true;
      }
    }
    return false;
  }

  // 'quad', 'tsd' or null: an attack the player can make with the piece in play or in hold.
  function readyAttack(ps) {
    const avail = [ps.next[0], ps.hold];
    if (avail.includes('I') && quadWell(ps.board)) return 'quad';
    if (avail.includes('T') && tsdSlot(ps.board)) return 'tsd';
    return null;
  }

  // One player's measurements (raw) and their values in lines.
  function features(ps, frame, w) {
    const height = T.stackHeight(ps.board);
    const incoming = total(ps.queue);
    const safeRows = w.space.rows - height - incoming;
    const dirty = dirtyRows(ps.board), bump = bumpiness(ps.board), well = wellRows(ps.board);
    const ready = readyAttack(ps);
    const raw = {
      height, incoming,
      incomingReady: total(ps.queue.filter(g => g.readyFrame <= frame)),
      incomingEstimated: total(ps.queue.filter(g => g.estimated)),
      safeRows, dirtyRows: dirty, bumpiness: bump, wellRows: well,
      surge: ps.surge, b2b: ps.b2b, combo: ps.combo, ready,
      recentOutput: ps.recentOutput, recentPieces: ps.recentPieces, attack: ps.attack
    };
    // M7 speed: pieces so far, and pieces per second so far = pieces / max(seconds elapsed, 10).
    if (ps.pieces !== undefined) { raw.pieces = ps.pieces; raw.pps = ps.pieces / Math.max(frame / 60, 10); }
    return { raw, values: valuesFromRaw(raw, frame, w) };
  }

  // A player's values in lines from their raw measurements (features().raw), so a model can be scored from stored
  // measurements (M7) with exactly the arithmetic evaluate() uses.
  function valuesFromRaw(raw, frame, w) {
    const safeRows = raw.safeRows;
    // space.perRow (M6) weights the straight-line part of space; M3's config has no perRow, so it's 1 there.
    const perRow = 'perRow' in w.space ? w.space.perRow : 1;
    const values = {
      space: perRow * safeRows - w.space.dangerExtra * Math.max(0, w.space.dangerRows - safeRows),
      dirtyRows: -w.dirtyRow * raw.dirtyRows,
      bumpiness: -w.bumpiness * raw.bumpiness,
      surge: w.surge * (raw.surge || 0),
      b2b: raw.b2b >= 0 ? w.b2b : 0,
      combo: Math.min(w.combo.max, w.combo.perLevel * Math.max(0, raw.combo)),
      wellRows: w.wellRows.perRow * Math.min(w.wellRows.maxRows, raw.wellRows),
      ready: raw.ready ? w.ready : 0,
      pace: w.pace.perLine * raw.recentOutput,
      netGarbage: w.netGarbage * raw.attack
    };
    // Optional M7 speed (part of tempo): recent pieces (last pace.windowFrames) and pieces per second so far.
    if (w.speed) values.speed = w.speed.recentPieces * raw.recentPieces + w.speed.pps * (raw.pps || 0);
    // Optional early factor (M6): every value times a factor rising in a straight line from startFactor at frame 0
    // to 1 at fullAtFrames. The same factor applies to both players, so swapping still negates every term exactly.
    if (w.early) {
      const g = earlyFactor(frame, w.early);
      for (const k of Object.keys(values)) values[k] *= g;
    }
    return values;
  }

  // Optional M7 confidence factor, the same for both players (so swapping still negates every term exactly):
  // g = exp(a * (min(t, T) / T - 1) + b * d), t = seconds since the round started, d = how far the player in more
  // danger is into the last dangerRows rows (0..1, from safe rows). Absent: 1.
  function confidenceFactor(raws, frame, w) {
    const c = w.confidence;
    if (!c) return 1;
    const t = frame / 60;
    const d = Math.max(...raws.map(r => Math.min(1, Math.max(0, (c.dangerRows - r.safeRows) / c.dangerRows))));
    return Math.exp(c.a * (Math.min(t, c.fullAtSeconds) / c.fullAtSeconds - 1) + c.b * d);
  }

  // Terms from both players' values: each part = (player 0 - player 1) * g, totals add up, lines = their sum.
  function combine(values, g, w) {
    const terms = {};
    let lines = 0;
    for (const [term, parts] of Object.entries(TERMS)) {
      const t = { total: 0 };
      const list = term === 'tempo' && w.speed ? parts.concat('speed') : parts;
      for (const k of list) {
        t[k] = values[0][k] - values[1][k];
        if (g !== 1) t[k] *= g;
        t.total += t[k];
      }
      terms[term] = t;
      lines += t.total;
    }
    return { terms, lines };
  }

  function earlyFactor(frame, early) {
    const e = early.startFactor;
    return e + (1 - e) * Math.min(1, frame / early.fullAtFrames);
  }

  // [P(player 0), P(player 1)] from player 0's advantage in lines. Computed from |lines| so that negating
  // lines swaps the two numbers exactly.
  function winChance(lines, linesFor3to1 = CONFIG.eval.linesFor3to1) {
    const s = 1 / (1 + Math.pow(3, -Math.abs(lines) / linesFor3to1));
    return lines >= 0 ? [s, 1 - s] : [1 - s, s];
  }

  function evaluate(position, cfg = CONFIG) {
    const w = cfg.eval;
    const f = position.players.map(ps => features(ps, position.frame, w));
    const g = confidenceFactor(f.map(x => x.raw), position.frame, w);
    const { terms, lines } = combine(f.map(x => x.values), g, w);
    const out = { p: winChance(lines, w.linesFor3to1), lines, terms, players: f.map(x => x.raw) };
    if (w.confidence) out.confidence = g;
    return out;
  }

  // ---- Positions from a timeline, using only what had happened by then. ----

  // The queue left after record r: its pendingBefore minus what it cancelled and took in, oldest first.
  function queueAfter(r) {
    let take = r.cancelled + r.garbageIn;
    const out = [];
    for (const g of r.pendingBefore) {
      const used = Math.min(take, g.lines);
      take -= used;
      if (g.lines > used) out.push({ lines: g.lines - used, readyFrame: g.readyFrame, estimated: false });
    }
    return out;
  }

  // The position after placements 0..upto (upto = -1: the start), at `frame`.
  function build(tl, upto, frame, cfg) {
    const recs = tl.placements;
    const last = [-1, -1];
    for (let j = 0; j <= upto; j++) last[recs[j].player] = j;

    // Each sender's GarbageEvents in order: one per placement that sent garbage (timeline.js), at its t, with its lines.
    const events = [0, 1].map(p => tl.garbage.filter(g => g.from === p));
    const used = [0, 0];
    const sentSince = [[], []];
    const attack = [0, 0], recentOutput = [0, 0], recentPieces = [0, 0], pieces = [0, 0];
    for (let j = 0; j <= upto; j++) {
      const r = recs[j], p = r.player;
      attack[p] += r.attack;
      pieces[p]++;
      if (r.frame > frame - cfg.eval.pace.windowFrames) {
        recentOutput[p] += r.attack + S.garbageRowsCleared(r);
        recentPieces[p]++;
      }
      if (r.sent > 0) {
        // A timeline without the event (hand-made ones pass the validator) still counts the lines, as ready when sent.
        let readyFrame = r.frame;
        const g = events[p][used[p]];
        if (g && g.t === r.t && g.lines === r.sent) { readyFrame = g.readyFrame; used[p]++; }
        // Sent after the receiver's latest placement: not in their pendingBefore yet.
        if (j > last[1 - p]) sentSince[1 - p].push({ lines: r.sent, readyFrame, estimated: true });
      }
    }

    return {
      frame,
      players: [0, 1].map(p => {
        const r = last[p] >= 0 ? recs[last[p]] : null;
        return {
          board: r ? r.boardAfter : tl.players[p].startBoard,
          queue: (r ? queueAfter(r) : []).concat(sentSince[p]),
          hold: r ? r.hold : null, next: r ? r.next.slice() : [],
          b2b: r ? r.b2b : -1, combo: r ? r.combo : -1, surge: r ? r.surge : null,
          attack: attack[p], recentOutput: recentOutput[p], recentPieces: recentPieces[p], pieces: pieces[p]
        };
      })
    };
  }

  // The position right after placement i (i = -1: the start, at frame 0).
  function positionAfter(tl, i, cfg = CONFIG) {
    return build(tl, i, i >= 0 ? tl.placements[i].frame : 0, cfg);
  }

  // The position at `frame`: every placement at or before it.
  function positionAtFrame(tl, frame, cfg = CONFIG) {
    let upto = -1;
    while (upto + 1 < tl.placements.length && tl.placements[upto + 1].frame <= frame) upto++;
    return build(tl, upto, frame, cfg);
  }

  // A config whose eval weights are M7's (which = 'm7', the default for evalRound, the CLIs and the review page), the
  // M6 fit ('fitted', which the move grader uses) or M3's ('m3'). evaluate() itself uses cfg.eval as given, so
  // check-eval.js, which passes CONFIG, keeps reporting M3. A config without that block (a hand-made one) keeps its
  // own eval weights.
  const BLOCKS = { m7: 'evalM7', fitted: 'evalFitted', m3: null };
  function withWeights(cfg, which = 'm7') {
    if (!(which in BLOCKS)) throw new Error("weights must be 'm7', 'fitted' or 'm3'");
    const block = BLOCKS[which] && cfg[BLOCKS[which]];
    return block ? Object.assign({}, cfg, { eval: block }) : cfg;
  }
  const FITTED = withWeights(CONFIG, 'fitted');
  const M7 = withWeights(CONFIG, 'm7');
  const DEFAULT = M7;

  function evalRound(tl, cfg = DEFAULT) {
    const points = [];
    for (let i = -1; i < tl.placements.length; i++) {
      const r = i >= 0 ? tl.placements[i] : null;
      const pos = positionAfter(tl, i, cfg);
      const e = evaluate(pos, cfg);
      const point = {
        i: r ? i : null, player: r ? r.player : null, n: r ? r.n : null, frame: pos.frame, t: r ? r.t : 0,
        p: e.p, lines: e.lines, terms: e.terms, players: e.players
      };
      if (e.confidence !== undefined) point.confidence = e.confidence;
      points.push(point);
    }
    return { version: 1, source: tl.source, round: tl.round, players: tl.players.map(p => p.name), config: cfg.eval, points };
  }

  const api = {
    TERMS, evaluate, features, valuesFromRaw, confidenceFactor, combine, earlyFactor, winChance, positionAfter, positionAtFrame, evalRound, withWeights, FITTED, M7, DEFAULT, queueAfter,
    columnHeights, dirtyRows, bumpiness, wellRows, quadWell, tsdSlot, readyAttack
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackEval = api;
})(typeof window !== 'undefined' ? window : globalThis);
