// Pump.fun 6H paper sprint bot (agent-fun/replay/v2), Dec 17 edition.
//
// Design notes, from offline simulation on the dev window plus the
// previous edition's lesson (a bigger, looser bot made +0.96 SOL on dev
// but lost on every rebuilt stress copy, median about -2.95 SOL):
//
//  * Demand must be broad and still arriving: the real reserve already
//    sits at 20-38 SOL and at least 35 first-time buyers showed up in
//    the last 100 slots.  One wallet painting a curve does not qualify.
//  * The creator must not have sold yet, cumulative buy volume must
//    dominate sell volume by 1.5x, and the reserve must still be within
//    10% of its peak -- buying a coin that is already being exited is
//    how the generic momentum version bled.
//  * Size is half the harness cap (0.5% of real reserve) with one
//    immediate second tranche of the same size, so a full position is
//    about 1% of reserve: half the previous edition's exposure.  The
//    right tail is kept by harvesting only a quarter of the position
//    per +40% price step instead of half per +30%.
//  * Exits: hard stop at 92% of cost, a 240-slot time stop for coins
//    that have not moved, a stall exit, and a 6000-slot maximum hold.
//  * A cheap probe sleeve (0.012 SOL, flipped after 50 slots unless it
//    is already up 15%) keeps the 20-coin round-trip guardrail fed in
//    a 6-hour final window without holding junk positions.
//
// The hello message fixes the caps; every batch is answered with a
// deterministic list of orders decided from that batch's slot and the
// events seen so far.  No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, Order } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Main entry filter.
const REAL_MIN = 20 * SOL;
const REAL_MAX = 38 * SOL;
const AGE_MIN = 5;
const AGE_MAX = 1500;
const BUYERS_MIN = 12;
const TRADES_MIN = 15;
const FRESH_WINDOW = 100;        // slots
const FRESH_BUYERS_MIN = 35;     // first-time buyers inside the window
const BUY_DOMINANCE = 1.5;       // buy volume vs sell volume
const PEAK_KEEP = 0.9;           // reserve still near its peak

// Sizing: half the 1%-of-reserve harness cap, twice at most.
const CAP_SHARE = 0.5;
const FIRST_EQUITY_FRAC = 0.025;
const BURST_EQUITY_FRAC = 0.02;
const ORDER_MIN = 0.015 * SOL;

// Exits, marked net of the sell fee.
const STOP_RATIO = 0.92;
const TIME_STOP = 240;
const TIME_STOP_RATIO = 1.03;
const STALL_SLOTS = 500;
const STALL_RATIO = 1.08;
const HOLD_MAX = 6000;
const GRADUATION_REAL = 80 * SOL;
const HARVEST_STEP = 1.4;        // bank a quarter every +40%
const HARVEST_FRAC = 0.25;

// Probe sleeve for the round-trip guardrail.
const PROBE_AFTER = 10000;       // elapsed slots before probes may fire
const PROBE_GOAL = 26;           // round-tripped + held coins wanted
const PROBE_REAL_MIN = 3 * SOL;
const PROBE_FRESH_MIN = 20;
const PROBE_SIZE = 0.012 * SOL;
const PROBE_FLIP_AGE = 50;       // sell again quickly ...
const PROBE_KEEP_RATIO = 1.15;   // ... unless it is already running

const BUY_SLIP_BPS = 3000;
const SELL_SLIP_BPS = 6000;
const SELL_FEE_KEEP = 0.9875;    // about 125 bps protocol + creator

interface CoinInfo {
  born: number;
  creator: string;
  buyers: Set<string>;
  firstSeen: number[];           // slot each buyer first appeared
  trades: number;
  lastTrade: number;
  buyVol: number;                // SOL
  sellVol: number;               // SOL
  creatorSold: boolean;
  peakReal: number;              // lamports
}

interface Holding {
  since: number;
  burstPending: boolean;
  probe: boolean;
  harvestMark: number;           // price at last harvest (or entry)
}

const coins = new Map<string, CoinInfo>();
const holdings = new Map<string, Holding>();
const everBought = new Set<string>();
const failedBuys = new Map<string, number>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function curvePrice(curve: Curve): number {
  const vt = Number(curve.virtual_token_reserves);
  return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
}

