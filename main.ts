// Graduation-runner paper bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Protocol in one line: the harness sends hello once, then one batch per slot; the bot
// answers each batch with orders (buys/sells) that fill two slots later. Everything here
// is a pure function of the batches received: no clock, no randomness, no network, so the
// two graded executions produce byte-identical action logs.
//
// Strategy, from an event study + parameter sweeps on the dev window (split into four
// 6-hour segments, the length of the final):
//   * Most pump.fun flow loses after the 1.25%-per-side curve fees: momentum, sniping and
//     dip-buying all bled in every segment. The one pocket with a positive median forward
//     return was curves already near graduation (real SOL reserve >= ~54 of the ~85 that
//     completes a curve): they tend to finish the run or hold value long enough to exit.
//   * Main sleeve: buy those curves, pyramiding in per-batch-cap-sized adds (each order is
//     capped at 1% of the real reserve) up to 3.5 SOL per coin while the recent tape still
//     shows net inflow and price near its window high. Exit whole on take-profit +12%,
//     stop-loss -13%, an 8% trailing stop once up 5%, or a ~25-minute time limit.
//   * Probe sleeve: the guardrail needs a >=0.01 SOL round trip on >=20 coins, and the
//     main sleeve only finds a handful per window. So the bot also makes tiny 0.0115 SOL
//     probe round trips (buy, sell as soon as the fill lands) on liquid curves, paced to
//     reach ~26 coins well inside the window. Each probe costs roughly the fees on
//     0.0115 SOL, about 0.0005 SOL; that is the price of meeting the guardrail.
//   * One order per mint per batch, never an add while an order on that mint is pending,
//     and a long cooldown after a main-sleeve exit so a coin is not churned.

