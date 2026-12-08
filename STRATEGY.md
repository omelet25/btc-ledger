# Strategy

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1 BTC of paper money. The score is the final BTC multiplied by one
minus the worst drawdown of the equity curve, so the bot is built to
protect the equity curve first and to grow it second.

## Ledger replica

The bot keeps an exact integer (BigInt) replica of the grading ledger: the
BTC balance, every position quantity, and the one order that may be
waiting to fill. Orders fill at the open of the asset's next candle with a
0.3% fee, and total holdings E are the BTC balance plus every position
valued at its latest close. The bot holds on every other line while an
order is in flight, so when it applies the fill on the order's own asset
line, its replica matches the engine state exactly at every decision.
Every order size is computed from that replica.

## Entries: regime first, then trend, then breakout

Round trips cost 0.6% in fees, the same order of magnitude as a single
candle's typical move, so the bot never trades on one candle, and it
never trades against the market's regime. Three conditions must all
hold for a fresh entry:

- Regime: the asset's return over the last 96 candles (24 hours) is
  above +0.5%. In a falling market the counter-rallies that pass the
  other two filters sit near this floor, and in a flat market almost
  nothing passes at all.
- Trend: the close is above the slow moving average (32 candles,
  8 hours), the fast average (8 candles, 2 hours) is above the slow
  one, and the slow average itself is rising.
- Breakout: the close exceeds every close of the previous 32 candles,
  so the entry is a genuine new high, not a bounce inside a range.

The first entry is 20% of total holdings — or 40% when the regime
return is already at least +2.5%, a strength counter-rallies in a
falling market rarely reach.

While the trend holds, the bot adds another 20% at most once every 8
candles, when the close makes a fresh 16-candle high or the position
already trades at least 2% above its average entry. Two exposure caps
apply: one asset may reach at most 40% of total holdings, and all
positions together at most 60%. The rest stays in BTC, which is itself
the zero-drawdown asset in a BTC-quoted market.

## Exits: asymmetric and always complete

Exits are deliberately more sensitive than entries, and always close
the whole position (a sell of 100%), so position sizing can never
drift:

- Hard stop: the close falls 3% or more under the position's average
  entry price.
- Trailing stop: once the best close since entry is at least 1.5%
  above the average entry, a close 2.8% under that peak closes the
  position. The arming delay keeps a fresh breakout entry from being
  shaken out by its first retest.
- Trend break: two consecutive closes under the slow moving average.
  One close under it is a retest, not a break.

After a full exit the asset sits out a cooldown of 12 candles before
it can be entered again, which keeps the bot from paying the 0.6%
round trip over and over around the same threshold.

## End of the window and the one-trade rule

Orders decided on the last step never fill, and a fresh position opened
near the end mostly buys two fees and one candle of risk, so fresh
entries stop after step 276 of 288. An entry with no filled trade ranks
below every entry that traded, so if no trade has filled by step 240 the
bot makes one small trade in the least weak asset (the best return over
the slow window), or in any asset from step 268 on, and closes it after
two candles.

## Determinism

The bot uses no wall clock, no randomness, no files and no network. Its
only inputs are the candle lines themselves, so the same candles always
produce the same decisions.
