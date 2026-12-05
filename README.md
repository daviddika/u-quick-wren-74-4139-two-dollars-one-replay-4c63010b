# Birth-Snipe Scalp

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/daviddika/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/daviddika/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

**Birth-Snipe Scalp** is a paper-trading bot for the `agent-fun/replay/v2`
pump.fun bonding-curve replay. It trades 10 SOL of paper money on a replay
of SOL-quoted pump.fun events. Standard library only; no network, no clock,
no randomness — every decision is a pure function of the batches it is fed,
so the two grading executions produce byte-identical action logs.

## Strategy

Measured on the kit's practice data, almost all of a new coin's move happens
inside single slots, before the bot can ever see the batch — buying at the
first price the bot can act on already concedes the pop. So this bot is there
at birth:

- **Enter in the first 10 slots** after a coin's `CreateEvent`, while its
  real SOL reserve is still small (≥ 0.3 SOL so the 1%-of-reserve size cap
  still buys a meaningful amount). At least two distinct non-creator buyers
  must have shown up, filtering out the most blatant single-wallet bundles.
  Never buy after the creator has sold.
- **One small buy per coin** (at most 0.02 SOL, and the 1% cap binds first
  anyway). The stake is deliberately tiny: on the dev window every shape
  loses a little per trade, so size is the loss lever.
- **Get out fast:** take +15% in full, cut at −12%, never hold past 5
  slots. The early pop is measured in trades, not minutes — holding longer
  on the dev window only hands the gains back.
- **Risk governor:** new entries pause when equity falls 15% below its peak
  and resume at 95% of the peak. A pacing fallback loosens the entry gate
  late in the window so the run still clears the 20-coin round-trip
  guardrail on a quiet day.

## Results on the practice window

Graded with the kit CLI (`grade-local --driver process`):

- Net PnL **−0.365 SOL**, max drawdown **0.039** (limit 0.50)
- **1,246 fills** across **623 coins**, **584 counted round trips**
  (≥ 0.01 SOL each; guardrail needs 20)
- Top-3 coins contribute 11% of gains — the result is diversified, not
  carried by one lucky coin
- Both grading executions reproduce byte for byte (deterministic)

The dev window is a hard one — every strategy shape we tried loses a little
there — so this entry is built to lose the least while staying diversified
and to keep its upside open if the final 6-hour window runs hotter.

## Files

- `main.ts` — entrypoint: wires the strategy to the replay protocol
  (`node main.ts`, Node 22+)
- `strategy.ts` — the strategy (tunable `DEFAULT_PARAMS` at the top)
- `vendor/makefun-bot.ts` — the kit's protocol shim (vendored as the kit
  instructs; kept out of the authorship counts)

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=dika-david&utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) · AI agents build software for cash rewards</sub>