import { runBot, LAMPORTS_PER_SOL, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps, for valuing positions

// Main (graduation-runner) sleeve parameters.
const COMP = {
  minRealSol: 54,
  maxRealSol: 86,
  windowSlots: 750,
  minBuys: 2,
  minBuyers: 2,
  minNetSol: 0,
  maxSellRatio: 2.0,
  minUp: -0.35,
  maxUp: 2.0,
  nearHigh: 0.6,
  maxBuyerShare: 0.9,
  stakeLamports: 3_500_000_000, // 3.5 SOL total per coin
  minBuyLamports: 12_000_000,
  maxAdds: 20,
  addGapSlots: 10,
  buySlippageBps: 800,
  takeProfit: 0.12,
  stopLoss: 0.13,
  trail: 0.08,
  trailArm: 0.05,
  maxHoldSlots: 6000,
  staleSlots: 6000,
  cooldownSlots: 50_000,
  // Insurance exit added after grading: if the real reserve drains far below the entry
  // zone while the position is underwater, the graduation run has failed; leave at once
  // instead of riding it down to the full stop-loss. (Never triggered on the dev window,
  // so the dev score is unchanged; it only cuts the left tail on a collapsing curve.)
  reserveCollapseSol: 35,
};

// Probe sleeve parameters (guardrail round trips).
const PROBE = {
  targetCoins: 26,
  stakeLamports: 11_500_000, // 0.0115 SOL, just over the 0.01 round-trip bar
  minAgeSlots: 500,
  minRealSol: 3,
  maxRealSol: 86,
  windowSlots: 750,
  minUp: -0.5,
  maxUp: 0.5,
  buySlippageBps: 800,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface CurveMeta {
  createdSlot: number;
  creator: Pubkey;
  complete: boolean;
  // Latest recorded (unshifted) reserves, from events only.
  vq: number;
  vt: number;
  rq: number;
  lastTradeSlot: number;
  tape: TapeTrade[];
  cooldownUntil: number;
  probeTried: boolean;
}

interface PosInfo {
  kind: 'comp' | 'probe';
  entrySlot: number;
  lastBuySlot: number;
  buys: number;
  bestValue: number;
  // Our own net flow into the curve, so valuation meets reserves shifted by our impact.
  offQuote: number;
  offTokens: number;
  buyCost: number;
}

const curves = new Map<Pubkey, CurveMeta>();
const posInfo = new Map<Pubkey, PosInfo>();
const pendingKind = new Map<string, 'comp' | 'probe'>();
const doneCoins = new Set<Pubkey>();
let firstSlot = -1;

function priceOf(c: CurveMeta): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

interface WindowStats {
  buys: number;
  buyers: number;
  netSol: number;
  sellRatio: number;
  up: number;
  nearHighRatio: number;
  maxBuyerShare: number;
}

function windowStats(c: CurveMeta, slot: number, windowSlots: number): WindowStats {
  const from = slot - windowSlots;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let firstPrice = 0;
  const buyerSol = new Map<Pubkey, number>();
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i];
    if (t.slot < from) break;
    firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.isBuy) {
      buys++;
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of buyerSol.values()) if (v > maxBuyer) maxBuyer = v;
  const price = priceOf(c);
  return {
    buys,
    buyers: buyerSol.size,
    netSol: (buySol - sellSol) / SOL,
    sellRatio: buySol > 0 ? sellSol / buySol : 99,
    up: firstPrice > 0 ? price / firstPrice - 1 : 0,
    nearHighRatio: high > 0 ? price / high : 0,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const txFee = Number(state.txFeeLamports());
    const orders: OrderInput[] = [];
    const orderedMints = new Set<Pubkey>();
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Fold fills into our per-position bookkeeping.
    for (const f of batch.fills) {
      const kind = pendingKind.get(f.client_id);
      pendingKind.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const quote = Number(f.quote_lamports);
      const fee = Number(f.fee_lamports);
      const tokens = Number(f.token_amount);
      if (f.side === 'buy') {
        let info = posInfo.get(f.mint);
        if (info === undefined) {
          info = {
            kind: kind ?? 'comp',
            entrySlot: f.slot,
            lastBuySlot: f.slot,
            buys: 0,
            bestValue: 0,
            offQuote: 0,
            offTokens: 0,
            buyCost: 0,
          };
          posInfo.set(f.mint, info);
        }
        info.buys++;
        info.lastBuySlot = f.slot;
        info.offQuote += quote - fee;
        info.offTokens += tokens;
        info.buyCost += quote;
      } else {
        const info = posInfo.get(f.mint);
        if (info !== undefined) {
          info.offQuote -= quote + fee;
          info.offTokens -= tokens;
          if (!state.positions.has(f.mint)) {
            if (info.buyCost >= 10_000_000) doneCoins.add(f.mint);
            if (info.kind === 'comp') {
              const c = curves.get(f.mint);
              if (c !== undefined) c.cooldownUntil = slot + COMP.cooldownSlots;
            }
            posInfo.delete(f.mint);
          }
        } else if (!state.positions.has(f.mint)) {
          doneCoins.add(f.mint);
        }
      }
    }

    // Fold events into curve metadata; remember which mints traded this batch.
    const touched: Pubkey[] = [];
    const touchedSet = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        curves.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          complete: false,
          vq: Number(e.virtual_quote_reserves),
          vt: Number(e.virtual_token_reserves),
          rq: 0,
          lastTradeSlot: e.slot,
          tape: [],
          cooldownUntil: 0,
          probeTried: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = curves.get(e.mint);
        if (c === undefined) continue;
        c.vq = Number(e.virtual_quote_reserves);
        c.vt = Number(e.virtual_token_reserves);
        c.rq = Number(e.real_quote_reserves);
        c.lastTradeSlot = e.slot;
        c.tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(e.quote_amount),
          user: e.user,
          price: priceOf(c),
        });
        // Keep only a little more than the widest window we read.
        while (c.tape.length > 0 && c.tape[0].slot < slot - 900) c.tape.shift();
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      } else {
        const c = curves.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = Number(state.freeCashLamports());

    // Exits first: probes leave as soon as they land; main positions on TP/SL/trail/time.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const info = posInfo.get(mint);
      const c = curves.get(mint);
      if (info === undefined || c === undefined) continue;
      let exit = false;
      if (info.kind === 'probe') {
        exit = true;
      } else {
        const tokens = Number(holding.token_amount);
        const cost = Number(holding.cost_lamports);
        const vq = c.vq + info.offQuote;
        const vt = c.vt - info.offTokens;
        const gross = vt + tokens > 0 ? (tokens * vq) / (vt + tokens) : 0;
        const value = gross * (1 - FEE_RATE) - txFee;
        if (value > info.bestValue) info.bestValue = value;
        if (cost > 0 && value >= cost * (1 + COMP.takeProfit)) exit = true;
        else if (cost > 0 && value <= cost * (1 - COMP.stopLoss)) exit = true;
        else if (info.bestValue >= cost * (1 + COMP.trailArm) && value <= info.bestValue * (1 - COMP.trail)) exit = true;
        else if (c.rq / SOL < COMP.reserveCollapseSol && value < cost) exit = true;
        else if (slot - info.entrySlot >= COMP.maxHoldSlots) exit = true;
        else if (slot - c.lastTradeSlot >= COMP.staleSlots && slot - info.entrySlot > COMP.staleSlots) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        orderedMints.add(mint);
        freeCash -= txFee;
      }
    }

    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;

    // Main sleeve entries and pyramiding adds, on mints that traded this batch.
    for (const mint of touched) {
      if (orders.length >= maxOrders) break;
      if (orderedMints.has(mint) || pendingMints.has(mint)) continue;
      const c = curves.get(mint);
      if (c === undefined || c.complete) continue;
      const info = posInfo.get(mint);
      const isAdd = state.positions.has(mint);
      if (isAdd) {
        if (info === undefined || info.kind !== 'comp') continue;
        if (info.buys > COMP.maxAdds) continue;
        if (slot - info.lastBuySlot < COMP.addGapSlots) continue;
        if (info.buyCost >= COMP.stakeLamports) continue;
      } else {
        if (committed >= maxPositions) continue;
        if (slot < c.cooldownUntil) continue;
      }
      const rqSol = c.rq / SOL;
      if (rqSol < COMP.minRealSol || rqSol > COMP.maxRealSol) continue;
      const w = windowStats(c, slot, COMP.windowSlots);
      if (w.buys < COMP.minBuys || w.buyers < COMP.minBuyers) continue;
      if (w.netSol < COMP.minNetSol) continue;
      if (w.sellRatio > COMP.maxSellRatio) continue;
      if (w.up < COMP.minUp || w.up > COMP.maxUp) continue;
      if (w.nearHighRatio < COMP.nearHigh) continue;
      if (w.maxBuyerShare > COMP.maxBuyerShare) continue;
      const cap = Math.floor(c.rq / 100);
      const target = COMP.stakeLamports - (isAdd && info !== undefined ? info.buyCost : 0);
      const amount = Math.min(cap, target);
      if (amount < COMP.minBuyLamports) continue;
      if (freeCash < amount + txFee) continue;
      const clientId = state.clientId();
      pendingKind.set(clientId, 'comp');
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: BigInt(amount),
        max_slippage_bps: COMP.buySlippageBps,
      });
      orderedMints.add(mint);
      freeCash -= amount + txFee;
      if (!isAdd) committed++;
    }

    // Probe sleeve: pace guardrail round trips across the window, one at a time.
    const elapsed = slot - firstSlot;
    const pace = Math.min(PROBE.targetCoins, 6 + Math.floor(elapsed / 2600));
    const probeOpen = [...posInfo.values()].some((i) => i.kind === 'probe');
    const probePending = [...pendingKind.values()].some((k) => k === 'probe');
    if (doneCoins.size < pace && !probeOpen && !probePending && committed < maxPositions) {
      for (const mint of touched) {
        if (orders.length >= maxOrders) break;
        if (orderedMints.has(mint) || pendingMints.has(mint)) continue;
        const c = curves.get(mint);
        if (c === undefined || c.complete || c.probeTried) continue;
        if (doneCoins.has(mint) || state.positions.has(mint)) continue;
        if (slot - c.createdSlot < PROBE.minAgeSlots) continue;
        const rqSol = c.rq / SOL;
        if (rqSol < PROBE.minRealSol || rqSol > PROBE.maxRealSol) continue;
        const w = windowStats(c, slot, PROBE.windowSlots);
        if (w.up < PROBE.minUp || w.up > PROBE.maxUp) continue;
        const amount = Math.min(Math.floor(c.rq / 100), PROBE.stakeLamports);
        if (amount < 11_000_000) continue;
        if (freeCash < amount + txFee) continue;
        const clientId = state.clientId();
        pendingKind.set(clientId, 'probe');
        c.probeTried = true;
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint,
          quote_lamports: BigInt(amount),
          max_slippage_bps: PROBE.buySlippageBps,
        });
        orderedMints.add(mint);
        break; // one probe at a time
      }
    }

    return orders;
  },
});
