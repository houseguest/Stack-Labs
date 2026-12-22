# How the eval was built and tested

## The model

Each player's position is turned into a few numbers: room left, holes, bumpiness, bonuses charged, attack ready, recent attack, garbage sent and speed. Each one has a weight in lines of garbage. The two players' differences add up to a lead, and the lead becomes a win chance:

    P = 1 / (1 + 3^(-lead / 10))

So every 10 lines of lead triples the odds. A confidence factor pulls the number toward 50% early in a round and pushes it away when someone is close to topping out.

It's a logistic regression with an L2 penalty and sign limits (a hole can never count as good). Swapping the players always gives exactly the opposite answer, and it only uses what has already happened at that moment.

There are three versions in `evaluator/config.js`:

| Version | Weights |
|---|---|
| M3 (`eval`) | set by hand |
| M6 (`evalFitted`) | fitted on 164 rounds |
| M7 (`evalM7`, the default) | fitted on 3,857 rounds, with speed and confidence added |

M6 beat M3 on its test but was slightly worse than a coin flip in the first 20 seconds, so it failed. M7 was built to fix that.

## The data

About 800 Tetra League matches (SS, U, X and X+), plus 62 older ones. They were split by player, so nobody in the test was seen in training. Matches between players on different sides were dropped (260).

| Side | Matches | Players |
|---|---|---|
| Learning | 403 | 326 |
| Test | 99 | 92 |
| Locked for later | 98 | not used |

## The test

- The pass rules were fixed before fitting: beat all four baselines, and not be worse than 50% in the first 20 seconds, or worse than M6 when someone is in danger, by more than a small set margin (0.01 and 0.02 in log loss).
- Versions were compared with 10-fold cross-validation, also split by player.
- The test side was scored once. The script refuses a second run or uncommitted code.
- Matches that share a player aren't independent, so the error bars use a dyadic cluster-robust standard error. The multiplier (2.15) came from a simulation.

## Results

955 rounds. Log loss, lower is better:

| Model | Overall | First 20 s | In danger | Favourite won |
|---|---|---|---|---|
| **M7** | **0.615** | **0.667** | **0.545** | **64.3%** |
| M6 | 0.627 | 0.682 | 0.559 | 62.4% |
| M3 | 0.776 | 0.845 | 0.776 | 60.8% |
| Net garbage only | 0.660 | 0.677 | 0.619 | 60.2% |
| Always 50% | 0.693 | 0.693 | 0.693 | 50% |

M7 minus each baseline, with its interval (below 0 means M7 is better):

| Against | Difference |
|---|---|
| M6 | -0.013 [-0.017, -0.009] |
| M3 | -0.161 [-0.189, -0.133] |
| Net garbage | -0.045 [-0.058, -0.033] |
| Always 50% | -0.078 [-0.094, -0.063] |

How often the favourite won, by what M7 said:

| M7 said | 54% | 64% | 75% | 85% | 94% |
|---|---|---|---|---|---|
| Won | 55% | 64% | 73% | 83% | 96% |

Boosted trees on the same inputs did only 0.002 better in cross-validation, so the simpler model stayed.

## Weak spots

- In X+ matches it's no better than 50% for the first 20 seconds.
- In the last 3 seconds of a round it only ties M6.
- It was only tested on SS to X+. Lower ranks are unknown.

## The move grader

There was also a grader that rated each move, like the ones in chess apps. In two blind reviews its suggestion was at least as good as the move played in 10 of 20 cases. The target was 14, so it isn't shown on the site. The code is still in `evaluator/grade.js`.
