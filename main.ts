// BTC Ledger trading bot.
//
// Reads 15-minute BTC-quoted candles (ETH, SOL, RAY) on stdin, one JSON
// object per line, and answers each line with exactly one decision:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//
// The bot keeps an exact integer (BigInt) replica of the grading ledger:
// the BTC balance, every position quantity, and the one order that may be
// waiting to fill. Orders fill at the open of the asset's next candle with
// a 0.3% fee; total holdings E are the BTC balance plus every position
// valued at its latest close. All sizing is derived from that replica, so
// the bot always knows the size the engine will compute for its orders.
//
// Strategy (see STRATEGY.md): multi-hour trend following with staged
// entries, exposure caps, a hard stop on open losses, full exits when the
// trend breaks, and a cooldown before re-entry. No wall clock, no
// randomness, no file or network access: the same candles always produce
// the same decisions.

import { createInterface } from "node:readline";

// ---- ledger constants (mirror the official rules) ----
const Q = 10n ** 12n; // pBTC per BTC; also quantity units per whole asset
const START_BTC = 1000000000000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // a trade keeps 9970/10000 of its gross value
const FEE_DEN = 10000n;

// ---- strategy parameters ----
const FAST = 8; // fast moving average, in candles (2 hours)
const SLOW = 32; // slow moving average, in candles (8 hours)
const ENTRY_PCT = 20; // first entry size, percent of total holdings E
const ADD_PCT = 20; // staged add size, percent of E
const MAX_ASSET_PCT = 40; // one asset may reach this share of E
const MAX_TOTAL_PCT = 60; // all positions together may reach this share of E
const ADD_EVERY = 8; // candles to wait between staged adds
const ADD_PROFIT = 0.02; // a position up this much may add without a new high
const STOP_LOSS = 0.03; // hard stop: close this far under the average entry
const TRAIL = 0.028; // trailing stop: close this far under the peak close
const TRAIL_ARM = 0.015; // trailing stop arms once the peak is this far up
const REGIME = 96; // regime window in candles (24 hours)
const REGIME_MIN = 0.005; // entries need at least this regime return
const REGIME_STRONG = 0.025; // a regime return this strong doubles the entry
const ENTRY_PCT_STRONG = 40; // first entry size in a strong regime
const COOLDOWN = 12; // candles to sit out after a full exit
const LAST_ENTRY_STEP = 276; // no fresh entries after this step
const LAST_STEP = 288; // the window has 288 steps; orders on it never fill
const INSURANCE_STEP = 240; // by here, force one small trade if none filled
const INSURANCE_LATE = 268; // from here the insurance trade is unconditional
const INSURANCE_MIN_RET = -0.03; // early insurance needs a near-flat asset
const INSURANCE_HOLD = 2; // candles to hold the insurance position
const HISTORY = 160; // closes kept per asset

interface AssetState {
  closes: number[]; // recent closes, oldest first (signal math only)
  qty: bigint; // position size in 10^-12 units of the asset
  avgEntry: number; // average fill open, pBTC per whole unit
  peakClose: number; // highest close seen while the position is open
  candles: number; // candles seen for this asset
  belowSlow: number; // consecutive closes under the slow average
  lastAddCandle: number; // candle count at the last buy fill
  cooldownUntil: number; // candle count before which re-entry is barred
  insurance: boolean; // this position is the forced insurance trade
  insuranceFillCandle: number; // candle count when the insurance buy filled
}

interface Pending {
  asset: string;
  side: "buy" | "sell";
  amount: bigint; // buy: spend in pBTC; sell: quantity in 10^-12 units
  decidedStep: number;
  insurance: boolean;
}

function newAsset(): AssetState {
  return {
    closes: [],
    qty: 0n,
    avgEntry: 0,
    peakClose: 0,
    candles: 0,
    belowSlow: 0,
    lastAddCandle: -1000,
    cooldownUntil: 0,
    insurance: false,
    insuranceFillCandle: 0,
  };
}

// ---- exact ledger replica ----
let btc = START_BTC;
const assets = new Map<string, AssetState>();
const latestClose = new Map<string, bigint>();
let pending: Pending | null = null;
let filledTrades = 0;
let stepIndex = 0;
let currentT = -1;

function value(q: bigint, p: bigint): bigint {
  return (q * p) / Q;
}

function equity(): bigint {
  let e = btc;
  for (const [name, st] of assets) {
    if (st.qty > 0n) {
      const p = latestClose.get(name);
      if (p !== undefined) e += value(st.qty, p);
    }
  }
  return e;
}

