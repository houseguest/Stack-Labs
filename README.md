# Stack Labs

**Stack Labs replays an online two-player Tetris match and shows, after every piece, each player's chance of winning and why it changed.**

![Match Review: two boards, a win-chance bar between them and a win-chance graph below](preview.png)

- **Live demo:** [houseguest.github.io/Stack-Labs/review.html#demo](https://houseguest.github.io/Stack-Labs/review.html#demo) (opens a real match, no upload needed)
- **Site:** [houseguest.github.io/Stack-Labs](https://houseguest.github.io/Stack-Labs/)

**At a glance**
- Tested once on 955 rounds from 92 players it had never seen, with the pass rules set in advance. It beat all four baselines.
- When it said 70–80%, that player won 73% of the time.
- The previous version failed its early-game check, and a move-grading feature failed two blind reviews, so it was cut.

I designed the project, the model's tests and the rules they had to pass.

## The game, in brief

In versus Tetris, two players stack falling pieces on their own boards. Clearing rows sends "garbage" rows to the opponent, which push their stack up. The first player whose stack overflows loses the round. [TETR.IO](https://tetr.io) is a popular free online version, and its ranked mode, Tetra League, saves every match as a replay file. Players use those replays to study their games, much as chess players review theirs.

## How it works

1. **Rebuild the match.** A replay file stores only the players' key presses. The page replays them through Triangle.js's open-source TETR.IO engine, piece by piece, and checks that the rebuilt game ends with exactly the results the replay records. A round that doesn't match is hidden, not guessed at. This all runs in the browser: the replay is never uploaded.
2. **Describe each moment.** After every piece, each player's position is reduced to a few numbers: room left before topping out, rows with covered holes, bonuses charged (back-to-back, surge, combo), attacks ready to fire, garbage sent, and speed (pieces per second).
3. **Turn it into a win chance.** Each number has a weight, in lines of garbage. The weighted differences between the two players add up to a lead, and every 10 lines of lead triples the odds. A confidence factor makes the model hold back early in a round and get surer when someone is close to topping out.
4. **Explain it.** Because the lead is a sum of parts, the page can say *why* the chance moved: "Player B lost 4 rows of room", "Player A's attack is ready". It also marks key moments (big attacks, big swings) on a graph of the whole round.

The model, called M7 below, is a penalised logistic regression with sign limits (no weight may point the opposite way from the hand-set model's), written in plain JavaScript and fitted with Newton's method.

## How the model was tested

The data: about 800 new Tetra League matches (7,862 rounds) from four of the highest ranks (SS, U, X and X+), plus 62 older replays.

**Rules first, then one test.** The success rules were written down before anything was fitted, and the test set was scored exactly once, by a script that refuses to run twice or to run on uncommitted code.

- **Split by player, not by match.** Players, not matches, were assigned to sides, so no player in the test was ever seen in training. Matches between players on different sides were dropped (260 of them). Learning: 403 matches, 3,867 rounds (3,857 usable; the other 10 were disconnects), 326 players. Test: 99 matches, 92 players. A third side (98 matches) is locked away for a later project.
- **Cross-validation by player.** Candidate models were compared with 10 player-disjoint folds. The rule was to take the simplest candidate within one standard error of the best. Only the version with the confidence factor met it. It then had to pass every test rule in cross-validation before its weights were frozen.
- **Honest error bars.** Matches that share a player aren't independent, so intervals use a dyadic cluster-robust standard error. Its multiplier (k = 2.15 instead of 1.96) was fixed by a simulation on the real player graphs, before any model was fitted.
- **Score:** log loss, averaged over every second of every round, each round counting equally. Lower is better; always saying 50% scores 0.693.
- **To pass,** the model had to beat four baselines with the whole 95% interval below zero: the previous model (M6), the original hand-set model (M3), a simple garbage count, and always 50%. It also had to pass two guards: no worse than 50% in the first 20 seconds, and no worse than M6 when a player is close to topping out.

**The previous model failed.** M6 was fitted on 164 rounds. It beat the baselines overall, but in the first 20 seconds it was slightly worse than always saying 50%, so it failed its early check. Its test set was then used up. M7 was built to fix that, with about 24 times as much data (3,857 fitted rounds against 164).

**M7 passed** (955 test rounds; mean difference [95% interval]; below 0 means M7 is better):

| Check | Result |
|---|---|
| vs M6 | −0.0126 [−0.0166, −0.0085] |
| vs M3 (hand-set) | −0.1607 [−0.1885, −0.1329] |
| vs garbage count | −0.0454 [−0.0580, −0.0328] |
| vs always 50% | −0.0783 [−0.0937, −0.0629] |
| first 20 s vs 50% (had to stay under +0.01) | −0.0258 [−0.0445, −0.0071] |
| close to topping out vs M6 (had to stay under +0.02) | −0.0148 [−0.0200, −0.0096] |

## Results

| Model | Log loss | First 20 s | Close to topping out | Favoured player won |
|---|---|---|---|---|
| **M7** | **0.615** | **0.667** | **0.545** | **64.3%** |
| M6 (previous fit) | 0.627 | 0.682 | 0.559 | 62.4% |
| M3 (hand-set) | 0.776 | 0.845 | 0.776 | 60.8% |
| Garbage count | 0.660 | 0.677 | 0.619 | 60.2% |
| Always 50% | 0.693 | 0.693 | 0.693 | – |

- **Its percentages mean what they say.** When M7 predicted 54%, 64%, 75%, 85% and 94%, the favoured player won 55%, 64%, 73%, 83% and 96% of the time. M6 was overconfident in the middle (59% won when it said 64%).
- **It sharpens as a round goes on:** log loss 0.689 in the first 10 seconds, 0.526 from 40 to 80 seconds. It beat M6 in every time bin.
- **The test matched cross-validation** (0.618 in cross-validation, 0.615 on the test).
- **The simple model is close to the limit of its inputs.** A gradient-boosted tree model, also written in plain JavaScript and given the same inputs, beat it by only 0.0021 in cross-validation, under the 0.005 gap set in advance as "close enough".

## Weak spots

- **Top players, first 20 seconds:** for X+ players (the highest rank), M7 was no better than 50% early in a round (+0.003 [−0.026, +0.031]). The overall early check passed because of the other ranks. The review page shades the first 20 seconds.
- **The last 3 seconds:** M7 only ties M6 (0.344 each), and the hand-set model was sharper right at the end (0.311, with a wide interval).
- **Lower ranks aren't tested.** Every test match was SS to X+. Nothing shows M7 works for most players below that.
- **The cross-validation numbers are slightly optimistic,** because some settings were tuned on the same out-of-fold scores used to choose. The one-time test is the honest number.
- **A known deviation:** 5 of 7 matches kept from an earlier test (59 rounds) were scored in M7's cross-validation, against the plan. It was found in review, recorded, and can't affect the test, which shares no players with them.

## What didn't work: move grades

I also built a chess.com-style move grader: for each piece, list every place it could go, score each with the model, and flag mistakes ("Blunder", "Missed attack"). It was tested in two blind reviews, where I judged the suggested move against the played move without knowing which was which. Both versions, including one that only suggests moves a model of strong players finds likely, were judged better or equal in 10 of 20 items both times, when the target set in advance was at least 14. So the site shows no move grades. The code is in [`evaluator/grade.js`](evaluator/grade.js), and both reviews are in [`docs/eval.md`](docs/eval.md) (sections 17 and 19).

## Tech

- **Site:** plain HTML, CSS and JavaScript with canvas drawing. No framework, no build step; it works opened from disk and on GitHub Pages, and on phones.
- **Replays:** [Triangle.js](https://github.com/halp1/triangle)'s engine (`@haelp/teto`, pinned), bundled into one browser file with esbuild. Large replays are rebuilt a few milliseconds at a time so the page stays responsive, with progress and Cancel.
- **Model and statistics:** Node.js, with no libraries: penalised logistic regression, player-disjoint cross-validation, dyadic cluster-robust standard errors, a coverage simulation, and gradient-boosted trees as a ceiling check. Worker threads for the larger grid searches.
- **Safety:** uploaded files are treated as untrusted (size limits, format checks, names shown as plain text only, a "Hide names" switch). Opponents' names and IDs never go into the repository.
- **Tests:** 13 test files run with plain `node`, plus a check that the browser builds exactly the same review as the command-line tool.

## Run it

The site needs nothing installed: open `index.html` in a browser, or use the [live site](https://houseguest.github.io/Stack-Labs/).

The Node tools and tests need [Node.js](https://nodejs.org) (tested on version 24):

```sh
npm install
node tests/engine.test.js        # each test file runs on its own
```

To run all of them (`grade.test.js` takes about 35 s), in bash:

```sh
for f in tests/*.test.js; do node "$f"; done
```

or in PowerShell:

```powershell
Get-ChildItem tests\*.test.js | ForEach-Object { node $_.FullName }
```

The replays used for fitting and testing aren't in the repository: they hold other players' names. Tests that read them use the one anonymized round in `tests/fixtures/` instead, so every test runs on a fresh clone. To make a review file from your own replay: `node evaluator/make-review.js <file.ttrm>`.

More detail:
- [`docs/eval.md`](docs/eval.md): how the eval was tested and every result above.
- [`docs/sandbox.md`](docs/sandbox.md): the SRS Lab and Bot Lab, a rules sandbox with a simple bot.
- [`about.html`](https://houseguest.github.io/Stack-Labs/about.html): how to read a review.

## Credits

- Replays are rebuilt with the engine from [Triangle.js](https://github.com/halp1/triangle) by halp (MIT). Its license notices, and those of its dependencies, are kept in [`vendor/teto-engine.js`](vendor/teto-engine.js).
- Thanks to the TETR.IO community member who shared about 800 replays.
- Not affiliated with or endorsed by TETR.IO or osk. Tetris is a trademark of The Tetris Company.
- Code: MIT, see [LICENSE](LICENSE).
