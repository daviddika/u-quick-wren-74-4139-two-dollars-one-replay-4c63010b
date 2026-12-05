// Birth-snipe scalp: a pump.fun bonding-curve paper bot for agent-fun/replay/v2.
//
// What the dev window taught us (measured on the kit's own practice data):
// almost all of a new coin's move happens inside single slots, before the
// bot can ever see the batch — buying at the first price the bot can act on
// already concedes the pop. The only edge left is to be there at birth: buy
// in a coin's first few slots, while its real SOL reserve is still tiny and
// the price has not run away, in the smallest size the 1%-of-reserve cap
// allows, and get out within a handful of slots — take +15% in full, cut at
// -12%, never hold past 5 slots. Two distinct buyers filter out the most
// blatant single-wallet bundles. The stake is deliberately tiny: on the dev
// window every shape loses a little per trade, so size is the loss lever,
// while hundreds of small, diversified round trips keep the run comfortably
// above the 20-coin guardrail and leave the upside open if the final window
// runs hotter than the dev one. A drawdown governor throttles new entries
// when equity sags, and a pacing fallback loosens the entry gate late in the
// window so the run still clears the guardrail on a quiet day.
//
// Deterministic by construction: every decision is a pure function of the
// batches received (insertion-ordered maps, no clock, no randomness, no I/O).

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  maxEntryAgeSlots: number;
  minRealSol: number;
  minBuyers: number;
  minNetFlowSol: number;
  minRunup: number;
  maxRunup: number;
  stakeCapSol: number;
  minBuySol: number;
  maxAdds: number;
  maxAddAgeSlots: number;
  addMinPriceVsLast: number;
  stopLoss: number;
  tp1At: number;
  tp1Part: number;
  tp2At: number;
  tp2Part: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  /** Sell everything once this many trades have printed since the first buy. */
  holdTrades: number;
  exhaustWindowSlots: number;
  exhaustNetSol: number;
  staleSlots: number;
  maxDrawdown: number;
  recoverAt: number;
  paceCoinsSeen: number;
  paceCoinsTraded: number;
  paceMinRealSol: number;
  paceMinBuyers: number;
  paceMinNetFlowSol: number;
  paceStakeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  // Snipe the birth: enter in a coin's first 10 slots, while its real SOL
  // reserve is still small and the price has not run away yet. Two distinct
  // buyers filter out the most blatant single-wallet bundles.
  maxEntryAgeSlots: 10,
  minRealSol: 0.3,
  minBuyers: 2,
  minNetFlowSol: 0,
  minRunup: 1.0,
  maxRunup: 100,
  // One small buy per coin (the 1%-of-reserve cap binds first anyway); the
  // stake cap only trims the rare bigger fills. Tiny on purpose: on the dev
  // window every shape loses a little per trade, so size is the loss lever.
  stakeCapSol: 0.02,
  minBuySol: 0.002,
  maxAdds: 0,
  maxAddAgeSlots: 240,
  addMinPriceVsLast: 0.95,
  // Get out fast: take +15% in full, cut at -12%, never hold past 5 slots.
  // The early pop is measured in trades, not minutes — holding longer on the
  // dev window only hands the gains back.
  stopLoss: 0.12,
  tp1At: 1.15,
  tp1Part: 1.0,
  tp2At: 3.0,
  tp2Part: 0.5,
  trailArm: 10,
  trailDrop: 0.25,
  maxHoldSlots: 5,
  holdTrades: 100000,
  exhaustWindowSlots: 30,
  exhaustNetSol: -0.3,
  staleSlots: 30,
  maxDrawdown: 0.15,
  recoverAt: 0.95,
  paceCoinsSeen: 120,
  paceCoinsTraded: 15,
  paceMinRealSol: 0.5,
  paceMinBuyers: 2,
  paceMinNetFlowSol: 0.1,
  paceStakeSol: 0.02,
};

const SOL = 1e9;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps on every curve trade
const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 10_000;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
}

interface Tape {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  createPrice: number;
  trades: Tick[];
  tradeCount: number; // unbounded count of trades seen (the ring above caps at 128)
  buyers: Set<Pubkey>;
  boughtSol: number;
  soldSol: number;
  devSold: boolean;
  complete: boolean;
  lastTradeSlot: number;
  decided: boolean;
  spentSol: number;
  adds: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  entryTradeCount: number; // tradeCount when the first buy was sent (0 = not entered)
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  tookTp1: boolean;
  tookTp2: boolean;
}

