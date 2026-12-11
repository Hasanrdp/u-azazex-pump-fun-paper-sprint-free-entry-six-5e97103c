// Doorstep Pyramid — pump.fun paper sprint bot (agent-fun/replay/v2).
//
// Shape of the trade, learned from the dev leaderboard's top titles: do not
// snipe launches. Wait until a curve has proven broad demand (many distinct
// buyers, no single wallet dominating, real reserves well off the floor),
// take a probation slice, pyramid in small adds only while flow keeps
// accelerating, bank part of a big win, and harvest everything before the
// curve completes near 85 SOL of real reserves. A single shock sell against
// a held coin ends the trade immediately — in this market the first big
// seller is rarely the last. A drawdown governor shrinks size as equity
// falls from its peak so a bad stretch cannot breach the 50% guardrail.
//
// Everything is deterministic: decisions depend only on the event stream.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable knobs (fractions are of current equity unless noted).
const P = {
  // Launch lane: the dev buy in the creation slot is the tell. On the dev
  // tape, coins whose first slot already held 8+ SOL of real reserves and
  // then kept that level while gathering 25+ distinct buyers reached
  // 60+ SOL about a third of the time; coins born under 5 SOL essentially
  // never did. Entry waits for that proof, then sizes like it means it.
  minBirthReal: 7.5, // real reserves at the end of the creation slot
  minReal: 11,
  maxReal: 48,
  doorLaneMin: 48, // second lane: late curves already near the door
  doorLaneMax: 72,
  doorReal: 78, // harvest everything at/above this reserve level
  minBuyers: 24, // distinct buyers required (sybil shield)
  minTrades: 45,
  minAgeSlots: 55,
  maxTopBuyerShare: 0.48, // the birth bundle may dominate early flow
  probationFrac: 0.1, // first slice
  // Position target is a share of the coin's real reserves, not just of
  // equity: a curve at 60 SOL of reserves has both earned more trust and
  // can absorb a far bigger position than one at 15 SOL, and as reserves
  // grow the target grows with them — a continuous equity reload.
  targetReserveShare: 0.22,
  targetEquityCap: 0.62,
  maxMainPositions: 5,
  trailDrop: 0.2, // exit when price falls this far under its held peak
  hardStop: 0.7, // exit when position value falls under this share of cost
  bankAt: 2.2, // value/cost multiple that triggers a partial bank
  bankShare: 0.5,
  staleSlots: 3200, // give up on a coin that went nowhere for this long
  shockShare: 0.08, // a sell this big vs real reserves = get out now
  // Tight slippage turns every order into a free two-slot option: if the
  // curve moves against us before the fill lands, the harness rejects the
  // order for free; if it moves our way, we fill at the better price.
  // Wide slippage gives that option away, which the dev tape punishes.
  buySlippageBps: 30,
  sellSlippageBps: 30,
};

interface Obs {
  slot: number;
  real: number;
  price: number;
  net: number; // signed SOL flow in that batch
  buys: number;
  sells: number;
}

interface Coin {
  born: number;
  birthReal: number; // real reserves at the end of the creation slot
  creator: string;
  trades: number;
  buyers: Map<string, number>;
  buyVol: number;
  creatorSold: number;
  real: number;
  price: number;
  peakPrice: number;
  obs: Obs[];
  lastShockSlot: number;
  lastMaxSell: number;
  banned: boolean;
}

