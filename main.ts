// BTC race bot — btc-race-24h-20261130-0200
//
// A causal 24-hour trend rider for CBBTC/USDC on 1-minute bars. It opens a
// position on the very first tradable batch, then rides multi-hour trends
// with 2-hour momentum and a slow 4-hour EMA, adding only on confirmed
// momentum or on a dip inside an intact uptrend, and it gets out fast when
// the trend breaks. No lookahead: every signal uses only bars seen so far,
// no clock, no randomness, no environment.
//
// The hello message carries the universe, the capital and the caps; each
// batch carries one bar that closed at its minute plus the fills of the
// orders decided on the previous batch. Orders decided on a batch fill at
// the next bar's open, so every decision is made on the latest close and
// pays the next open plus fees, slippage and pool impact.
//
// Design, in plain words:
//   - Open: on the first tradable batch (after any warm-up) buy 50% of
//     equity unconditionally. The race is 24 hours; sitting in cash while
//     waiting for a signal wastes the window.
//   - Trend arm: a 2-hour momentum (close vs the close 120 bars ago) and a
//     4-hour EMA (EMA240) of closes. Flat again after an exit, re-enter
//     with 50% only when 2h momentum is positive (> +0.2%) and the close is
//     above EMA240, and only after a 60-bar cooldown so a whipsaw exit is
//     not chased straight back in.
//   - Scale-in: while holding, add 25% of equity (up to 100% total) when
//     2h momentum is strong (> +0.6%) or when the price has dipped 1.2%
//     below the 240-bar high while still above EMA240. Adds are spaced at
//     least 30 bars apart and never smaller than $25, so a fill is always
//     worth far more than its round-trip cost.
//   - Exits, per lot: take profit at +3% from the lot's entry, trailing
//     stop at -1.5% from the lot's peak close. Whole-position exit when
//     2h momentum turns below -0.5% or the close breaks 1% below EMA240:
//     a falling window is not ridden to the bottom.
//   - Costs: every fill pays 4 bps fee + 2 bps modelled slippage + pool
//     impact, so tranches are $250-$500 rather than full size, and the
//     trade count stays low (about a dozen fills on the dev window).
//
// All arithmetic is bigint. Prices are integers at price scale 5, quantities
// at qty scale 8, quote amounts in micro-USDC. The EMA is kept scaled by
// 1,000,000 so its update stays exact integer math.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 300;
// Quote units per USDC (6 decimals) and the EMA fixed-point scale.
const USDC = 1_000_000n;
const SCALE = 1_000_000n;

// --- strategy knobs (all in whole-number units where noted) ---
const OPEN_PCT = 50n; // opening tranche, % of equity
const ADD_PCT = 25n; // scale-in tranche, % of equity
const MIN_ADD = 25n * USDC; // never add less than $25
const MOM_WIN = 120; // momentum lookback, bars (2 hours)
// Momentum thresholds in tenths of a basis point (1 unit = 0.001%):
// MOM_BUY 200 = +0.2%, MOM_ADD 600 = +0.6%, MOM_EXIT -500 = -0.5%.
// Tenths keep the integer comparison exact at the boundary: with plain
// basis points, a -0.501% return truncates to -50 bps and a "< -50" test
// wrongly misses it.
const MOM_BUY_BPS = 200n; // +0.2% 2h return to enter / add
const MOM_ADD_BPS = 600n; // +0.6% 2h return for a momentum add
const MOM_EXIT_BPS = -500n; // -0.5% 2h return exits everything
const EMA_LEN = 240n; // slow trend, bars (4 hours)
const FLIP_DOWN_NUM = 99n; // exit all when close < EMA240 * 99/100
const DIP_NUM = 988n; // dip add when close <= 240-bar high * 988/1000
const TP_NUM = 103n; // per-lot take profit: entry * 103/100
const TRAIL_NUM = 985n; // per-lot trailing stop: peak * 985/1000
const ADD_GAP = 30; // bars between scale-ins
const COOL_BARS = 60; // bars after any exit before a new entry

interface Lot {
  qty: bigint;
  entry: bigint; // fill price, price-scale units
  peak: bigint; // highest close seen since entry, price-scale units
  selling: boolean; // a sell order for this lot is awaiting its fill
}

const closes: bigint[] = [];
let emaSlow: bigint | null = null; // EMA240, scaled by SCALE
let opened = false;
let lastAddBar = -1_000_000;
let lastExitBar = -1_000_000;
let buySeq = 0;
let sellSeq = 0;
const lots: Lot[] = [];
// Buys sent but not yet filled, keyed by the client id we assigned.
const pendingBuys = new Map<string, bigint>();

function updateSlowEma(close: bigint): void {
  // ema <- ema + (close - ema) * 2 / (len + 1), all in scaled integers.
  // The division rounds to nearest (not toward zero) so the integer EMA
  // tracks the exact EMA instead of lagging it a little more on every bar.
  const scaled = close * SCALE;
  if (emaSlow === null) {
    emaSlow = scaled;
    return;
  }
  const lenPlus1 = EMA_LEN + 1n;
  const num = (scaled - emaSlow) * 2n;
  const half = lenPlus1 / 2n;
  const adj = num >= 0n ? half : -half;
  emaSlow = emaSlow + (num + adj) / lenPlus1;
}

function closeAboveSlowEma(close: bigint): boolean {
  return emaSlow !== null && close * SCALE > emaSlow;
}

function closeBelowSlowEmaBy1Pct(close: bigint): boolean {
  // close * 100 < ema * 99  <=>  close < ema * 0.99
  return emaSlow !== null && close * SCALE * 100n < emaSlow * FLIP_DOWN_NUM;
}

