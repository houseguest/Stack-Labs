/* Stack Lab evaluator: the review file the match review page (review.html) loads, made by make-review.js.
   No DOM and no engine code, so the page, the script and the tests share it.

   Review file, version 1:
   {
     format: 'stacklab-review', version: 1,
     title,                      // shown on the page ("Demo match" for the demo)
     players: [name, name],      // same order as every round's players
     date,                       // 'YYYY-MM-DD' or null (anonymized files have none)
     anonymized,                 // true: names replaced, no date
     rounds: [packed MatchTimeline]
   }
   No user IDs and no replay ID: make-review.js never copies them in.

   A packed MatchTimeline is a normal one (timeline.js) with two changes that unpacking undoes exactly:
   - placements have no boardBefore: it is always that player's previous boardAfter (or their startBoard);
   - boards (boardAfter, startBoard) are stored from their highest filled row down. `rows` (on the timeline)
     is the full board height they are padded back to with empty rows on top.
   Placements made by make-review.js also carry `path`: the falling piece from spawn to lock (format at the top of
   evaluator/adapters/ttrm.js). Files without it still load; the page then shows no falling piece.

   Key moments (keyMoments) and big eval swings (findSwings) are worked out here too, from labelRound and evalRound,
   with the thresholds in config.js review. */