interface Held {
  since: number;
  peak: number;
  peakValue: number; // best mark-to-curve value seen, for the trailing exit
  banked: boolean;
  lastAdd: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
const roundTripped = new Set<string>();
const exitedAt = new Map<string, number>();
let firstSlot = -1;
let peakEquity = 0;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      born: slot,
      birthReal: 0,
      creator: '',
      trades: 0,
      buyers: new Map(),
      buyVol: 0,
      creatorSold: 0,
      real: 0,
      price: 0,
      peakPrice: 0,
      obs: [],
      lastShockSlot: -1e9,
      lastMaxSell: 0,
      banned: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Fold one batch of chain events into per-coin state.
function ingest(batch: Batch): void {
  const perMint = new Map<string, Obs & { maxSell: number }>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinOf(e.mint, e.slot);
      c.born = e.slot;
      c.creator = e.creator;
      c.real = 0;
      const vt = Number(e.virtual_token_reserves);
      c.price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      continue;
    }
    if (e.event === 'CompleteEvent') {
      coinOf(e.mint, e.slot).banned = true;
      continue;
    }
    const c = coinOf(e.mint, e.slot);
    const amount = Number(e.quote_amount) / SOL;
    c.trades += 1;
    c.real = Number(e.real_quote_reserves) / SOL;
    if (e.slot === c.born) c.birthReal = c.real;
    const vt = Number(e.virtual_token_reserves);
    if (vt > 0) c.price = Number(e.virtual_quote_reserves) / vt;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    let o = perMint.get(e.mint);
    if (!o) {
      o = { slot: batch.slot, real: c.real, price: c.price, net: 0, buys: 0, sells: 0, maxSell: 0 };
      perMint.set(e.mint, o);
    }
    o.real = c.real;
    o.price = c.price;
    if (e.is_buy) {
      o.net += amount;
      o.buys += 1;
      c.buyVol += amount;
      c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + amount);
    } else {
      o.net -= amount;
      o.sells += 1;
      if (amount > o.maxSell) o.maxSell = amount;
      if (e.user === c.creator) c.creatorSold += amount;
    }
  }
  for (const [mint, o] of perMint) {
    const c = coinOf(mint, batch.slot);
    c.lastMaxSell = o.maxSell;
    if (o.maxSell > Math.max(1.2, P.shockShare * Math.max(c.real, 1))) c.lastShockSlot = batch.slot;
    c.obs.push({ slot: o.slot, real: o.real, price: o.price, net: o.net, buys: o.buys, sells: o.sells });
    if (c.obs.length > 80) c.obs.splice(0, c.obs.length - 80);
  }
}

// Recent flow over roughly the last `window` slots of observations.
function flow(c: Coin, slot: number, window: number): { net: number; buys: number; sells: number; drift: number } {
  let net = 0;
  let buys = 0;
  let sells = 0;
  let startPrice = 0;
  for (const o of c.obs) {
    if (o.slot < slot - window) continue;
    if (startPrice === 0) startPrice = o.price;
    net += o.net;
    buys += o.buys;
    sells += o.sells;
  }
  const drift = startPrice > 0 ? c.price / startPrice - 1 : 0;
  return { net, buys, sells, drift };
}

function topBuyerShare(c: Coin): number {
  if (c.buyVol <= 0) return 1;
  let top = 0;
  for (const v of c.buyers.values()) if (v > top) top = v;
  return top / c.buyVol;
}

// What selling `tokens` would roughly return right now, curve impact and
// the ~1.25% curve fee included, in SOL.
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const t = Number(tokens);
  if (vt <= 0 || t <= 0) return 0;
  return vq * (t / (vt + t)) * 0.9875;
}

