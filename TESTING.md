# Testing

All contract tests run on a **fork of live Sepolia** (`vm.createSelectFork($SEPOLIA_RPC_URL)`): the real Uniswap v4 PoolManager and pools, Circle's test USDC, the Chainlink ETH/USD feed, and the live ENSv2 ETHRegistrar, `.eth` registry and Universal Resolver. `setUp()` registers a fresh `.eth` name through the real ENSv2 registrar, so every policy read in every test goes ENS registry → resolver → `text()`. There are no mocks, `vm.mockCall`s or stub RPCs.

```bash
SEPOLIA_RPC_URL=https://sepolia.gateway.tenderly.co forge test -vv
```

Result on Dec 6 2026 (Sepolia block ~12282700): **27 passed, 0 failed, 0 skipped.**

| Area | Tests | Count |
|---|---|---|
| Green path (plain transfer → Uniswap v4 swap → USDC to sender, router keeps nothing) | `test_green_plainTransferSwapsOnUniswapV4`, `test_previewMatchesExecution` | 2 |
| Pay for uplift (fee only from beating the 0.30% benchmark, capped; waiver; demotion) | `test_performanceFeeMath`, `test_feeWaivedWhenNotBeatingBenchmark`, `test_demotedAfterFiveLosses`, `test_feeFollowsNameOwnership` | 4 |
| Red path and refunds (same-tx refund, slippage floor, pull escrow) | `test_red_overMaxEthRefundedSameTx`, `test_slippageFloorRefundsWholeAmount`, `test_refundEscrowWhenSenderCannotReceive`, `test_escrowCannotBeClaimedByOthers` | 4 |
| ENS policy enforced on-chain (live edit, caps, fail closed) | `test_liveEditOfEnsRecordChangesOnChainPolicy`, `test_onlyNameOwnerEditsRecords`, `test_absoluteCeilingBeatsEnsRecord`, `test_feeAboveHardCapFailsClosed`, `test_missingOrGarbledRecordFailsClosed`, `test_ensResolverChangeFailsClosed`, `test_pausedViaEnsRecord`, `test_dailyCap`, `test_parseDecimal` | 9 |
| Best-tier routing and forks (quote all four v4 tiers, fork copies records, 20% parent royalty, override caps) | `test_autoTierPicksTheBestQuotedPool`, `test_forkCopiesPolicyAndPaysParentRoyalty`, `test_forkOverridesRespectHardCaps` | 3 |
| Oracle | `test_staleOracleRejects` | 1 |
| ENSv2 resolution and agents | `test_universalResolverReturnsRouterAndLiveRecords`, `test_scoutSkipsStrategiesThatCannotTakeItAndPaysByName` | 2 |
| Access control | `test_cannotReinitialize`, `test_unlockCallbackOnlyFromPoolManager` | 2 |
| **Total** | | **27** |

Notes:
- `test_dailyCap` checks the per-day accounting (today's bucket, tomorrow's empty bucket) instead of warping a day ahead, because a day's warp makes the real Chainlink round stale.
- `test_ensResolverChangeFailsClosed` points the fork's real `send2trade`-style name at a zero resolver in the live ENSv2 registry and checks that the router refunds.

## Live Sepolia runs

The same flows ran on Sepolia against the deployed contracts; see the proof table in the [README](README.md#on-chain-proofs) and the raw receipts in [`docs/proof/live-run.jsonl`](docs/proof/live-run.jsonl). Re-run any step with `script/live-run.sh green|red|edit <value>|resend|waived|agent|fork|fork-send|transfer|transfer-send|transfer-back` (needs `CALLER_KEY`, `DEPLOYER_KEY`, `FORKER_KEY` and `BUYER_KEY` in `.env`).
