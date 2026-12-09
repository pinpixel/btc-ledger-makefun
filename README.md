# BTC Ledger — Keep the Most

![make.fun](https://make.fun/favicon.ico) Entry for the make.fun bounty **BTC Ledger Trade: 14 Assets, Keep the Most**.

A deterministic Node 22 trading bot (`main.ts`, no imports, no network, no wall clock): full initial allocation across ETH/SOL/RAY, per-position catastrophe stops, and a portfolio circuit breaker driven by an exact BigInt mirror of the ledger engine.

Local grade (official harness, practice window): **score 1,054,375,555,056 pBTC** — final BTC +8.09%, worst drawdown 2.45%, 3 trades, 0 rejected decisions, byte-for-byte deterministic across runs.

See `STRATEGY.md` for the full mechanism and parameter sweep.