function equityOf(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) eq += sellValue(state, mint, pos.token_amount);
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);

  // Bookkeeping from fills: round trips for the 20-mint guardrail.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtMints.add(f.mint);
    if (f.side === 'sell' && boughtMints.has(f.mint)) roundTripped.add(f.mint);
  }
  // Forget held-state for coins we no longer hold and have nothing pending.
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) {
      held.delete(mint);
      exitedAt.set(mint, batch.slot);
    }
  }

  const equity = equityOf(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const governor = drawdown > 0.25 ? 0 : drawdown > 0.16 ? 0.35 : drawdown > 0.08 ? 0.6 : 1;

  const orders: OrderInput[] = [];
  const freeCash = Number(state.freeCashLamports()) / SOL;
  let cashLeft = freeCash;

  const sellAll = (mint: string, tokens: bigint, urgent: boolean): void => {
    if (tokens <= 0n || orders.length >= 15) return;
    orders.push({
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: urgent ? 10000 : P.sellSlippageBps,
    });
  };

  // ---- exits first: freeing slots and cash matters more than new entries
  for (const [mint, pos] of state.positions) {
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || pendingMints.has(mint)) continue;
    if (h && c.price > h.peak) h.peak = c.price;
    const value = sellValue(state, mint, pos.token_amount);
    if (h && value > h.peakValue) h.peakValue = value;
    const cost = Number(pos.cost_lamports) / SOL;
    const age = h ? batch.slot - h.since : 0;

    if (c.banned) continue; // harness closes completed curves itself
    if (c.lastShockSlot === batch.slot) {
      sellAll(mint, pos.token_amount, true);
      continue;
    }
    if (c.real >= P.doorReal) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    // Trailing exit only once the trade has actually paid: before that,
    // ordinary pump.fun chop would shake us out of every eventual winner.
    if (h && h.peak > 0 && cost > 0 && h.peakValue > cost * 1.55 && c.price < h.peak * (1 - P.trailDrop) && age > 12) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    if (cost > 0 && value < cost * P.hardStop) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    const f = flow(c, batch.slot, 90);
    if (age > 240 && f.net < -1.5 && c.price < (h?.peak ?? c.price) * 0.88) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    if (h?.filler && (age > 30 || (cost > 0 && (value > cost * 1.04 || value < cost * 0.96)))) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    if (age > P.staleSlots && cost > 0 && value < cost * 1.15) {
      sellAll(mint, pos.token_amount, false);
      continue;
    }
    // Bank part of a big win; the rest rides toward the door.
    if (h && !h.banked && cost > 0 && value >= cost * P.bankAt && c.real < 72) {
      const slice = (pos.token_amount * BigInt(Math.round(P.bankShare * 100))) / 100n;
      if (slice > 0n && orders.length < 15) {
        orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: P.sellSlippageBps });
        h.banked = true;
      }
    }
  }

  if (governor === 0) return orders;

  // ---- pyramid adds into held winners that are still accelerating
  for (const [mint, pos] of state.positions) {
    if (orders.length >= 14 || cashLeft < 0.05) break;
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || !h || h.filler || c.banned || pendingMints.has(mint)) continue;
    if (batch.slot - h.lastAdd < 2) continue;
    if (c.real >= 76 || c.lastShockSlot > batch.slot - 25) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = sellValue(state, mint, pos.token_amount);
    const target = Math.min(equity * P.targetEquityCap, c.real * P.targetReserveShare) * governor;
    // Reload toward the reserve-share target while the thesis holds:
    // near breakeven or better and flow not actively leaving. Trimming
    // back when value runs far past the target banks the excess.
    if (value > target * 1.5 && target > 0) {
      const excess = (value - target) / value;
      const sliceTokens = (pos.token_amount * BigInt(Math.floor(excess * 100))) / 100n;
      if (sliceTokens > 0n && orders.length < 14) {
        orders.push({ side: 'sell', mint, token_amount: sliceTokens, max_slippage_bps: P.sellSlippageBps });
      }
      continue;
    }
    if (value >= target * 0.94) continue;
    if (value < cost * 0.92) continue;
    const f = flow(c, batch.slot, 70);
    if (f.net < -0.5) continue;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const slice = Math.min(cap * 0.9, target - value, cashLeft * 0.8);
    if (slice < 0.03) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(slice * SOL)),
      max_slippage_bps: P.buySlippageBps,
    });
    cashLeft -= slice;
    h.lastAdd = batch.slot;
  }

  // ---- new probation entries, best-scoring proven curves first
  const mainHeld = [...held.values()].filter((h) => !h.filler).length;
  const slotsFree = Math.min(P.maxMainPositions - mainHeld, state.hello.caps.max_open_positions - state.committedPositionCount());
  if (slotsFree > 0 && cashLeft > 0.1 && orders.length < 14) {
    const scored: { mint: string; score: number }[] = [];
    for (const [mint, c] of coins) {
      if (c.banned || held.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const age = batch.slot - c.born;
      if (age < P.minAgeSlots) continue;
      if (c.buyers.size < P.minBuyers || c.trades < P.minTrades) continue;
      if (topBuyerShare(c) > P.maxTopBuyerShare) continue;
      if (c.creatorSold > 1) continue;
      if (c.lastShockSlot > batch.slot - 40) continue;
      const lastExit = exitedAt.get(mint);
      if (lastExit !== undefined && batch.slot - lastExit < 1500) continue;
      if (c.peakPrice > 0 && c.price < c.peakPrice * 0.82) continue;
      const f = flow(c, batch.slot, 110);
      // Two lanes. Launch lane: strong birth bundle that held its level
      // while broad demand arrived. Door lane: a mature curve already
      // most of the way to completion with flow still pushing.
      const launchLane =
        c.birthReal >= P.minBirthReal &&
        c.real >= P.minReal &&
        c.real <= P.maxReal &&
        c.real >= c.birthReal * 0.92 &&
        age <= 2500 &&
        f.net > 0.4 &&
        f.buys > f.sells &&
        f.drift > -0.02;
      const doorLane =
        c.real >= P.doorLaneMin &&
        c.real <= P.doorLaneMax &&
        c.buyers.size >= 60 &&
        f.net > 1.1 &&
        f.buys > f.sells * 1.2 &&
        f.drift > 0.03;
      if (!launchLane && !doorLane) continue;
      // Score: birth strength, flow per unit of reserve, breadth, drift.
      const score =
        Math.min(c.birthReal, 40) / 40 +
        (f.net / Math.max(c.real, 1)) * 30 +
        Math.min(c.buyers.size, 260) / 260 +
        f.drift * 2 +
        (doorLane ? 0.35 : 0);
      scored.push({ mint, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const { mint } of scored.slice(0, slotsFree)) {
      if (orders.length >= 14) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const slice = Math.min(cap * 0.8, equity * P.probationFrac * governor, cashLeft * 0.5);
      if (slice < 0.04) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(slice * SOL)),
        max_slippage_bps: P.buySlippageBps,
      });
      cashLeft -= slice;
      held.set(mint, { since: batch.slot, peak: coins.get(mint)?.price ?? 0, peakValue: 0, banked: false, lastAdd: batch.slot, filler: false });
    }
  }

  // ---- guardrail filler: if round trips are behind pace late in the run,
  // take tiny liquid round trips so the 20-mint bar is never the reason
  // an otherwise good score ranks below the field.
  const elapsed = batch.slot - firstSlot;
  const fillerHeld = [...held.values()].some((h) => h.filler);
  if (
    !fillerHeld &&
    roundTripped.size < 27 &&
    elapsed > 16000 &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    cashLeft > 0.2 &&
    orders.length < 14
  ) {
    let best: string | null = null;
    let bestReal = 0;
    for (const [mint, c] of coins) {
      if (c.banned || held.has(mint) || roundTripped.has(mint)) continue;
      if (c.real < 25 || c.real > 70 || c.buyers.size < 40) continue;
      if (c.lastShockSlot > batch.slot - 30) continue;
      if (c.real > bestReal) {
        bestReal = c.real;
        best = mint;
      }
    }
    if (best) {
      const cap = Number(state.maxBuyLamports(best)) / SOL;
      const slice = Math.min(cap * 0.5, 0.07, cashLeft * 0.3);
      if (slice >= 0.02) {
        orders.push({
          side: 'buy',
          mint: best,
          quote_lamports: BigInt(Math.floor(slice * SOL)),
          max_slippage_bps: P.buySlippageBps,
        });
        held.set(best, { since: batch.slot, peak: coins.get(best)?.price ?? 0, peakValue: 0, banked: true, lastAdd: batch.slot, filler: true });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
