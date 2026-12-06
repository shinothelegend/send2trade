# Uniswap developer feedback (Send2Trade, ETHGlobal Agentic Markets, Dec 2026)

What we used: Uniswap **v4 on Sepolia**: `PoolManager` (`unlock` + `unlockCallback`, flash accounting with native ETH), `StateView.getSlot0` for the price floor and the benchmark quote, and three existing ETH/USDC pools at the 0.01%, 0.05% and 0.30% fee tiers. Every strategy router is an EIP-1167 clone that swaps inside one `unlock`. Exact lines are in the README's "Uniswap integration" table.

## What worked well
- **Native ETH in v4** made "send ETH to a name, get tokens back" clean: no WETH wrap in the router, and settling the ETH side inside the unlock callback is simple once understood.
- **Flash accounting + `unlock`** let us run the policy check, the swap, the performance-fee split and the refund path as one atomic unit, so a failed swap never strands user funds.
- **StateView** gave us a cheap on-chain spot read for both the slippage floor and the "plain swap" benchmark without deploying our own lens.
- **Forking Sepolia in Foundry** against the live PoolManager worked first time, so our tests use the real deployment, not mocks.

## Friction we hit
1. **Finding the canonical Sepolia addresses and live pools took the longest.** PoolManager/StateView addresses are documented, but which ETH/USDC pools exist on Sepolia, with which fee tier, tick spacing and hooks, and whether they have liquidity, had to be discovered from events. A maintained per-chain "known pools" list (PoolKey + liquidity snapshot) would save every hackathon team an hour.
2. **Testnet prices are far from reality.** The Sepolia ETH/USDC pools we used price ETH around 46.7k test-USDC while Chainlink's Sepolia ETH/USD feed reads about $1.4k, so any oracle-based guard rejects every swap. We had to demote the oracle to a freshness gate and use the pool's own spot price for the floor. A note in the docs about this, or a seeded, price-tracking testnet pool, would help.
3. **No on-chain quoter path we could call cheaply inside the same transaction** for the benchmark; we approximated "a plain swap" as spot × (1 − fee tier) from `StateView`, which ignores price impact. An on-chain, view-callable quote helper for small sizes would make "beat the plain swap" comparisons exact.
4. **PoolKey/currency ordering and native ETH as `address(0)`** are easy to get wrong the first time; a short "native ETH in, ERC-20 out" recipe in the v4 docs (with the settle/take order for each side) would help.
5. **Thin testnet liquidity moves the price between two transactions**, which made one of our strategies win one fill and lose the next. That's honest data for our scorecard, but a stable demo pool would make demos more repeatable.
6. **Partial fills on price limit.** With `sqrtPriceLimitX96` a v4 swap silently fills partially instead of reverting. That is documented, but a fill-or-kill flag (or a clearer callout in the swap guide) would help contracts that must be all-or-nothing; we check `amount0 == amountIn` ourselves.
7. **Minimal interfaces.** We wrote our own ~40-line interface file instead of pulling v4-core/v4-periphery because of disk and time; a tiny official "interfaces-only" package would be welcome.
8. **Gas on Sepolia (not a Uniswap issue).** Forge's local simulation underestimated contract-creation gas on Sepolia badly (our router implementation used 15.8M gas on-chain); the first broadcasts ran out of gas until we let the node estimate (`--skip-simulation`). Worth a note in testnet deploy guides.

## Requests
- Per-chain known-pools registry (PoolKey, hooks, liquidity) in the docs or an API.
- A view-callable quote for small exact-input swaps.
- A testnet ETH/USDC pool kept near the real price for demos.

Thank you. v4's singleton + flash accounting is what made a "send to a name" router safe enough to build in a day.
