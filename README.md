# Hourly Solana Trading Bot — Volatility-Scaled Trend Tilt

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?ref=z9221bm1)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/pumagin/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?ref=z9221bm1)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/pumagin/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?ref=z9221bm1)

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly Solana
replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long only, no leverage).

## Strategy

The scored window is short (72 hourly bars, no warm-up), so the bot cannot wait
a day for a classic lookback, yet it must beat an equal-weight buy-and-hold that
is fully invested from the first open:

1. **Probe basket.** On the first tradable bar it buys an equal-weight basket at
   about 50% gross exposure — participation if the window rises, roughly
   half of buy-and-hold's drawdown if it falls.
2. **Volatility-scaled momentum.** At bar 6 and then every 12 bars each symbol
   is scored by its 12h and 24h log returns plus an EMA(4)/EMA(10) trend gap, each divided by the
   symbol's own realised hourly volatility, then shrunk with `tanh` so one
   vertical hour tilts the book instead of emptying it into a single name.
3. **Breadth regime gate.** Gross exposure follows how many symbols rose over
   12h and the median 12h return: near-full investment in broad strength,
   mostly cash in broad weakness. Only positive scores are held (top 4, mostly
   equal-weight, capped at 24% per name and less when few names qualify).
   Entering needs a strong score, holding only a positive one (hysteresis),
   fresh entries refuse names already vertical over 6h (anti-chase), and buys
   are staged — part of the gap now, the rest only if still eligible at the
   next rebalance.
4. **Independent exits, checked every bar:** a volatility-scaled stop-loss
   (with a 12-bar re-entry cooldown), a trailing stop off the peak close since
   entry for positions in profit, a 48-bar time stop for stale positions whose
   score turned negative, and a take-profit trim that banks half of a position
   up 12% or more.
5. **Fee discipline.** Rebalances trade only when the weight gap exceeds 4.5%
   of equity, buys refuse gaps over 250bp to the next open, and sell proceeds
   are spent on the following bar (they cannot fund same-reply buys).

Everything is decided from bars already seen; orders fill at the next open.
No clock, environment, network or randomness is read, so two runs produce
byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint; Node 22.18+ runs it as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, vendored byte-identical.

Run locally against a downloaded kit with the kit CLI's `grade-local` command.
Paper trading only: this bot places simulated orders inside the replay harness
and never touches real funds.
