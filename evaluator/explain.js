/* Stack Lab evaluator: "why the odds moved", in plain words, for the match review page.
   Compares two eval points (evalRound's points: p, lines, terms, players = raw features) and says, for each eval part
   that moved, what changed on the boards and how many lines it is worth to whom. No DOM, no engine code.

   explainChange(a, b, names, cfg, placements) -> { dp, dLines, items: [{ term, part, label, lines, favours, text }], small }
     placements (optional, the timeline's): the pieces placed between a and b (a.i + 1 .. b.i) are read for what happened
     along the way, which neither point shows: within a window the surge charge can rise after a and be released before
     b, so the sentence uses the records' own surgeReleased and shows the charge just before each release
     ("charge 13 → 14 → 0"). Every other sentence compares the state at a with the state at b, so it stays true however
     many pieces the window covers.
     dp = change in player 0's win chance, dLines = change in player 0's advantage in lines (b - a).
     items: parts whose change is at least cfg.review.whyMinLines, biggest first. lines = the change on player 0's side
     (> 0 helps player 0); favours = 0 | 1, the player it helps. small = the other parts' changes added up.
   termSummary(point) -> [{ term, label, lines }]: where each of the four terms stands at one point (player 0's side). */
(function (root) {
  'use strict';
  const CONFIG = root.StackEvalConfig || require('./config.js');
  const E = root.StackEval || require('./eval.js');

  const TERM_LABELS = { health: 'Room and board shape', threat: 'Attack ready', tempo: 'Recent output', pressure: 'Attack sent' };
  const PART_LABELS = {
    space: 'Room left', dirtyRows: 'Covered holes', bumpiness: 'Bumpiness', surge: 'Surge charge', b2b: 'B2B',
    combo: 'Combo', wellRows: 'Open well', ready: 'Attack ready to fire', pace: 'Output in the last 10 s', netGarbage: 'Attack sent this round'
  };
  const READY = { tsd: 'a T-spin double slot with a T ready', quad: 'a quad well with an I ready' };
  const rows = n => `${n} row${n === 1 ? '' : 's'}`;

  // What changed for one player, for one part; null if that player's measurements didn't change.
  // surge = { releases: amounts released in the window, charges: the charge from a to b with the peak before each
  // release } for this player, or null when the placements weren't given.
  function playerChange(part, x, y, name, cfg, surge) {
    switch (part) {
      case 'space': {
        if (x.safeRows === y.safeRows && x.height === y.height && x.incoming === y.incoming) return null;
        const bits = [];
        if (x.height !== y.height) bits.push(`stack ${x.height} → ${y.height}`);
        if (x.incoming !== y.incoming) bits.push(`incoming garbage ${x.incoming} → ${y.incoming}`);
        const danger = y.safeRows < cfg.eval.space.dangerRows ? ', in the danger zone' : '';
        const room = y.safeRows > 0 ? `${rows(y.safeRows)} of room left` : `no room left, ${y.safeRows} rows`;
        return `${name} has ${room} (was ${x.safeRows}${bits.length ? '; ' + bits.join(', ') : ''})${danger}`;
      }
      case 'dirtyRows': return x.dirtyRows === y.dirtyRows ? null : `${name}'s rows with covered holes: ${x.dirtyRows} → ${y.dirtyRows}`;
      case 'bumpiness': return x.bumpiness === y.bumpiness ? null : `${name}'s bumpiness: ${x.bumpiness} → ${y.bumpiness}`;
      case 'surge': {
        const a = x.surge || 0, b = y.surge || 0;
        if (surge && surge.releases.length) {
          const rel = surge.releases, total = rel.reduce((t, v) => t + v, 0);
          const amount = rel.length > 1 ? `${rel.join(' + ')} = ${total} lines of surge in ${rel.length} releases` : `${total} lines of surge`;
          return `${name} released ${amount} (charge ${surge.charges.join(' → ')})`;
        }
        if (a === b) return null;
        // Without the placements the released amount isn't known (it can differ from the charge), so none is claimed.
        return `${name}'s surge charge ${a} → ${b}`;
      }
      case 'b2b': {
        const a = x.b2b >= 0, b = y.b2b >= 0;
        if (a === b) return null;
        return b ? `${name} has B2B now (didn't before)` : `${name} no longer has B2B`;
      }
      case 'combo': {
        const a = Math.max(0, x.combo), b = Math.max(0, y.combo);
        if (a === b) return null;
        return b > a ? `${name}'s combo is at ${b}` : b === 0 ? `${name} is no longer in a combo` : `${name}'s combo is at ${b}`;
      }
      case 'wellRows': return x.wellRows === y.wellRows ? null : `${name}'s open well: ${x.wellRows} → ${rows(y.wellRows)} deep`;
      case 'ready':
        if (x.ready === y.ready) return null;
        return y.ready ? `${name} has ${READY[y.ready]}` : `${name} no longer has an attack ready`;
      case 'pace': return x.recentOutput === y.recentOutput ? null : `${name}'s output in the last 10 s: ${x.recentOutput} → ${y.recentOutput} lines`;
      case 'netGarbage': return x.attack === y.attack ? null : `${name}'s attack this round: ${x.attack} → ${y.attack} lines`;
      default: return null;
    }
  }

  function explainChange(a, b, names, cfg = E.FITTED, placements = null) {
    const min = (cfg.review || CONFIG.review).whyMinLines;
    let surge = [null, null];
    if (placements) {
      // Each player's charge path: the start, the charge just before each release, what was left after it, the end.
      surge = [0, 1].map(p => ({ releases: [], charges: [a.players[p].surge || 0], held: a.players[p].surge || 0 }));
      const push = (s, v) => { if (s.charges[s.charges.length - 1] !== v) s.charges.push(v); };
      const from = a.i == null ? 0 : a.i + 1, to = b.i == null ? -1 : b.i;
      for (let k = from; k <= to; k++) {
        const r = placements[k], s = surge[r.player];
        if (r.surgeReleased > 0) { push(s, s.held); s.releases.push(r.surgeReleased); push(s, r.surge || 0); }
        s.held = r.surge || 0;
      }
      [0, 1].forEach(p => push(surge[p], b.players[p].surge || 0));
    }
    const items = [];
    let small = 0;
    for (const [term, parts] of Object.entries(E.TERMS)) {
      for (const part of parts) {
        const lines = b.terms[term][part] - a.terms[term][part];
        if (Math.abs(lines) < 1e-9) continue;
        if (Math.abs(lines) < min) { small += lines; continue; }
        const said = [0, 1].map(p => playerChange(part, a.players[p], b.players[p], names[p], cfg, surge[p])).filter(Boolean);
        items.push({ term, part, label: PART_LABELS[part], lines, favours: lines > 0 ? 0 : 1, text: said.join('; ') || `${PART_LABELS[part]} changed` });
      }
    }
    items.sort((x, y) => Math.abs(y.lines) - Math.abs(x.lines));
    return { dp: b.p[0] - a.p[0], dLines: b.lines - a.lines, items, small };
  }

  function termSummary(point) {
    return Object.keys(E.TERMS).map(term => ({ term, label: TERM_LABELS[term], lines: point.terms[term].total }));
  }

  const api = { explainChange, termSummary, TERM_LABELS, PART_LABELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackExplain = api;
})(typeof window !== 'undefined' ? window : globalThis);