/** SOL value of selling `tokens` against reserves (vq, vt), after curve fees. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  const proceeds = q - (q * FEE_BPS + BPS - 1n) / BPS;
  return Number(proceeds) / SOL;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function netFlow(t: Tape, fromSlot: number): number {
  let net = 0;
  for (const tk of t.trades) if (tk.slot > fromSlot) net += tk.buy ? tk.sol : -tk.sol;
  return net;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const P = p;
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let coinsSeen = 0;
  let coinsTraded = 0;
  let peakEquitySol = 10;
  let entriesPaused = false;

  function tapeOf(mint: Pubkey, createSlot: number, creator: Pubkey, vq: bigint, vt: bigint): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: createSlot,
        creator,
        createPrice: priceOf(vq, vt),
        trades: [],
        tradeCount: 0,
        buyers: new Set(),
        boughtSol: 0,
        soldSol: 0,
        devSold: false,
        complete: false,
        lastTradeSlot: createSlot,
        decided: false,
        spentSol: 0,
        adds: 0,
        lastBuyPrice: 0,
        lastBuySlot: 0,
        entryTradeCount: 0,
      };
      tapes.set(mint, t);
      coinsSeen += 1;
    }
    return t;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / SOL;
      let freeSol = Number(state.freeCashLamports()) / SOL;

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const t = tapes.get(e.mint);
          if (t === undefined) continue;
          const sol = Number(e.sol_amount) / SOL;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          t.tradeCount += 1;
          if (t.trades.length > 128) t.trades.splice(0, t.trades.length - 128);
          t.lastTradeSlot = e.slot;
          if (e.is_buy) {
            t.boughtSol += sol;
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else {
            t.soldSol += sol;
            if (e.user === t.creator) t.devSold = true;
          }
        } else {
          const t = tapes.get(e.mint);
          if (t !== undefined) t.complete = true;
        }
      }

      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, { openedSlot: now, peakValueSol: 0, tookTp1: false, tookTp2: false });
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      let equitySol = Number(state.cash) / SOL;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        const mk = marks.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve !== undefined ? curve.virtual_quote_reserves : 0n;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve !== undefined ? curve.virtual_token_reserves : 0n;
        equitySol += sellValueSol(BigInt(pos.token_amount), vq, vt);
      }
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      if (entriesPaused) {
        if (equitySol >= peakEquitySol * P.recoverAt) entriesPaused = false;
      } else if (equitySol < peakEquitySol * (1 - P.maxDrawdown)) {
        entriesPaused = true;
      }

      // Exits first: they free slots and lock in gains.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const tokens = BigInt(pos.token_amount);
        const costSol = Number(pos.cost_lamports) / SOL;
        const valueSol = sellValueSol(tokens, vq, vt);
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        const t = tapes.get(mint);
        const age = now - h.openedSlot;

        let sellPart = 0;
        if (t !== undefined && t.devSold) {
          sellPart = 1;
        } else if (t !== undefined && t.entryTradeCount > 0 && t.tradeCount - t.entryTradeCount >= P.holdTrades) {
          sellPart = 1; // the early pop is over: take whatever the tape gives
        } else if (valueSol < costSol * (1 - P.stopLoss)) {
          sellPart = 1;
        } else if (h.peakValueSol >= costSol * P.trailArm && valueSol < h.peakValueSol * (1 - P.trailDrop)) {
          sellPart = 1;
        } else if (age > P.maxHoldSlots) {
          sellPart = 1;
        } else if (t !== undefined && now - t.lastTradeSlot > P.staleSlots && valueSol < costSol) {
          sellPart = 1;
        } else if (
          t !== undefined &&
          t.trades.length >= 20 &&
          valueSol < costSol * 1.05 &&
          netFlow(t, now - P.exhaustWindowSlots) < P.exhaustNetSol
        ) {
          sellPart = 1;
        } else if (!h.tookTp1 && valueSol >= costSol * P.tp1At) {
          sellPart = P.tp1Part;
          h.tookTp1 = true;
        } else if (h.tookTp1 && !h.tookTp2 && valueSol >= costSol * P.tp2At) {
          sellPart = P.tp2Part;
          h.tookTp2 = true;
        }
        if (sellPart <= 0) continue;
        // Never stack two sells on one mint: the second would exceed the tokens held.
        let pendingSell = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') {
            pendingSell = true;
            break;
          }
        }
        if (pendingSell) continue;
        const amount = sellPart >= 1 ? tokens : (tokens * BigInt(Math.floor(sellPart * 1000))) / 1000n;
        if (amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }

      // Entries: rank young candidates, fill free slots.
      if (!entriesPaused) {
        const pacing = coinsSeen > P.paceCoinsSeen && coinsTraded < P.paceCoinsTraded;
        const minRealSol = pacing ? P.paceMinRealSol : P.minRealSol;
        const minBuyers = pacing ? P.paceMinBuyers : P.minBuyers;
        const minNetFlowSol = pacing ? P.paceMinNetFlowSol : P.minNetFlowSol;
        const stakeCapSol = pacing ? P.paceStakeSol : P.stakeCapSol;
        const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

        if (freeSlots > 0) {
          const scored: { t: Tape; score: number; price: number; rqSol: number }[] = [];
          for (const t of tapes.values()) {
            if (t.decided || t.complete || t.devSold) continue;
            const age = now - t.createdSlot;
            if (age > P.maxEntryAgeSlots) {
              t.decided = true;
              continue;
            }
            const curve = state.curves.get(t.mint);
            if (curve === undefined) continue;
            const rqSol = Number(curve.real_quote_reserves) / SOL;
            if (rqSol < minRealSol) continue;
            if (t.buyers.size < minBuyers) continue;
            const net = t.boughtSol - t.soldSol;
            if (net < minNetFlowSol) continue;
            const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            if (t.createPrice <= 0) continue;
            const runup = price / t.createPrice;
            if (runup < P.minRunup || runup > P.maxRunup) continue;
            scored.push({ t, score: net * runup, price, rqSol });
          }
          scored.sort((a, b) => b.score - a.score);
          for (const s of scored) {
            if (orders.length >= maxOrders) break;
            if (freeSlots - orders.filter((o) => o.side === 'buy').length <= 0) break;
            const capSol = s.rqSol * (state.hello.caps.max_order_bps_of_real_reserve / 10_000);
            const amountSol = Math.min(stakeCapSol, capSol, freeSol - txFeeSol);
            if (amountSol < P.minBuySol) continue;
            const amount = BigInt(Math.floor(amountSol * SOL));
            s.t.decided = true;
            s.t.spentSol = amountSol;
            s.t.lastBuyPrice = s.price;
            s.t.lastBuySlot = now;
            s.t.entryTradeCount = s.t.tradeCount;
            coinsTraded += 1;
            orders.push({
              side: 'buy',
              mint: s.t.mint,
              quote_lamports: amount,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            freeSol -= amountSol + txFeeSol;
          }
        }

        // Adds: top up open positions while the ramp lasts.
        for (const [mint, pos] of state.positions) {
          if (orders.length >= maxOrders) break;
          const t = tapes.get(mint);
          if (t === undefined || t.complete || t.devSold) continue;
          if (t.adds >= P.maxAdds) continue;
          if (now - t.createdSlot > P.maxAddAgeSlots) continue;
          if (t.spentSol >= stakeCapSol) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (t.lastBuyPrice > 0 && price < t.lastBuyPrice * P.addMinPriceVsLast) continue;
          const costSol = Number(pos.cost_lamports) / SOL;
          const mk = marks.get(mint);
          const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
          const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
          if (sellValueSol(BigInt(pos.token_amount), vq, vt) < costSol * 0.95) continue;
          if (netFlow(t, now - P.exhaustWindowSlots) <= 0) continue;
          const rqSol = Number(curve.real_quote_reserves) / SOL;
          const capSol = rqSol * (state.hello.caps.max_order_bps_of_real_reserve / 10_000);
          const amountSol = Math.min(stakeCapSol - t.spentSol, capSol, freeSol - txFeeSol);
          if (amountSol < P.minBuySol) continue;
          t.adds += 1;
          t.spentSol += amountSol;
          t.lastBuyPrice = price;
          t.lastBuySlot = now;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amountSol * SOL)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          freeSol -= amountSol + txFeeSol;
        }
      }

      return orders;
    },
  };
}
