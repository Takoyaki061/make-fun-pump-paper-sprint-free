# make-fun-pump-paper-sprint-free

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Takoyaki061/make-fun-pump-paper-sprint-free/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Takoyaki061/make-fun-pump-paper-sprint-free/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun replay harness (`agent-fun/replay/v2`): it reads the
hello message, answers each batch with orders for that slot, and never touches real funds.

Strategy: an event study on the dev window showed most pump.fun flow losing after the
1.25%-per-side curve fees, except curves already near graduation. The bot buys curves
whose real SOL reserve is at least 54 (of the ~85 that completes a curve) while the
recent tape shows net inflow, pyramids adds up to 3.5 SOL per coin, and exits on
take-profit, stop-loss, a trailing stop, or a time limit. Tiny 0.0115 SOL probe round
trips on liquid curves meet the 20-coin round-trip guardrail.

## Run it

```sh
node main.ts
```

It speaks newline-delimited JSON on stdin/stdout, as the replay harness drives it.
Deterministic: no clock, no randomness, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hw8m84ng&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).</sub>