function sellValue(curve: Curve, tokens: bigint): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  return (vq - (vq * vt) / (vt + t)) * SELL_FEE_KEEP;
}

function totalEquity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) total += sellValue(curve, pos.token_amount);
  }
  return total;
}

function freshBuyers(coin: CoinInfo, slot: number): number {
  let n = 0;
  for (let i = coin.firstSeen.length - 1; i >= 0; i--) {
    if (coin.firstSeen[i] <= slot - FRESH_WINDOW) break;
    n += 1;
  }
  return n;
}

function absorb(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy' && !fill.client_id.startsWith('_')) {
        const n = (failedBuys.get(fill.mint) ?? 0) + 1;
        failedBuys.set(fill.mint, n);
        if (n < 3) {
          everBought.delete(fill.mint);
          holdings.delete(fill.mint);
        }
      }
      continue;
    }
    if (fill.side === 'sell' && Number(fill.quote_lamports) > 0) {
      roundTripped.add(fill.mint);
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          born: e.slot, creator: e.creator, buyers: new Set(),
          firstSeen: [], trades: 0, lastTrade: e.slot, buyVol: 0,
          sellVol: 0, creatorSold: false, peakReal: 0,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = {
        born: e.slot, creator: e.creator, buyers: new Set(),
        firstSeen: [], trades: 0, lastTrade: e.slot, buyVol: 0,
        sellVol: 0, creatorSold: false, peakReal: 0,
      };
      coins.set(e.mint, coin);
    }
    if (!coin.creator) coin.creator = e.creator;
    coin.trades += 1;
    coin.lastTrade = e.slot;
    const real = Number(e.real_quote_reserves);
    if (real > coin.peakReal) coin.peakReal = real;
    const sol = Number(e.sol_amount) / SOL;
    if (e.is_buy) {
      coin.buyVol += sol;
      if (!coin.buyers.has(e.user)) {
        coin.buyers.add(e.user);
        coin.firstSeen.push(e.slot);
      }
    } else {
      coin.sellVol += sol;
      if (e.user === coin.creator) coin.creatorSold = true;
    }
  }
}

// Returns a ranking score when the coin qualifies, else null.
function qualifies(
  state: BotState, mint: string, slot: number, probe: boolean,
): number | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete) return null;
  if (slot - coin.lastTrade > 40) return null;
  const real = Number(curve.real_quote_reserves);
  if (real > REAL_MAX) return null;
  if (coin.buyers.size < BUYERS_MIN || coin.trades < TRADES_MIN) return null;
  if (coin.creatorSold) return null;
  if (coin.buyVol < BUY_DOMINANCE * (coin.sellVol + 0.1)) return null;
  const fresh = freshBuyers(coin, slot);
  if (probe) {
    if (real < PROBE_REAL_MIN || fresh < PROBE_FRESH_MIN) return null;
  } else {
    const age = slot - coin.born;
    if (age < AGE_MIN || age > AGE_MAX) return null;
    if (real < REAL_MIN || fresh < FRESH_BUYERS_MIN) return null;
    if (coin.peakReal > 0 && real < coin.peakReal * PEAK_KEEP) return null;
  }
  return fresh * Math.sqrt(real / SOL);
}