(function (root) {
  'use strict';
  const T = root.StackTimeline || require('./timeline.js');

  const FORMAT = 'stacklab-review';
  const VERSION = 1;
  const EMPTY = '..........';

  function trimBoard(rows) {
    let k = 0;
    while (k < rows.length && rows[k] === EMPTY) k++;
    return rows.slice(k);
  }
  function padBoard(rows, height) {
    const out = [];
    for (let k = rows.length; k < height; k++) out.push(EMPTY);
    return out.concat(rows);
  }

  // Every board in a timeline must have the same height to be packed.
  function packTimeline(tl) {
    const rows = tl.players[0].startBoard.length;
    const sameHeight = b => b.length === rows;
    if (!tl.players.every(p => sameHeight(p.startBoard)) || !tl.placements.every(r => sameHeight(r.boardAfter))) {
      throw new Error(`round ${tl.round}: boards of different heights can't be packed`);
    }
    // boardBefore is dropped, so it must really be the previous boardAfter.
    const prev = tl.players.map(p => p.startBoard);
    tl.placements.forEach((r, i) => {
      const want = prev[r.player];
      if (r.boardBefore.length !== want.length || r.boardBefore.some((row, k) => row !== want[k])) {
        throw new Error(`round ${tl.round} placement ${i}: boardBefore is not the previous boardAfter`);
      }
      prev[r.player] = r.boardAfter;
    });
    const out = Object.assign({}, tl, { rows });
    out.players = tl.players.map(p => Object.assign({}, p, { startBoard: trimBoard(p.startBoard) }));
    out.placements = tl.placements.map(r => {
      const o = Object.assign({}, r, { boardAfter: trimBoard(r.boardAfter) });
      delete o.boardBefore;
      return o;
    });
    return out;
  }

  function unpackTimeline(packed) {
    const rows = packed.rows;
    const tl = Object.assign({}, packed);
    delete tl.rows;
    tl.players = packed.players.map(p => Object.assign({}, p, { startBoard: padBoard(p.startBoard, rows) }));
    const prev = tl.players.map(p => p.startBoard);
    tl.placements = packed.placements.map(r => {
      const o = Object.assign({}, r, { boardBefore: prev[r.player], boardAfter: padBoard(r.boardAfter, rows) });
      prev[r.player] = o.boardAfter;
      return o;
    });
    return tl;
  }

  // A falling-piece path as ttrm.js records it (format at the top of evaluator/adapters/ttrm.js), with x and y in a
  // range that keeps the page's ghost drop short. Review files can come from anyone.
  function validPath(path) {
    if (!Array.isArray(path) || !path.length) return false;
    let piece = null;
    return path.every(e => {
      if (!Array.isArray(e) || (e.length !== 4 && e.length !== 7) || !e.slice(0, 4).every(Number.isInteger)) return false;
      if (e[0] < 0 || e[1] < -3 || e[1] > 10 || e[2] < -3 || e[2] > 40 || e[3] < 0 || e[3] > 3) return false;
      if (e.length === 7) {
        if (typeof e[4] !== 'string' || !/^[IJLOSTZ]$/.test(e[4]) || typeof e[5] !== 'string' || !/^[IJLOSTZ]?$/.test(e[5]) ||
          typeof e[6] !== 'string' || !/^[IJLOSTZ]{0,7}$/.test(e[6])) return false;
        piece = e[4];
      }
      return piece !== null;   // the first entry names the piece
    });
  }

  // The file as the page uses it: rounds unpacked and checked. Throws with a readable message.
  function readReviewFile(json) {
    if (json && json.replay && json.replay.rounds) {
      throw new Error('This is a TETR.IO replay (.ttrm). Convert it first: node evaluator/make-review.js <file.ttrm>');
    }
    if (!json || json.format !== FORMAT) throw new Error('Not a Stack lab review file.');
    if (json.version !== VERSION) throw new Error(`Review file version ${String(json.version).slice(0, 12)} isn't supported (this page reads version ${VERSION}).`);
    if (!Array.isArray(json.rounds) || !json.rounds.length) throw new Error('The review file has no rounds.');
    if (!Array.isArray(json.players) || json.players.length !== 2 || !json.players.every(n => typeof n === 'string')) {
      throw new Error('The review file is damaged: it should name two players.');
    }
    const rounds = json.rounds.map(unpackTimeline);
    rounds.forEach(tl => {
      const bad = T.validateTimeline(tl);
      if (bad.length) throw new Error(`Round ${tl.round} isn't valid: ${bad.slice(0, 3).join('; ')}`);
      const k = tl.placements.findIndex(r => 'path' in r && !validPath(r.path));
      if (k >= 0) throw new Error(`Round ${tl.round} isn't valid: placement ${k}'s falling-piece path is damaged.`);
    });
    return { title: json.title, players: json.players.slice(), date: json.date || null, anonymized: !!json.anonymized, rounds };
  }

  // FNV-1a, 32 bits, as 8 hex digits.
  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  // A key for one match built from its placements only (no names, no IDs), so an anonymized copy and the
  // original of the same match share it. Used to store notes.
  function matchKey(rounds) {
    return hash(rounds.map(tl => tl.placements.map(r => `${r.player}${r.piece}${r.rot}${r.x},${r.y}@${r.frame}`).join(';')).join('|'));
  }

  // A short version tag for a set of eval weights: changes whenever any weight changes.
  const evalVersion = weights => hash(JSON.stringify(weights));

  // Big eval swings in evalRound points (config.js review.swing): [{ from, to, fromP, toP, d, startT, t }], where from/to
  // are point indexes (point k = after placement k - 1) and d = change in player 0's win chance.
  function findSwings(points, cfg) {
    const { minChange, windowFrames } = cfg.review.swing;
    const early = cfg.grading.earlySeconds * 60;
    const cands = [];
    for (let k = 1; k < points.length; k++) {
      let best = null;
      for (let m = k - 1; m >= 0 && points[k].frame - points[m].frame <= windowFrames; m--) {
        if (points[m].frame < early) break; // starts in the first 20 s: not marked
        const d = points[k].p[0] - points[m].p[0];
        if (Math.abs(d) >= minChange && (!best || Math.abs(d) > Math.abs(best.d))) best = { m, k, d };
      }
      if (best) cands.push(best);
    }
    const groups = [];
    for (const c of cands) {
      const g = groups[groups.length - 1];
      if (g && c.m <= g.end) {
        g.end = Math.max(g.end, c.k);
        if (Math.abs(c.d) > Math.abs(g.best.d)) g.best = c;
      } else groups.push({ end: c.k, best: c });
    }
    return groups.map(({ best: { m, k, d } }) => ({ from: m, to: k, fromP: points[m].p[0], toP: points[k].p[0], d, startT: points[m].t, t: points[k].t }));
  }

  // The last placement at or before time t (ms), -1 if none.
  function lastAtOrBefore(ps, t) {
    let lo = 0, hi = ps.length - 1, ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (ps[m].t <= t) { ans = m; lo = m + 1; } else hi = m - 1;
    }
    return ans;
  }

  const KIND_ORDER = ['spike', 'kill', 'surge', 'allClear', 'swing', 'end'];

  // Key moments of a round, in time order. lab = labelRound(tl), ev = evalRound(tl). Each has kind, t (ms), i (the
  // placement to jump to) and player (for a swing: who gained):
  //   spike / kill { lines, sends, startT }, surge { amount }, allClear {}, swing { fromI, fromP, toP, startT },
  //   end { reason }  (a player whose game ended by topout, garbage or disconnect)
  function keyMoments(tl, lab, ev, cfg) {
    const ps = tl.placements, out = [];
    for (const s of lab.spikes) out.push({ kind: s.kill ? 'kill' : 'spike', t: ps[s.last].t, i: s.last, player: s.player, lines: s.lines, sends: s.sends, startT: s.startT });
    for (const p of lab.placements) {
      for (const tag of p.tags) {
        if (tag.kind === 'surge' && tag.what === 'release') out.push({ kind: 'surge', t: p.t, i: p.i, player: p.player, amount: tag.amount });
        if (tag.kind === 'allClear') out.push({ kind: 'allClear', t: p.t, i: p.i, player: p.player });
      }
    }
    for (const s of findSwings(ev.points, cfg)) {
      out.push({ kind: 'swing', t: s.t, i: s.to - 1, player: s.d > 0 ? 0 : 1, fromI: s.from - 1, fromP: s.fromP, toP: s.toP, startT: s.startT });
    }
    for (const e of lab.ends) {
      if (!['topout', 'garbage', 'disconnect'].includes(e.reason)) continue;
      out.push({ kind: 'end', t: e.t, i: lastAtOrBefore(ps, e.t), player: e.player, reason: e.reason });
    }
    return out.sort((a, b) => a.t - b.t || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  }

  const api = { FORMAT, VERSION, packTimeline, unpackTimeline, readReviewFile, matchKey, evalVersion, hash, findSwings, keyMoments, lastAtOrBefore };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackReviewData = api;
})(typeof window !== 'undefined' ? window : globalThis);
