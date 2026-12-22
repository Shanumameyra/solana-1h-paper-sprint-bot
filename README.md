# Solana 1H Paper Sprint Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Shanumameyra/solana-1h-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Shanumameyra/solana-1h-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only; no real funds,
no network, no randomness, no clock reads — the same bars always produce
the same orders.

## Strategy

The final window is 3 whole UTC days of hourly bars that do not exist yet
when entries close, scored against an equal-weight buy-and-hold baseline
that a paid place must beat. The bot is built for that shape:

1. **Two-tranche entry** — half the capital equal-weight across the
   universe at the first tradable bar, half at the next, so it is never
   sitting in cash while the baseline is invested and entry price impact
   is split across two opens.
2. **Slow rotation** — every 24 bars from bar 12, rotate to the top 5
   symbols by volatility-adjusted blended 4/8/16/32-bar momentum, with a
   small mean-reversion tilt and a retention bonus for held names.
   Turnover is expensive (fee + slippage + pool impact), so the bot
   trades rarely and only outside a 5%-of-equity band.
3. **Exposure gate** — total exposure scales between 60% and 100% with
   median 12-bar momentum and breadth, riding downtrends lighter than
   the baseline while staying near fully invested in uptrends.
4. **Drawdown breakers** — at 12% peak-to-trough drawdown, holdings are
   cut to 40% of current weights and later exposure is capped at 50%;
   at 18%, cut to 15% and cap at 30%. This guards the 25% max-drawdown
   guardrail.
5. Sells are sent first and buys follow on the next bar, since a sell's
   proceeds never fund a buy in the same reply.

Parameters were chosen by backtesting the published dev window, rolling
72-hour sub-windows of it, and synthetic bull/bear/chop/volatile/crash
regimes — favouring settings that were robust across regimes over ones
that merely fit the dev window. Past and simulated performance do not
guarantee the final window's result.

## Local grade (dev window)

`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`

- Net PnL: **-613.26 USDC** on 10,000 USDC paper capital (return -6.13%)
- Buy-and-hold baseline on the same window: **-869.34 USDC** (-8.69%)
- Max drawdown: **8.33%** (baseline 10.92%), guardrail 25%
- Trades: **24** (minimum 8), distinct symbols 7, constraints compliant
- Reproduced byte-for-byte across the two grading runs

## Layout

- `main.ts` — the strategy (Node 22+, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim
- `.makefun/owner.json` — wallet claim file

## License

MIT — see [LICENSE](LICENSE).
