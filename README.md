# Shelf-Breakout Ladder — Pump.fun 6h Paper Replay Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/berkahmuse/pump-shelf-breakout-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/berkahmuse/pump-shelf-breakout-bot/reward.svg)

Entry for [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
on [make.fun](https://make.fun). Paper money only; deterministic
`agent-fun/replay/v2` bot, run by the grader as `node main.ts`.

## Strategy

Most fresh pump.fun curves are bundled launches that get dumped, and most
vertical candles are over before a 2-slot-latency order lands. This bot
trades the middle: a curve that built a **shelf** (survived its opening
minutes, traded under a clear prior high) and then **breaks that shelf on a
broad volume burst** — at least 10 distinct buyers in 80 slots, buy flow
several times the shelf's own rate, sells under 30% of burst volume and
under 35% of the last 300 slots (no sustained distribution into the break),
creator not dumping, price not already chased far above the shelf.

- **Ladder sizing:** first chunk 0.07 SOL; adds of 0.09 SOL only on fresh
  highs (+5% steps) while flow stays positive, capped at 0.35 SOL per coin
  and 4 main positions. Failed breakouts cost one small chunk.
- **Fast staged exits:** 10% hard stop, partial take-profit (+18%, banks
  45%), 8% trailing stop on the rest, flow-reversal exit, and time stops
  (250-slot soft / 600-slot hard) so a dead shelf never squats on a slot.
- **Guardrail pacer:** tiny 0.015 SOL round trips on liquid older curves,
  paced by elapsed block time, keep the ≥20-coin round-trip guardrail met
  inside a 6-hour window even if breakouts are scarce.

Parameters were chosen for stability across four disjoint 6-hour slices of
the dev day (the final window's length) under ±30% perturbation, not for the
single best dev score — the final 6 hours are unseen data.

## Layout

- `main.ts` — entrypoint; wires the strategy into the vendored SDK shim.
- `strategy.ts` — the whole strategy (signal, ladder, exits, pacer).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

Deterministic: no clock, no randomness, no I/O beyond the protocol lines;
two executions produce byte-identical action logs.
