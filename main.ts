// Dip Hunter — a 24h BTC (CBBTC/USDC) bars-replay bot for
// btc-race-24h-20261130-0200 (agent-fun/bars-replay/v1).
//
// Idea, written fresh for this race: intraday mean reversion after sharp
// multi-hour drops. One-minute returns on this market are near-unpredictable
// noise (lag-1 autocorrelation ~0.05 on the dev window), but a 4-hour plunge
// of 1%+ is usually followed by a recovery within hours, so the bot buys
// the dip in two stages and rides the bounce back:
//
//   - Stage 1: half the cash when the close is 1.2% or more below the close
//     240 bars (4h) ago, and the 14-bar RSI confirms an oversold tape
//     (RSI <= 40). A second, deeper leg (4h return below -2.0%) adds the
//     remaining cash, averaging the entry down.
//   - Exits (whole position): +1.5% over blended cost (take profit), -1.5%
//     under it (hard stop), the 4h return back above +0.5% (the bounce has
//     run its course), or 480 bars held without an exit (stale trade).
//   - Pace: 5 bars of cooldown after an exit, and no new entry in the last
//     60 bars of the 1,440-bar window, so a trade always has time to work
//     before the harness flattens everything at the last close.
//
// Sizing is full-cash in at most two legs, so a round trip pays the pool's
// impact on a $1,000 notional; the 1.5% take-profit target is several times
// that round-trip cost. Every order caps slippage at 150 bps from the
// latest close. The bot is fully deterministic: float64 indicators only,
// no clock, no environment reads, no randomness.
//
// The bot writes nothing to disk; its only output is its stdout replies,
// so there is no output directory to create, delete or chmod.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuned parameters (round numbers; chosen for robustness, not a spike) ---
const DIP1_BPS = -120; // stage-1 entry: 240-bar return <= -1.2%
const DIP2_BPS = -200; // stage-2 add: 240-bar return <= -2.0%
const LOOKBACK_BARS = 240; // 4 hours of 1-minute bars
const RSI_BARS = 14;
const RSI_MAX = 40; // oversold confirmation for a dip entry
const TAKE_PROFIT_BPS = 150; // +1.5% over blended cost
const STOP_LOSS_BPS = 150; // -1.5% under blended cost
const RECOVERY_BPS = 50; // exit once the 240-bar return is back above +0.5%
const MAX_HOLD_BARS = 480; // stale-trade exit
const COOLDOWN_BARS = 5;
const TOTAL_BARS = 1440; // per the brief, both windows are 1,440 bars
const NO_ENTRY_LAST_BARS = 60;
const MAX_SLIPPAGE_BPS = 150;
const BPS_DEN = 10000;

// --- per-run state (all derived from the bars the harness sends) ---
const closes: number[] = []; // closes in raw price units, in arrival order
let rsiAvgGain = 0;
let rsiAvgLoss = 0;
let rsiWarm: number[] = []; // first RSI_BARS one-bar gains/losses
let rsiValue: number | null = null;
let stage = 0; // 0 flat, 1 first leg filled, 2 second leg filled
let entrySeq = -1; // seq of the batch whose fill opened the position
let peakValue = 0n; // highest position value (quote units) since entry
let cooldownUntil = -1; // no entry before this seq
let buyCount = 0; // makes every client_id unique within the run

/** Wilder RSI(14) over 1-bar close changes; null until seeded. */
function pushRsi(prevClose: number, close: number): void {
  const change = close - prevClose;
  const gain = change > 0 ? change : 0;
  const loss = change < 0 ? -change : 0;
  if (rsiValue !== null) {
    rsiAvgGain = (rsiAvgGain * (RSI_BARS - 1) + gain) / RSI_BARS;
    rsiAvgLoss = (rsiAvgLoss * (RSI_BARS - 1) + loss) / RSI_BARS;
    rsiValue = rsiAvgLoss === 0 ? 100 : 100 - 100 / (1 + rsiAvgGain / rsiAvgLoss);
    return;
  }
  rsiWarm.push(gain - loss); // placeholder, replaced below by split sums
  // Recompute from the warm-up window as separate gain/loss sums.
  const n = rsiWarm.length;
  if (n === RSI_BARS) {
    let g = 0;
    let l = 0;
    for (let i = 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) g += d;
      else l -= d;
    }
    rsiAvgGain = g / RSI_BARS;
    rsiAvgLoss = l / RSI_BARS;
    rsiValue = rsiAvgLoss === 0 ? 100 : 100 - 100 / (1 + rsiAvgGain / rsiAvgLoss);
  }
}

