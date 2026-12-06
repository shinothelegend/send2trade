# Uniswap developer feedback (Send2Trade, ETHGlobal Agentic Markets, Dec 2026)

What we built on: Uniswap **v4** on Sepolia, calling the `PoolManager` directly (`unlock` → `unlockCallback` → `swap` / `settle` / `take`) from a contract's `receive()`, and reading prices from `StateView.getSlot0`.

What worked well
- The flash-accounting flow is a great fit for "do everything in one transaction": we swap, pay the sender and the strategy owner with two `take` calls, and if anything is off we revert inside the callback and refund the sender from a `try/catch` around `unlock`.
- Native ETH as `currency0` (no WETH wrap) keeps a plain ETH transfer genuinely plain.
- `StateView` makes it cheap to read any pool's mid price on-chain, which we use both for the slippage floor and for a "plain swap" benchmark on a second pool.

Friction we hit
- **Finding a liquid Sepolia pool.** The deployments page lists contracts but not pools; we had to compute PoolIds for ETH/USDC at each fee tier and probe `StateView.getLiquidity`. A short "liquid testnet pools" list (PoolKey + id) would have saved time.
- **Testnet prices.** The Sepolia ETH/USDC v4 pools trade near 46,700 USDC/ETH while Chainlink's Sepolia ETH/USD feed is near $1,417, so an oracle-anchored floor rejects every swap on testnet. We anchored the floor to the pool and kept the oracle informational.
- **Partial fills on price limit.** With `sqrtPriceLimitX96` a v4 swap silently fills partially instead of reverting. That is documented, but a fill-or-kill flag (or a clearer callout in the swap guide) would help contracts that must be all-or-nothing; we check `amount0 == amountIn` ourselves.
- **Minimal interfaces.** We wrote our own ~40-line interface file instead of pulling v4-core/v4-periphery because of disk and time; a tiny official "interfaces-only" package would be welcome.
- **Gas on Sepolia.** Forge's local simulation underestimated contract-creation gas on Sepolia badly (our router implementation used 15.8M gas on-chain); the first broadcasts ran out of gas until we let the node estimate (`--skip-simulation`). Not a Uniswap issue, but worth a note in testnet deploy guides.