function momentumBps(close: bigint): bigint | null {
  if (closes.length <= MOM_WIN) return null;
  const old = closes[closes.length - 1 - MOM_WIN];
  if (old === 0n) return null;
  return ((close - old) * 100_000n) / old;
}

function high240(): bigint {
  let hi = 0n;
  const start = closes.length > 240 ? closes.length - 240 : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

function positionValue(state: BarsState, close: bigint): bigint {
  const held = state.positions.get(SYMBOL);
  if (held === undefined) return 0n;
  return state.value(SYMBOL, held.qty, close);
}

function wholeUsdc(amount: bigint): bigint {
  return (amount / USDC) * USDC;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Fold in the fills of the orders decided on the previous batch.
    //    A filled buy becomes a lot; a filled sell removes its lot; a
    //    rejected sell frees its lot to be sold again.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        const notional = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (notional !== undefined) {
          const price = BigInt(fill.price);
          lots.push({ qty: BigInt(fill.qty), entry: price, peak: price, selling: false });
        }
      } else if (fill.side === 'buy') {
        pendingBuys.delete(fill.client_id);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        const idx = lots.findIndex((l) => l.selling && l.qty === BigInt(fill.qty));
        if (idx >= 0) lots.splice(idx, 1);
      } else if (fill.side === 'sell') {
        const lot = lots.find((l) => l.selling && l.qty === BigInt(fill.qty));
        if (lot !== undefined) lot.selling = false;
      }
    }

    // 2. Update indicators from this batch's bar. A batch may carry no
    //    CBBTC bar (a minute with no sample); then there is nothing to
    //    decide on and no order is sent.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    updateSlowEma(close);
    for (const lot of lots) if (close > lot.peak) lot.peak = close;

    // 3. Warm-up batches build history only: orders decided on them are
    //    rejected, so wait for the first tradable batch.
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const equity = state.equity;
    const cash = state.cash;
    const mom = momentumBps(close);
    const posVal = positionValue(state, close);

    // 4. Exits. Per-lot take-profit / trailing stop first; a broken trend
    //    (2h momentum collapse or a 1% break below the slow EMA) sells
    //    every lot that is not already being sold.
    const trendBroken =
      (mom !== null && mom < MOM_EXIT_BPS) || closeBelowSlowEmaBy1Pct(close);
    let soldAny = false;
    for (const lot of lots) {
      if (lot.selling) continue;
      const takeProfit = close * 100n >= lot.entry * TP_NUM;
      const stoppedOut = close * 1000n <= lot.peak * TRAIL_NUM;
      if (takeProfit || stoppedOut || trendBroken) {
        lot.selling = true;
        soldAny = true;
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: lot.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `s${++sellSeq}`,
        });
      }
    }
    if (soldAny) lastExitBar = state.seq;

    // How much of the position remains after this batch's sells.
    const sellingVal = lots
      .filter((l) => l.selling)
      .reduce((sum, l) => sum + state.value(SYMBOL, l.qty, close), 0n);
    const holdingAfter = posVal - sellingVal;

    // 5. Entries. The opening tranche goes on the first tradable batch,
    //    unconditionally: being invested from bar 0 is the point. Later
    //    entries wait out the post-exit cooldown and need a positive 2h
    //    momentum with the close above the slow EMA.
    const sinceExit = state.seq - lastExitBar;
    const sinceAdd = state.seq - lastAddBar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (!opened) {
      const notional = wholeUsdc((equity * OPEN_PCT) / 100n);
      if (notional >= minNotional && notional <= cash) {
        buySeq++;
        pendingBuys.set(`b${buySeq}`, notional);
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `b${buySeq}`,
        });
        opened = true;
        lastAddBar = state.seq;
      }
      return orders;
    }

    if (sinceExit < COOL_BARS || sinceAdd < ADD_GAP) return orders;

    const bull = mom !== null && mom > MOM_BUY_BPS && closeAboveSlowEma(close);
    if (holdingAfter === 0n) {
      if (bull) {
        const notional = wholeUsdc((equity * OPEN_PCT) / 100n);
        if (notional >= minNotional && notional <= cash) {
          buySeq++;
          pendingBuys.set(`b${buySeq}`, notional);
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `b${buySeq}`,
          });
          lastAddBar = state.seq;
        }
      }
      return orders;
    }

    // 6. Scale-in while holding: a strong 2h momentum, or a dip of 1.2%
    //    below the 240-bar high while the close is still above the slow
    //    EMA. Either way the tranche is 25% of equity and the total
    //    position never passes 100% of equity.
    const room = equity - holdingAfter;
    if (room <= 0n) return orders;
    const strongMom = mom !== null && mom > MOM_ADD_BPS;
    const dip = close * 1000n <= high240() * DIP_NUM && closeAboveSlowEma(close);
    if (strongMom || dip) {
      let notional = wholeUsdc((equity * ADD_PCT) / 100n);
      if (notional > room) notional = wholeUsdc(room);
      if (notional > cash) notional = wholeUsdc(cash);
      if (notional >= MIN_ADD && notional >= minNotional) {
        buySeq++;
        pendingBuys.set(`b${buySeq}`, notional);
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `b${buySeq}`,
        });
        lastAddBar = state.seq;
      }
    }
    return orders;
  },

  onDone(state: BarsState) {
    console.error(
      `done: equity=${state.equity} cash=${state.cash} lots=${lots.length} bars=${closes.length}`,
    );
  },
});