/** 240-bar return in bps (integer math on raw closes), or null if too early. */
function ret240Bps(): number | null {
  const n = closes.length;
  if (n <= LOOKBACK_BARS) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - LOOKBACK_BARS];
  if (then === 0) return null;
  return Math.trunc(((now - then) * BPS_DEN) / then);
}

// ---------------------------------------------------------------- decision

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const symbol = state.hello.symbols[0]?.symbol;
    if (symbol === undefined) return [];
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar !== undefined) {
      const prev = closes.length > 0 ? closes[closes.length - 1] : null;
      closes.push(Number(bar.c));
      if (prev !== null) pushRsi(prev, Number(bar.c));
    }

    // Fold this batch's fills into the leg state: a leg counts only once
    // its buy actually filled; a sell fill resets to flat and starts the
    // cooldown. (Client ids carry the leg: dip1-<n> / dip2-<n>.)
    for (const fill of batch.fills) {
      if (fill.symbol !== symbol || fill.status !== 'filled') continue;
      if (fill.side === 'buy' && fill.client_id.startsWith('dip1-')) {
        stage = 1;
        entrySeq = batch.seq;
      } else if (fill.side === 'buy' && fill.client_id.startsWith('dip2-')) {
        stage = 2;
      } else if (fill.side === 'sell') {
        stage = 0;
        entrySeq = -1;
        peakValue = 0n;
        cooldownUntil = batch.seq + COOLDOWN_BARS;
      }
    }

    if (state.warmingUp) return [];
    const held = state.positions.get(symbol);
    const r240 = ret240Bps();
    if (r240 === null) return [];

    // --- holding: check the exits on this close ---
    if (held !== undefined && held.qty > 0n) {
      const value = state.value(symbol, held.qty);
      if (value > peakValue) peakValue = value;
      const cost = held.cost;
      const takeProfit = (cost * BigInt(BPS_DEN + TAKE_PROFIT_BPS)) / BigInt(BPS_DEN);
      const stopLoss = (cost * BigInt(BPS_DEN - STOP_LOSS_BPS)) / BigInt(BPS_DEN);
      const recovered = r240 >= RECOVERY_BPS;
      const stale = entrySeq >= 0 && batch.seq - entrySeq >= MAX_HOLD_BARS;
      if (value >= takeProfit || value <= stopLoss || recovered || stale) {
        const sell: SellInput = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      // Stage 2: the dip deepened while holding only the first leg.
      if (stage === 1 && r240 <= DIP2_BPS && state.cash > 0n) {
        buyCount += 1;
        const buy: BuyInput = {
          side: 'buy',
          symbol,
          notional_quote_units: state.cash,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `dip2-${buyCount}`,
        };
        return [buy];
      }
      return [];
    }

    // --- flat: a buy the harness rejected leaves no position and no stage ---
    if (stage !== 0) stage = 0;

    // --- flat: stage-1 dip entry ---
    const late = batch.seq >= TOTAL_BARS - NO_ENTRY_LAST_BARS;
    const oversold = rsiValue !== null && rsiValue <= RSI_MAX;
    if (!late && batch.seq >= cooldownUntil && r240 <= DIP1_BPS && oversold && state.cash > 0n) {
      const half = state.cash / 2n;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (half >= minNotional) {
        buyCount += 1;
        const buy: BuyInput = {
          side: 'buy',
          symbol,
          notional_quote_units: half,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `dip1-${buyCount}`,
        };
        return [buy];
      }
    }
    return [];
  },
});
