// Shelf-breakout momentum for the pump.fun bonding-curve paper replay
// (agent-fun/replay/v2). Original design, written for this entry.
//
// Idea: most fresh pump.fun curves are bundled launches that get dumped, and
// most vertical candles are already over by the time a 2-slot-latency order
// lands. The tradeable middle is a curve that first built a shelf -- it
// survived its opening minutes, traded sideways under a clear prior high --
// and then breaks that shelf on a volume burst: buy flow in the last
// burstWindow slots several times the shelf's own rate, from many distinct
// wallets, with sells still a minority and the creator not dumping.
//
// Sizing is a ladder, not a lump: the 1%-of-real-reserve order cap makes any
// meaningful stake a sequence of buys anyway, so the first chunk is small and
// later chunks only go in on fresh highs (+addStep over the last chunk's
// price) while flow stays positive. False breakouts cost one chunk; real
// runners accumulate size. Stake scales with burst breadth (distinct buyers
// and net inflow), capped per coin and across the book.
//
// Exits are staged: a hard stop, one partial take-profit that banks part of a
// winner, then a trailing stop on the remainder; plus a flow-reversal exit
// (net selling over a short window while the position is not comfortably up)
// and time stops so a dead shelf never squats on one of the five slots.
//
// Guardrail pacing: the run needs round trips of >= 0.01 SOL on >= 20 coins.
// Main trades count toward that, but a quiet final window might not offer 20
// breakouts, so a pacer tops up with tiny round trips on liquid, stable,
// older curves (buy fillerSol, sell it all once it lands), paced by elapsed
// block time to finish well inside a 6-hour window and capped so a longer
// dev window does not bleed fees.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream. All amounts the strategy
// reasons about are SOL floats derived from lamports; orders are floored to
// whole lamports.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent before a breakout entry is allowed / after which it is stale. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve bounds at entry (liquidity floor, completion-distance ceiling). */
  minRqSol: number;
  maxRqSol: number;
  /** Price over create price bounds: the coin must have proven demand, not already mooned. */
  minRunup: number;
  maxRunup: number;
  /** Shelf: prior high is taken over [now-shelfWindow, now-burstWindow]. */
  shelfWindow: number;
  /** Burst window in slots. */
  burstWindow: number;
  /** Breakout: price at least this multiple of the shelf high, at most chaseMax times it. */
  breakMult: number;
  chaseMax: number;
  /** Burst flow: buy SOL, net SOL, distinct buyers, max sell share of burst volume. */
  minBurstBuySol: number;
  minBurstNetSol: number;
  minBurstBuyers: number;
  maxSellShare: number;
  /** Max sell share of volume over the last 300 slots: sustained distribution kills breakouts. */
  maxSellShare300: number;
  /** Burst buy rate must be at least this multiple of the shelf buy rate (per slot). */
  burstRateMult: number;
  /** Price rise inside the burst window bounds. */
  minBurstRise: number;
  maxBurstRise: number;
  /** Creator selling more than this many SOL in total disqualifies the coin. */
  maxCreatorSellSol: number;
  /** Stake ladder: first chunk, later chunks, per-coin stake cap, add trigger step. */
  firstChunkSol: number;
  addChunkSol: number;
  stakeCapSol: number;
  addStep: number;
  /** Book limits: main positions at once (one slot stays free for the pacer), total cost cap. */
  maxMain: number;
  maxExposureSol: number;
  /** Exits. */
  stopLoss: number;
  takeProfit: number;
  takeProfitShare: number;
  trailArm: number;
  trail: number;
  flowWindow: number;
  flowExitNetSol: number;
  softHoldSlots: number;
  softHoldMinGain: number;
  maxHoldSlots: number;
  /** Re-entry discipline. */
  maxEntriesPerMint: number;
  cooldownSlots: number;
  /** Buy slippage tolerance (bps); sells go out wide so an exit is never refused. */
  buySlipBps: number;
  /** Guardrail pacer. */
  fillerSol: number;
  fillerTargetCap: number;
  fillerStartTarget: number;
  fillerSecsPerCoin: number;
  fillerMinRqSol: number;
  fillerMinAge: number;
}

