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
     Every part in the points' terms is covered, including M7's speed (part of tempo).
     Confidence (M7): every part is multiplied by the same factor g (eval.js confidenceFactor: lower early in the round,
     higher when someone nears topping out), so a lead can grow or shrink with no change on either board. The change
     is split so it still adds up: each part's item is its change at b's confidence, g_b * (d_b - d_a), and one more
     item, part 'confidence', is (g_b / g_a - 1) * a.lines: the lead at a, rescaled. sum(items) + small = dLines
     (to rounding). Its `short` is a few words for the page. Without a confidence factor (M3, evalFitted) g is 1 and
     nothing changes.
   termSummary(point) -> [{ term, label, lines }]: where each of the four terms stands at one point (player 0's side). */
(function (root) {
  'use strict';
  const CONFIG = root.StackEvalConfig || require('./config.js');
  const E = root.StackEval || require('./eval.js');

  const TERM_LABELS = { health: 'Room and board shape', threat: 'Attack ready', tempo: 'Recent output', pressure: 'Attack sent' };
  const TEMPO_WITH_SPEED = 'Output and speed';
  const PART_LABELS = {
    space: 'Room left', dirtyRows: 'Covered holes', bumpiness: 'Bumpiness', surge: 'Surge charge', b2b: 'B2B',
    combo: 'Combo', wellRows: 'Open well', ready: 'Attack ready to fire', pace: 'Output in the last 10 s', netGarbage: 'Attack sent this round',
    speed: 'Speed', confidence: 'How sure the eval is'
  };
  const READY = { tsd: 'a T-spin double slot with a T ready', quad: 'a quad well with an I ready' };
  const rows = n => `${n} row${n === 1 ? '' : 's'}`;
  const pps = v => (v || 0).toFixed(2);
  const times = g => `×${g.toFixed(2)}`;

  // The confidence factor's two halves at one point (eval.js confidenceFactor): time (below 1 until fullAtSeconds)
  // and danger (above 1 as the player in more danger nears topping out); g = time * danger.
  function confidenceParts(point, c) {
    const t = point.frame / 60;
    const into = point.players.map(r => Math.min(1, Math.max(0, (c.dangerRows - r.safeRows) / c.dangerRows)));
    const d = Math.max(into[0], into[1]);
    return { time: Math.exp(c.a * (Math.min(t, c.fullAtSeconds) / c.fullAtSeconds - 1)), danger: Math.exp(c.b * d), d, who: into[0] >= into[1] ? 0 : 1 };
  }

  // The confidence item: what made the factor move, in plain words.
  function confidenceItem(a, b, names, cfg, lines) {
    const ga = a.confidence, gb = b.confidence, c = cfg.eval.confidence;
    const bits = [], why = [];
    if (c) {
      const x = confidenceParts(a, c), y = confidenceParts(b, c);
      if (Math.abs(y.time - x.time) > 1e-9) {
        bits.push(`early in a round the eval holds back (${times(x.time)} → ${times(y.time)}; fully sure of a lead from ${c.fullAtSeconds} s)`);
        why.push('early');
      }
      if (Math.abs(y.danger - x.danger) > 1e-9) {
        const p = y.d >= x.d ? y.who : x.who, room = b.players[p].safeRows;
        bits.push(`${names[p]} is ${y.d > x.d ? 'closer to' : 'further from'} topping out, ${room > 0 ? `${rows(room)} of room` : 'no room'} left (${times(x.danger)} → ${times(y.danger)})`);
        why.push('danger');
      }
    }
    const short = `Eval ${gb > ga ? 'surer' : 'less sure'} ${times(ga)} → ${times(gb)}${why.length ? ' · ' + why.join(', ') : ''}`;
    const lead = a.lines >= 0 ? 0 : 1;
    const text = `The eval is ${gb > ga ? 'surer' : 'less sure'} of ${names[lead]}'s lead (${times(ga)} → ${times(gb)})` +
      (bits.length ? `: ${bits.join('; ')}` : '');
    return { term: 'confidence', part: 'confidence', label: PART_LABELS.confidence, lines, favours: lines > 0 ? 0 : 1, text, short };
  }

  // What changed for one player, for one part; null if that player's measurements didn't change.
  // surge = { releases: amounts released in the window, charges: the charge from a to b with the peak before each
  // release } for this player, or null when the placements weren't given.
  // early: b is in the first 10 s, where pieces per second is pieces / 10 (eval.js), so the pieces are named instead.
  function playerChange(part, x, y, name, cfg, surge, early) {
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
      case 'speed': {
        const bits = [];
        if (early && x.pieces !== y.pieces) bits.push(`${x.pieces || 0} → ${y.pieces || 0} pieces placed`);
        else if (!early && x.pps !== y.pps) bits.push(`${pps(x.pps)} → ${pps(y.pps)} pieces per second so far`);
        if (!early && x.recentPieces !== y.recentPieces) bits.push(`${x.recentPieces} → ${y.recentPieces} pieces in the last 10 s`);
        return bits.length ? `${name}'s speed: ${bits.join(', ')}` : null;
      }
      default: return null;
    }
  }

  function explainChange(a, b, names, cfg = E.DEFAULT, placements = null) {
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
    const ga = a.confidence === undefined ? 1 : a.confidence, gb = b.confidence === undefined ? 1 : b.confidence;
    const scale = gb / ga;   // 1 without a confidence factor, so the parts are plain differences
    for (const term of Object.keys(E.TERMS)) {
      const parts = [...new Set(Object.keys(a.terms[term]).concat(Object.keys(b.terms[term])))].filter(k => k !== 'total');
      for (const part of parts) {
        const lines = (b.terms[term][part] || 0) - scale * (a.terms[term][part] || 0);
        if (Math.abs(lines) < 1e-9) continue;
        if (Math.abs(lines) < min) { small += lines; continue; }
        const early = b.frame < 600;
        const said = [0, 1].map(p => playerChange(part, a.players[p], b.players[p], names[p], cfg, surge[p], early)).filter(Boolean);
        items.push({ term, part, label: PART_LABELS[part], lines, favours: lines > 0 ? 0 : 1, text: said.join('; ') || `${PART_LABELS[part]} changed` });
      }
    }
    if (scale !== 1) {
      const lines = (scale - 1) * a.lines;
      if (Math.abs(lines) >= min) items.push(confidenceItem(Object.assign({}, a, { confidence: ga }), Object.assign({}, b, { confidence: gb }), names, cfg, lines));
      else if (Math.abs(lines) >= 1e-9) small += lines;
    }
    items.sort((x, y) => Math.abs(y.lines) - Math.abs(x.lines));
    return { dp: b.p[0] - a.p[0], dLines: b.lines - a.lines, items, small };
  }

  function termSummary(point) {
    return Object.keys(E.TERMS).map(term => ({
      term, lines: point.terms[term].total,
      label: term === 'tempo' && 'speed' in point.terms.tempo ? TEMPO_WITH_SPEED : TERM_LABELS[term]
    }));
  }

  const api = { explainChange, termSummary, TERM_LABELS, PART_LABELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StackExplain = api;
})(typeof window !== 'undefined' ? window : globalThis);
