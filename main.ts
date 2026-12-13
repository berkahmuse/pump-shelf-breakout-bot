// Shelf-Breakout Ladder: a momentum bot for the pump.fun 6h free paper
// replay on make.fun (agent-fun/replay/v2, hello / batch / orders per slot).
//
// The grader runs `node main.ts`. All trading logic lives in strategy.ts:
// shelf-breakout entries on volume bursts, ladder adds on fresh highs,
// staged exits (stop, partial take-profit, trailing stop, flow and time
// stops), and a pacer that keeps the >= 20-coin round-trip guardrail met
// with tiny round trips on liquid older curves. The SDK shim is vendored
// byte for byte in vendor/makefun-bot.ts.
//
// Deterministic: no clock, no randomness, no I/O beyond the protocol lines.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