// Chosen for stability, not peak: parameters sit in a flat region when the dev
// day is cut into four disjoint 6-hour slices (the final window's length) and
// each knob is perturbed +-30% -- median slice PnL stays positive and the worst
// slice stays small. Sizing is deliberately tiny (<= 0.35 SOL per coin): on
// this tape, breakouts that fail, fail fast and completely, so the edge is
// loss truncation (10% stop, 8% trail, 250-slot soft time stop) plus a
// breadth filter -- at least 10 distinct burst buyers and sells under 35% of
// the last 300 slots' volume, i.e. no sustained distribution into the break.
export const DEFAULT_PARAMS: Params = {
  minAge: 200,
  maxAge: 6000,
  minRqSol: 5,
  maxRqSol: 50,
  minRunup: 1.5,
  maxRunup: 12,
  shelfWindow: 1000,
  burstWindow: 80,
  breakMult: 1.015,
  chaseMax: 1.3,
  minBurstBuySol: 1.2,
  minBurstNetSol: 0.8,
  minBurstBuyers: 10,
  maxSellShare: 0.3,
  maxSellShare300: 0.35,
  burstRateMult: 2.2,
  minBurstRise: 0.02,
  maxBurstRise: 0.5,
  maxCreatorSellSol: 0.2,
  firstChunkSol: 0.07,
  addChunkSol: 0.09,
  stakeCapSol: 0.35,
  addStep: 0.05,
  maxMain: 4,
  maxExposureSol: 1.6,
  stopLoss: 0.1,
  takeProfit: 0.18,
  takeProfitShare: 0.45,
  trailArm: 0.08,
  trail: 0.08,
  flowWindow: 40,
  flowExitNetSol: -0.9,
  softHoldSlots: 250,
  softHoldMinGain: 0.12,
  maxHoldSlots: 600,
  maxEntriesPerMint: 1,
  cooldownSlots: 500,
  buySlipBps: 2000,
  fillerSol: 0.015,
  fillerTargetCap: 30,
  fillerStartTarget: 5,
  fillerSecsPerCoin: 620,
  fillerMinRqSol: 6,
  fillerMinAge: 800,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback; close enough for exit valuation

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  creatorSoldSol: number;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  investedSol: number;
  lastChunkPrice: number;
  peakValueSol: number;
  lastValueSol: number;
  tookProfit: boolean;
  exiting: boolean;
  filled: boolean;
  stakeTargetSol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Pacer round trips in flight: mint -> true once its sell is out. */
  const pacers = new Map<Pubkey, boolean>();
  /** Mints this bot has filled any order on, and mints with a completed round trip. */
  const filledMints = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  const boughtMints = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.shelfWindow, p.maxHoldSlots) + 100;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, creatorSoldSol: 0, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL flow (buys minus sells) over the last w slots. */
  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /**
   * Shelf-breakout signal. Returns a stake target in SOL when the tape shows a
   * shelf break on a broad volume burst, else 0.
   */
  const breakoutStake = (t: Tape, now: number, price: number, rqSol: number): number => {
    if (t.created === null || t.createPrice <= 0) return 0;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return 0;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return 0;
    const runup = price / t.createPrice;
    if (runup < p.minRunup || runup > p.maxRunup) return 0;
    if (t.creatorSoldSol > p.maxCreatorSellSol) return 0;

    const burstFrom = now - p.burstWindow;
    const shelfFrom = now - p.shelfWindow;
    let shelfHigh = 0;
    let shelfBuySol = 0;
    let burstBuySol = 0;
    let burstSellSol = 0;
    let burstStartPrice = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= shelfFrom) continue;
      if (tr.slot <= burstFrom) {
        if (tr.price > shelfHigh) shelfHigh = tr.price;
        if (tr.buy) shelfBuySol += tr.sol;
        burstStartPrice = tr.price;
      } else {
        if (burstStartPrice === 0) burstStartPrice = tr.price;
        if (tr.buy) {
          burstBuySol += tr.sol;
          buyers.add(tr.user);
        } else {
          burstSellSol += tr.sol;
        }
      }
    }
    if (shelfHigh <= 0 || burstStartPrice <= 0) return 0;
    if (price < shelfHigh * p.breakMult || price > shelfHigh * p.chaseMax) return 0;
    if (burstBuySol < p.minBurstBuySol) return 0;
    if (burstBuySol - burstSellSol < p.minBurstNetSol) return 0;
    if (buyers.size < p.minBurstBuyers) return 0;
    const burstVol = burstBuySol + burstSellSol;
    if (burstVol > 0 && burstSellSol / burstVol > p.maxSellShare) return 0;
    if (p.maxSellShare300 < 1) {
      let buy300 = 0;
      let sell300 = 0;
      for (let i = t.trades.length - 1; i >= 0; i--) {
        const tr = t.trades[i]!;
        if (tr.slot <= now - 300) break;
        if (tr.buy) buy300 += tr.sol;
        else sell300 += tr.sol;
      }
      const vol300 = buy300 + sell300;
      if (vol300 > 0 && sell300 / vol300 > p.maxSellShare300) return 0;
    }
    const shelfSlots = Math.max(1, p.shelfWindow - p.burstWindow);
    const shelfRate = shelfBuySol / shelfSlots;
    const burstRate = burstBuySol / p.burstWindow;
    if (burstRate < p.burstRateMult * shelfRate + 0.002) return 0;
    const rise = price / burstStartPrice - 1;
    if (rise < p.minBurstRise || rise > p.maxBurstRise) return 0;

    // Breadth-scaled stake: more distinct buyers and more net inflow, more size.
    const breadth = Math.min(1, buyers.size / 14);
    const inflow = Math.min(1, (burstBuySol - burstSellSol) / 4);
    return p.stakeCapSol * (0.35 + 0.65 * Math.max(breadth, inflow));
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        filledMints.add(f.mint);
        if (f.side === 'buy') boughtMints.add(f.mint);
        if (f.side === 'sell' && boughtMints.has(f.mint)) roundTripped.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          t.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSoldSol += sol;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

      const closeValueSol = (mint: Pubkey): { value: number; cost: number; tokens: bigint } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        return { value, cost: Number(pos.cost_lamports) / LAMPORTS, tokens: pos.token_amount };
      };

      // ---- exits first -------------------------------------------------
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const cv = closeValueSol(mint);
        if (cv === null) continue;
        if (cv.value > h.peakValueSol) h.peakValueSol = cv.value;
        h.lastValueSol = cv.value;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= orderCap) break;

        const t = tapeOf(mint);
        const heldSlots = now - h.openedSlot;
        let exitAll = h.exiting;
        if (!exitAll && cv.value < cv.cost * (1 - p.stopLoss)) exitAll = true;
        if (!exitAll && h.peakValueSol >= cv.cost * (1 + p.trailArm) && cv.value < h.peakValueSol * (1 - p.trail)) exitAll = true;
        if (!exitAll && cv.value < cv.cost * 1.05 && netFlow(t, now, p.flowWindow) < p.flowExitNetSol) exitAll = true;
        if (!exitAll && heldSlots > p.softHoldSlots && cv.value < cv.cost * (1 + p.softHoldMinGain)) exitAll = true;
        if (!exitAll && heldSlots > p.maxHoldSlots) exitAll = true;

        if (exitAll) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: cv.tokens, max_slippage_bps: 10_000 });
        } else if (!h.tookProfit && cv.value >= cv.cost * (1 + p.takeProfit)) {
          // Bank part of the winner; the rest rides under the trailing stop.
          h.tookProfit = true;
          const part = (cv.tokens * BigInt(Math.round(p.takeProfitShare * 1000))) / 1000n;
          if (part > 0n) orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        }
      }

      // ---- pacer sells: close each filler round trip as soon as it lands --
      for (const [mint, selling] of pacers) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) pacers.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) pacers.set(mint, true);
      }

      // ---- entries and ladder adds --------------------------------------
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, h] of held) {
        exposureSol += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || pacers.has(mint)) continue;
        const t = tapes.get(mint)!;
        const vt = Number(curve.virtual_token_reserves);
        if (vt <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / vt;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);

        let wantSol: number;
        let stakeTarget = 0;
        if (h === undefined) {
          if (slotsLeft <= 1 || held.size >= p.maxMain) continue; // keep one slot for the pacer
          if (t.entries >= p.maxEntriesPerMint || now - t.lastExitSlot < p.cooldownSlots) continue;
          stakeTarget = breakoutStake(t, now, price, rqSol);
          if (stakeTarget <= 0) continue;
          wantSol = Math.min(p.firstChunkSol, stakeTarget);
        } else {
          if (h.exiting || !h.filled || h.investedSol >= h.stakeTargetSol - 0.01) continue;
          if (price < h.lastChunkPrice * (1 + p.addStep)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValueSol < (Number(pos.cost_lamports) / LAMPORTS) * 0.98) continue;
          if (netFlow(t, now, p.burstWindow) <= 0) continue;
          if (rqSol > p.maxRqSol) continue;
          wantSol = Math.min(p.addChunkSol, h.stakeTargetSol - h.investedSol);
        }

        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, wantSol, p.maxExposureSol - exposureSol, freeSol - txSol);
        if (amount < 0.01) continue;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (h === undefined) {
          held.set(mint, {
            openedSlot: now,
            investedSol: amount,
            lastChunkPrice: price,
            peakValueSol: 0,
            lastValueSol: 0,
            tookProfit: false,
            exiting: false,
            filled: false,
            stakeTargetSol: stakeTarget,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.investedSol += amount;
          h.lastChunkPrice = price;
        }
      }

      // ---- guardrail pacer ----------------------------------------------
      if (firstBlockTime !== null && lastBlockTime !== null && pacers.size === 0 && slotsLeft > 0) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const target = Math.min(
          p.fillerTargetCap,
          p.fillerStartTarget + Math.floor(elapsed / p.fillerSecsPerCoin),
        );
        const covered = new Set<Pubkey>([...roundTripped, ...held.keys(), ...pacers.keys()]);
        if (covered.size < target && freeSol > p.fillerSol + 2 * txSol) {
          const late = elapsed > 4 * 3600;
          const minRq = late ? 3 : p.fillerMinRqSol;
          for (const mint of traded) {
            if (orders.length >= orderCap) break;
            if (held.has(mint) || pacers.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (filledMints.has(mint)) continue; // pacer coins must be new distinct mints
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const t = tapes.get(mint)!;
            if (t.created === null || now - t.created < p.fillerMinAge) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < minRq) continue;
            if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.fillerSol) continue;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.fillerSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            pacers.set(mint, false);
            break; // one pacer at a time keeps the fee bleed serial and visible
          }
        }
      }

      return orders;
    },
  };
}
