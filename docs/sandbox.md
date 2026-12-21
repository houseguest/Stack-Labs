# The sandbox: Bot Lab and SRS Lab

Stack Labs started as a versus block-stacking sandbox for testing Tetris tools: standard SRS rotation and kicks, 7-bag, hold, garbage, T-spins, and a simple bot opponent. Every placement is logged so evaluators and review tools can read it. Match Review (the main tool, see the [README](../README.md)) doesn't use this engine: it rebuilds TETR.IO replays with Triangle.js's engine.

## Run it

Open `index.html` in a browser. There's no build step and nothing to install. The home page links the three tools: Match Review (`review.html`), SRS Lab (`lab.html`) and Bot Lab (`bot.html`); `about.html` has the disclaimers and test results.

In the Bot Lab, click the board and press **Enter** to start, **R** to restart. Keys, handling (DAS, ARR, soft drop) and the opponent are set below the boards.

## Files

| File | What it does |
| --- | --- |
| `js/engine.js` | The rules: board, pieces, SRS kick tables, 7-bag, T-spin detection, attack, garbage. No drawing or input, so tools can reuse it. |
| `js/bot.js` | The practice bot. Scores every drop position for the current and hold piece and picks the best. Never spins. |
| `js/app.js` | The Bot Lab's script: input handling, drawing, the versus loop, settings and the placement log. |
| `index.html` | Home page. Old `index.html#map=` links forward to `bot.html`. |
| `bot.html` | The Bot Lab page (the game). |
| `about.html` | Disclaimers, eval test results, keys, credits. |
| `css/site.css` | The shared stylesheet. |
| `js/draw.js` | Canvas helpers shared by the game and the lab (blocks, well, rotation center). |
| `lab.html`, `js/lab.js` | The SRS lab: build a board, place a piece, and step through every kick test of a rotation. |
| `tests/engine.test.js` | Rules tests. Run with `node tests/engine.test.js`. |

## SRS lab

Open `lab.html` (or SRS Lab in the top bar). Draw cells, put any piece anywhere, and rotate it: the panel lists every kick test in order, and the board shows each attempted position, the cells that block it, and the kick as an arrow. It also tells you what the placement would score if it locked there, including why a T-spin is full or mini.

**Play in Bot Lab** opens the Bot Lab with your board as the starting position (for you and the bot). **Open in SRS Lab** in the Bot Lab goes the other way. Boards travel in the link as `#map=...`: rows from the bottom up, separated by `/`, with `.` for empty and a letter for each cell.

## Changing the rules

Everything is in tables at the top of `js/engine.js`:

- `KICKS_JLSTZ`, `KICKS_I`: standard SRS kicks, written as on tetris.wiki (+y is up).
- `KICKS_180`: a simplified 180 table. It is **not** guaranteed to match any particular game.
- `RULES`: attack values, back-to-back bonus, combo table, perfect clear bonus, gravity, lock delay, garbage delay and messiness. These are guideline-style defaults, not an exact copy of any one game.

## Using it from code

In the browser console:

```js
stackLab.player.snapshot()   // current position: board, piece, hold, next, bag, b2b, combo
stackLab.player.events       // every placement so far
stackLab.engine.Game         // make your own games: new stackLab.engine.Game({ seed: 123 })
```

Each event has the piece, rotation, cells, spin type, lines, attack, kick test used, bag position, and the board after the placement.

## Hosting

After changing any script or stylesheet, run `node tools/stamp-assets.js`: pages load them as `file.js?v=<hash>`, so visitors' browsers fetch the new versions instead of cached ones. The hash ignores line endings, so Windows and other checkouts agree. `node tests/assets.test.js` fails if a stamp is out of date.

It's a static site, so GitHub Pages works: in the repo, go to Settings → Pages, set Source to "Deploy from a branch", pick `main` and `/ (root)`, and save.
