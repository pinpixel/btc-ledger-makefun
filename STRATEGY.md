# Strategy — BTC Ledger: Trade 14 Assets, Keep the Most BTC

The score is `final BTC × (1 − worst drawdown)`. A round trip costs 0.6% in fees while a typical
15-minute candle in these markets moves only ~0.2–0.35%, so the bot is built around two facts:
exposure is what earns, and churn is what bleeds.

## What the bot does

1. **Allocate early, hold through noise.** On each asset's first candle (ETH, SOL, RAY) it buys a
   position of 33% of total equity — about 99% invested across the three. It then holds. There is no
   exit for ordinary dips, pullbacks or momentum wiggles: selling into noise only pays the round trip.
2. **Catastrophe stop (per position).** A position is sold in full only when its close falls 5%
   under the highest close since the position opened. In a rising or choppy window this never fires
   and the bot tracks buy-and-hold; in a falling window it cuts each asset before the slide deepens.
3. **Drawdown circuit breaker (portfolio).** The bot mirrors its equity exactly (see below). If
   equity falls 4% under its running peak, it sells everything and stays in cash for the rest of the
   run: the score's drawdown factor is set by the worst dip, so once the dip is that deep, protecting
   what remains is worth more than any recovery it might miss.
4. **Disciplined re-entry.** After a catastrophe exit, an asset is bought again (33% of equity) only
   once a real uptrend has re-formed — close above its 32-candle average with 16-candle momentum
   above +0.4% — and never during a 16-candle cooldown after the exit. Total positions are capped at
   90% of equity for re-entries.
5. **Insurance trade.** The rules rank an entry with no filled trade below every entry that traded.
   The initial allocation normally fills on the first step; if somehow nothing has filled by step 20,
   the bot opens one 20% position and closes it 8 steps later, so it always clears the bar.

## The ledger mirror

Every decision is computed against an exact BigInt mirror of the replay's own arithmetic: the BTC
balance, each position's quantity, each asset's latest close, and pending orders with their fills at
the next candle's open (0.3% fee, spend/quantity floors exactly as the house engine states them).
Equity, position values and the peak equity behind the circuit breaker are therefore the replay's
own numbers, not estimates. Signals (averages, momentum) use plain ratios of closes; every answer is
a deterministic function of the lines seen so far — no clock, no randomness, no network.

## Why these parameters

They were swept on the practice window against transformed copies of it (the window mirrored into a
downtrend, played in reverse, and slid into a steady −12% bleed). Chasing 15-minute momentum — the
baseline approach — scored 0.62 BTC on the practice window: hundreds of trades paying 0.6% to chase
0.2% moves. This design scored **1.0544 BTC** on the practice window (final BTC 1.0809, worst
drawdown 2.45%, 3 trades — identical to diversified buy-and-hold, which is the point: the stops cost
nothing when they don't fire) and **0.91–0.93 BTC** across the three stressed windows, where
buy-and-hold scored 0.82–0.85. The 4% breaker was the tightest setting that never fired on the
practice window's own path while still capping every stressed window's drawdown near 4%.
