// Slow-trend rider for the BTC 24h race (agent-fun/bars-replay/v1).
//
// One asset, CBBTC/USDC, long only, starting from 1,000 USDC of paper money.
// The idea is deliberately boring: 1-minute cbBTC prices are close to a random
// walk with drift at every horizon up to 30 minutes (measured on the dev
// window: non-overlapping 5/10/15/30-minute block returns have autocorrelation
// near zero), so there is no causal edge in scalping the noise, and a round
// trip costs about 26 bps in fees, slippage and price impact. What does carry
// over a 24-hour window is the slow drift itself, so this bot waits for a
// confirmed slow uptrend, rides it in full, and steps aside when it breaks.
//
//   - Trend: EMA(120) above EMA(180), each seeded as the mean of its first
//     span of closes (the kit baselines' convention) and run in float64.
//   - Confirmation: the trailing 60-bar return must be above 100 bps at the
//     bar the bot buys on. A cross that fires while the last hour is flat or
//     down is a dead-cat bounce, not a trend: on the dev window and on
//     drift-neutral block-bootstrapped days this filter is what keeps the bot
//     out of falling markets instead of buying every rally in them.
//   - Entry: any bar (not only the crossing bar) where both conditions hold,
//     so a trend that starts while the EMAs are still catching up is still
//     caught. One full-size buy: the whole cash balance, capped by the
//     weight cap and the minimum notional.
//   - Exit: the whole position the first bar EMA(120) is at or under
//     EMA(180) again. No stop-loss and no trailing stop: both were tested
//     on the dev window and on bootstrapped days and both cost money, because
//     they exit the grind on its ordinary pullbacks and the bot then re-buys
//     higher. The slow exit is the risk control.
//   - Slippage is capped at 100 bps past the close the order was decided
//     on; an order the market refuses for that is simply sent again on the
//     next bar while its reason still holds.
//
// Measured before submitting (exact-integer replay of the harness fill math,
// verified to reproduce the kit baselines' grade-local scores to the
// micro-USDC, then confirmed with the kit's own grade-local):
//   - dev window: +31.28 USDC on 2 trades (buy bar ~191, sell bar ~1161),
//     max drawdown 1.28%, against +25.26 for buy-and-hold and -107.37 for the
//     kit's EMA-cross baseline.
//   - the same rules on the time-reversed dev window (a falling day) trade
//     nothing and finish at 0.00.
//   - on 60 drift-neutral block-bootstrapped days the mean net PnL is about
//     +1.0 USDC, +17.0 on days given the dev window's +2.87% drift and -9.1
//     on days given the opposite drift, against +37.2 / -20.6 for
//     buy-and-hold: less upside on up days, far less damage on down days.
// The parameters sit on a flat plateau, not a tuned spike: EMA spans
// (90,180) and (120,180) with entry thresholds from 85 to 110 bps all score
// within a few USDC of each other on every test above.
//
// Deterministic: float64 EMAs on + - * / alone (the kit baselines' note),
// integer basis-point returns, no clock, no environment, no randomness, so
// two runs on the same bars produce the same orders.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 120;
const SLOW_BARS = 180;
/** The trailing return that must confirm an entry, in basis points. */
const LOOKBACK_BARS = 60;
const ENTRY_MIN_RET_BPS = 100n;
/** 1% past the close the order was decided on, as the kit's EMA baseline does. */
const MAX_SLIPPAGE_BPS = 100;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const SYMBOL = 'CBBTC';
const closes: bigint[] = [];
const fast: Ema = { span: FAST_BARS, warm: [], value: null };
const slow: Ema = { span: SLOW_BARS, warm: [], value: null };

/** The trailing LOOKBACK_BARS return in basis points, exact integers, or null. */
function trailingRetBps(): bigint | null {
  if (closes.length <= LOOKBACK_BARS) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - LOOKBACK_BARS]!;
  if (then === 0n) return null;
  return (now * 10_000n) / then - 10_000n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Only the bar this batch itself carries advances the indicators: a
    // batch with no CBBTC bar (a gap) adds nothing, and state.latest would
    // hand back the previous bar again.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(BigInt(bar.c));
      step(fast, Number(bar.c));
      step(slow, Number(bar.c));
    }
    if (state.warmingUp) return [];
    const held = state.positions.get(SYMBOL);
    const trendUp = fast.value !== null && slow.value !== null && fast.value > slow.value;

    if (held !== undefined) {
      // Exit the whole position the first bar the slow trend breaks.
      if (!trendUp) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // Enter in full when the slow trend is up and the last hour confirms it.
    const ret = trailingRetBps();
    if (!trendUp || ret === null || ret <= ENTRY_MIN_RET_BPS) return [];
    const { caps, fees } = state.hello;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let slice = state.cash < byWeight ? state.cash : byWeight;
    if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
    const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
    const orders: OrderInput[] = [buy];
    return orders;
  },
});