function totalExposure(): bigint {
  let x = 0n;
  for (const [name, st] of assets) {
    if (st.qty > 0n) {
      const p = latestClose.get(name);
      if (p !== undefined) x += value(st.qty, p);
    }
  }
  return x;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

// Apply the fill of the pending order at this candle's open. The engine
// fills every waiting order at the step's opens before sending the step's
// lines, and this bot holds on every other line while an order is in
// flight, so applying the fill here, on the order's own asset line,
// reproduces the engine state exactly at every decision the bot makes.
function applyFill(st: AssetState, open: bigint): void {
  if (pending === null) return;
  if (pending.side === "buy") {
    const spend = pending.amount;
    const q = (afterFee(spend) * Q) / open;
    if (q > 0n) {
      const newQty = st.qty + q;
      st.avgEntry =
        (st.avgEntry * Number(st.qty) + Number(open) * Number(q)) /
        Number(newQty);
      if (st.qty === 0n) {
        st.insurance = pending.insurance;
        st.peakClose = Number(open);
        if (pending.insurance) st.insuranceFillCandle = st.candles;
      }
      st.qty = newQty;
      st.lastAddCandle = st.candles;
      btc -= spend;
      filledTrades++;
    }
  } else {
    const q = pending.amount;
    if (q > 0n && st.qty >= q) {
      btc += afterFee(value(q, open));
      st.qty -= q;
      filledTrades++;
      if (st.qty === 0n) {
        st.avgEntry = 0;
        st.peakClose = 0;
        st.insurance = false;
        st.cooldownUntil = st.candles + COOLDOWN;
      }
    }
  }
  pending = null;
}

// ---- signal helpers (floating point is fine for signals) ----
function sma(closes: number[], n: number): number {
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function retOver(closes: number[], n: number): number {
  if (closes.length <= n) return 0;
  const a = closes[closes.length - 1 - n];
  const b = closes[closes.length - 1];
  return a > 0 ? b / a - 1 : 0;
}

// Highest close among the n closes before the current one.
function prevHigh(closes: number[], n: number): number {
  let m = 0;
  const start = Math.max(0, closes.length - 1 - n);
  for (let i = start; i < closes.length - 1; i++) {
    if (closes[i] > m) m = closes[i];
  }
  return m;
}

// Moving average of n closes ending `back` candles before the latest one.
function smaBack(closes: number[], n: number, back: number): number {
  let s = 0;
  const end = closes.length - back;
  for (let i = end - n; i < end; i++) s += closes[i];
  return s / n;
}

// ---- the decision for one candle ----
function decide(asset: string, t: number, open: bigint, close: bigint): string {
  let st = assets.get(asset);
  if (st === undefined) {
    st = newAsset();
    assets.set(asset, st);
  }

  // Step bookkeeping. A waiting order fills at the next step; if a whole
  // step has passed since it was decided and it is still waiting, its
  // asset had no candle at the fill step and the order was rejected.
  if (t !== currentT) {
    stepIndex++;
    currentT = t;
    if (pending !== null && stepIndex - pending.decidedStep >= 2) {
      pending = null;
    }
  }
  if (
    pending !== null &&
    pending.asset === asset &&
    stepIndex - pending.decidedStep === 1
  ) {
    applyFill(st, open);
  }

  latestClose.set(asset, close);
  st.closes.push(Number(close));
  if (st.closes.length > HISTORY) st.closes.shift();
  st.candles++;

  const hold = '{"action":"hold"}';
  if (pending !== null) return hold; // one order in flight at a time
  if (stepIndex >= LAST_STEP) return hold; // orders decided now never fill

  const e = equity();
  if (e <= 0n) return hold;
  const closes = st.closes;
  const closeN = Number(close);
  const haveTrend = closes.length >= SLOW;
  const fast = haveTrend ? sma(closes, FAST) : 0;
  const slow = haveTrend ? sma(closes, SLOW) : 0;
  // The slow average itself must be rising: in a falling market this
  // blocks almost every counter-trend rally, however sharp it looks.
  const slowRising =
    closes.length >= SLOW + FAST + 1 &&
    smaBack(closes, SLOW, FAST) < slow;
  const trendUp = haveTrend && closeN > slow && fast > slow && slowRising;
  if (haveTrend && closeN < slow) st.belowSlow++;
  else st.belowSlow = 0;

  if (st.qty > 0n) {
    if (closeN > st.peakClose) st.peakClose = closeN;
    // ---- exits: always a full close, so sizing can never drift ----
    let exit = false;
    if (st.avgEntry > 0 && closeN <= st.avgEntry * (1 - STOP_LOSS)) {
      exit = true; // hard stop on the open loss
    } else if (
      st.peakClose >= st.avgEntry * (1 + TRAIL_ARM) &&
      closeN <= st.peakClose * (1 - TRAIL)
    ) {
      exit = true; // trailing stop under the best close since entry
    } else if (haveTrend && st.belowSlow >= 2) {
      exit = true; // the trend broke: two closes under the slow average
    } else if (
      st.insurance &&
      st.candles - st.insuranceFillCandle >= INSURANCE_HOLD
    ) {
      exit = true; // the insurance trade has done its job
    }
    if (exit) {
      const want = (e * 100n) / 100n; // sell 100: the whole position
      let q = (want * Q) / close;
      if (q > st.qty) q = st.qty;
      if (q <= 0n) return hold;
      pending = {
        asset,
        side: "sell",
        amount: q,
        decidedStep: stepIndex,
        insurance: false,
      };
      return '{"action":"sell","pct":100}';
    }
    // ---- staged add: on a fresh short-window high, or once the position
    // itself has proved the trend by trading well above its average entry
    if (
      trendUp &&
      stepIndex <= LAST_ENTRY_STEP &&
      st.candles - st.lastAddCandle >= ADD_EVERY &&
      closes.length > FAST &&
      (closeN > prevHigh(closes, FAST * 2) ||
        (st.avgEntry > 0 && closeN >= st.avgEntry * (1 + ADD_PROFIT)))
    ) {
      const spend = (e * BigInt(ADD_PCT)) / 100n;
      const posValue = value(st.qty, close);
      const fitsAsset =
        (posValue + spend) * 100n <= e * BigInt(MAX_ASSET_PCT);
      const fitsTotal =
        (totalExposure() + spend) * 100n <= e * BigInt(MAX_TOTAL_PCT);
      if (fitsAsset && fitsTotal && spend <= btc) {
        pending = {
          asset,
          side: "buy",
          amount: spend,
          decidedStep: stepIndex,
          insurance: false,
        };
        return `{"action":"buy","pct":${ADD_PCT}}`;
      }
    }
    return hold;
  }

  // ---- fresh entry: regime, trend context and a genuine breakout ----
  if (st.candles <= st.cooldownUntil) return hold;
  const breakout =
    haveTrend && closes.length > SLOW && closeN > prevHigh(closes, SLOW);
  const regimeRet = closes.length > REGIME ? retOver(closes, REGIME) : 0;
  const regimeOk = closes.length > REGIME && regimeRet > REGIME_MIN;
  if (breakout && trendUp && regimeOk && stepIndex <= LAST_ENTRY_STEP) {
    // A merely positive regime gets the standard size; a regime that has
    // already carried the asset several percent gets a double size. In a
    // falling market the counter-rallies that pass the regime filter sit
    // near its floor, so they stay small.
    const pct = regimeRet >= REGIME_STRONG ? ENTRY_PCT_STRONG : ENTRY_PCT;
    const spend = (e * BigInt(pct)) / 100n;
    if (spend > 0n && spend <= btc) {
      pending = {
        asset,
        side: "buy",
        amount: spend,
        decidedStep: stepIndex,
        insurance: false,
      };
      return `{"action":"buy","pct":${pct}}`;
    }
    return hold;
  }

  // ---- insurance: the entry needs at least one filled trade ----
  if (
    filledTrades === 0 &&
    stepIndex >= INSURANCE_STEP &&
    totalExposure() === 0n
  ) {
    // Trade the least weak asset: this line's asset only if it is the
    // best of the three over the slow window (or the late window, where
    // any trade is better than ranking below every entry that traded).
    let bestRet = -Infinity;
    let bestAsset = "";
    for (const [name, s] of assets) {
      const r = retOver(s.closes, SLOW);
      if (r > bestRet) {
        bestRet = r;
        bestAsset = name;
      }
    }
    const lateEnough = stepIndex >= INSURANCE_LATE;
    if (bestAsset === asset && (lateEnough || bestRet >= INSURANCE_MIN_RET)) {
      const spend = (e * BigInt(ENTRY_PCT)) / 100n;
      if (spend > 0n && spend <= btc) {
        pending = {
          asset,
          side: "buy",
          amount: spend,
          decidedStep: stepIndex,
          insurance: true,
        };
        return `{"action":"buy","pct":${ENTRY_PCT}}`;
      }
    }
  }
  return hold;
}

// ---- line protocol: one answer per line, nothing else on stdout ----
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  let out = '{"action":"hold"}';
  try {
    const msg = JSON.parse(line) as {
      asset: string;
      t: number;
      open: string;
      close: string;
    };
    out = decide(msg.asset, msg.t, BigInt(msg.open), BigInt(msg.close));
  } catch {
    out = '{"action":"hold"}';
  }
  process.stdout.write(out + "\n");
});