function decide(state: BotState, batch: Batch): Order[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  absorb(batch);
  const caps = state.hello.caps;
  const txFee = Number(state.txFeeLamports());
  let free = Number(state.freeCashLamports());
  const equity = totalEquity(state);
  const orders: Order[] = [];
  const busy = new Set<string>();
  for (const pending of state.pending.values()) busy.add(pending.order.mint);
  const room = () => orders.length < caps.max_orders_per_batch;
  const heldMints = () => [...state.positions.keys()].sort();

  // 1. Full exits first: they free position slots and cash.
  for (const mint of heldMints()) {
    if (busy.has(mint) || !room()) continue;
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || pos.cost_lamports <= 0n) continue;
    let holding = holdings.get(mint);
    if (!holding) {
      holding = {
        since: slot, burstPending: false, probe: false,
        harvestMark: curvePrice(curve),
      };
      holdings.set(mint, holding);
    }
    const ratio = sellValue(curve, pos.token_amount) / Number(pos.cost_lamports);
    const coin = coins.get(mint);
    const age = slot - holding.since;
    const probeFlip = holding.probe && age >= PROBE_FLIP_AGE
      && ratio < PROBE_KEEP_RATIO;
    const exit = probeFlip
      || curve.complete
      || Number(curve.real_quote_reserves) >= GRADUATION_REAL
      || ratio <= STOP_RATIO
      || (age >= TIME_STOP && ratio < TIME_STOP_RATIO)
      || (coin !== undefined && slot - coin.lastTrade >= STALL_SLOTS
        && ratio >= STALL_RATIO)
      || age >= HOLD_MAX;
    if (exit) {
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIP_BPS,
      });
      busy.add(mint);
      free -= txFee;
    }
  }

  // 2. Harvest a quarter of a runner on each +40% price step.
  for (const mint of heldMints()) {
    if (busy.has(mint) || !room()) continue;
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    const holding = holdings.get(mint);
    if (!curve || !holding || holding.probe || curve.complete) continue;
    const price = curvePrice(curve);
    if (holding.harvestMark <= 0 || price < holding.harvestMark * HARVEST_STEP) {
      continue;
    }
    const tokens = BigInt(Math.floor(Number(pos.token_amount) * HARVEST_FRAC));
    if (tokens <= 0n) continue;
    orders.push({
      side: 'sell', mint, token_amount: tokens,
      max_slippage_bps: SELL_SLIP_BPS,
    });
    holding.harvestMark = price;
    busy.add(mint);
    free -= txFee;
  }

  // 3. One immediate second tranche for each fresh main position.
  for (const mint of heldMints()) {
    if (busy.has(mint) || !room()) continue;
    const curve = state.curves.get(mint);
    const holding = holdings.get(mint);
    if (!curve || !holding || !holding.burstPending || curve.complete) continue;
    const amount = Math.min(
      Math.floor(Number(state.maxBuyLamports(mint)) * CAP_SHARE),
      Math.floor(equity * BURST_EQUITY_FRAC),
    );
    holding.burstPending = false;
    if (amount < ORDER_MIN || free < amount + txFee) continue;
    orders.push({
      side: 'buy', mint, quote_lamports: BigInt(amount),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    busy.add(mint);
    free -= amount + txFee;
  }

  // 4. New entries, best score first, probes only when behind pace.
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  const elapsed = slot - firstSlot;
  const pace = roundTripped.size + state.positions.size;
  const probesWanted = elapsed >= PROBE_AFTER && pace < PROBE_GOAL;
  // Late in the window, guardrail insurance outranks keeping three
  // slots free for main entries: a probe may take the fourth slot.
  const probeSlotFloor = elapsed >= 60000 && pace < 20 ? 2 : 3;
  if (slotsFree > 0 && room()) {
    const ranked: Array<[number, string, boolean]> = [];
    for (const mint of coins.keys()) {
      if (everBought.has(mint) || state.positions.has(mint) || busy.has(mint)) {
        continue;
      }
      const main = qualifies(state, mint, slot, false);
      if (main !== null) {
        ranked.push([main, mint, false]);
      } else if (probesWanted && slotsFree >= probeSlotFloor) {
        const probe = qualifies(state, mint, slot, true);
        if (probe !== null) ranked.push([probe / 10, mint, true]);
      }
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint, probe] of ranked) {
      if (slotsFree <= 0 || !room()) break;
      if (probe && slotsFree < probeSlotFloor) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = probe
        ? Math.min(cap, PROBE_SIZE)
        : Math.min(Math.floor(cap * CAP_SHARE), Math.floor(equity * FIRST_EQUITY_FRAC));
      if (amount < (probe ? SOL / 100 : ORDER_MIN) || free < amount + txFee) {
        continue;
      }
      orders.push({
        side: 'buy', mint, quote_lamports: BigInt(amount),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      everBought.add(mint);
      holdings.set(mint, {
        since: slot, burstPending: !probe, probe,
        harvestMark: curvePrice(state.curves.get(mint)!),
      });
      busy.add(mint);
      free -= amount + txFee;
      slotsFree -= 1;
    }
  }

  return orders;
}

await runBot({ onBatch: decide });
