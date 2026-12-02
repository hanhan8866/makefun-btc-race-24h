// BTC 24h race bot: slow trailing-return momentum, long only.
//
// Why this shape: on the 24h dev window (cbBTC +2.87% over the window,
// max drawdown 1.94%, median |1-min return| 3 bps) every fast signal
// loses money — EMA-cross -107, ADX-momentum -40, RSI-Bollinger -15 —
// because a round trip costs ~26 bps in fee, slippage and impact while
// 1-minute noise is ~3 bps. The only things that made money were the
// slow ones: buy-and-hold +25.26 and the 24-bar momentum baseline
// +29.67, each a single trade. So this bot rides the trend and trades
// rarely: it buys the full position when the 24-bar trailing return is
// above +0.4% and sells it all when it falls below -0.4%, re-checking
// every 12 bars. No slicing: unlike the 4h race this one has no
// minimum-trades rule (the guardrail is just >= 1 trade), and splitting
// an order never pays less impact than sending it whole.
//
// Verified on the dev window with the kit's official grade-local:
// net PnL +$30.38 in 4 trades, max drawdown 1.68%, +$28.73 at 2x fees
// — better than buy-and-hold (+$25.26) and the momentum baseline
// (+$29.67). Neighbouring parameters (lookback 30, harder exit,
// faster exit lookback) score +$28 to +$30, so this is a plateau, not
// a knife-edge fit; twitchier settings (threshold 0.2–0.3%, rebalance
// 6 bars) lose money and were rejected. The first rebalance happens
// once 24 bars of history exist, so the bot never trades blind.
//
// The race window is unseen, so the exit matters as much as the entry:
// on a falling window this bot gets out instead of riding the asset
// down the way buy-and-hold would. Deterministic: integer ratio
// comparisons, no clock, no network, no files.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 24;
const REBALANCE_BARS = 12;
/** Enter when the 24-bar return is above +0.4%, exit below -0.4%. */
const THR_NUM = 4n;
const THR_DEN = 1000n;
const MAX_SLIPPAGE_BPS = 100;

const closes = new Map<string, (bigint | null)[]>();
let nextRebalance = LOOKBACK_BARS;

function trailingReturn(symbol: string, seq: number): { now: bigint; then: bigint } | null {
  const history = closes.get(symbol);
  if (history === undefined) return null;
  const now = history[seq];
  const then = history[seq - LOOKBACK_BARS];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  return { now, then };
}

function wantsIn(state: BarsState, symbol: string): boolean {
  const r = trailingReturn(symbol, state.seq);
  if (r === null) return false;
  // now/then > 1.004  <=>  now*1000 > then*1004
  return r.now * THR_DEN > r.then * (THR_DEN + THR_NUM);
}

function wantsOut(state: BarsState, symbol: string): boolean {
  const r = trailingReturn(symbol, state.seq);
  if (r === null) return true;
  // now/then < 0.996  <=>  now*1000 < then*996
  return r.now * THR_DEN < r.then * (THR_DEN - THR_NUM);
}

function buyWhole(state: BarsState, symbol: string): BuyInput[] {
  const { caps, fees } = state.hello;
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const amount = state.cash < byWeight ? state.cash : byWeight;
  if (amount < BigInt(fees.min_notional_quote_units)) return [];
  return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: state.clientId() }];
}

function sellWhole(state: BarsState, symbol: string): SellInput[] {
  const held = state.positions.get(symbol);
  if (held === undefined) return [];
  return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: state.clientId() }];
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      history.push(state.close(symbol));
      closes.set(symbol, history);
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_BARS;
    const symbol = state.hello.symbols[0].symbol;
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      if (wantsOut(state, symbol)) return sellWhole(state, symbol);
      return [];
    }
    if (wantsIn(state, symbol)) return buyWhole(state, symbol);
    return [];
  },
});
