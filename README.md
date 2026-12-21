# Stack Labs

An eval bar for versus Tetris. Drop in a TETR.IO replay and see each player's chance of winning after every piece, and why it moved.

![Match Review: two boards, a win-chance bar between them and a win-chance graph below](assets/preview.png)

**[Try the demo](https://houseguest.github.io/Stack-Labs/review.html#demo)** · [Site](https://houseguest.github.io/Stack-Labs/)

## Results

- Tested once on 955 rounds from 92 players it had never seen, with the pass rules set in advance. It beat all four baselines.
- When it said 70–80%, that player won 73% of the time.
- The earlier version and a move grader failed their tests, so the eval was rebuilt and the move grader was cut.

## How it works

- **Rebuild the replay.** The replay's key presses are played back through TETR.IO's rules in your browser, and each round is checked against the result it recorded. Nothing is uploaded.
- **Score each position.** After every piece, each player gets a few numbers: room left, holes, bonuses charged, attack ready, garbage sent and speed.
- **Turn it into a win chance.** The differences add up to a lead, and the lead becomes a percentage. Because it's a sum, the page can say which parts moved it.

## Tech

Plain JavaScript, HTML and CSS, with no framework or build step. The model is a logistic regression, fitted and tested in Node.js with no libraries.

## Run it

- Open `index.html` in a browser. Nothing to install.
- For the tools and tests: install Node.js, then run `npm install`.
- Run all tests in bash: `for f in tests/*.test.js; do node "$f"; done`
- Or in PowerShell: `Get-ChildItem tests\*.test.js | ForEach-Object { node $_.FullName }`

## More

- [How the eval was built and tested](docs/eval.md): the data, the split, the error bars, every result and the weak spots.
- [The sandbox](docs/sandbox.md): the SRS Lab and Bot Lab.
- [About](https://houseguest.github.io/Stack-Labs/about.html): how to read a review.

## Credits

- Replays are rebuilt with the engine from [Triangle.js](https://github.com/halp1/triangle) by halp (MIT); its notices are in `vendor/teto-engine.js`.
- Thanks to the TETR.IO community member who shared about 800 replays.
- Not affiliated with TETR.IO. MIT license ([LICENSE](LICENSE)).
