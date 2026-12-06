# Send2Trade

**Strategies are businesses on ENS names: call one with a single transfer from any wallet or AI agent; policy enforced on-chain from ENS records; creators get paid only when they beat a plain Uniswap swap.**

Built for ETHGlobal **Agentic Markets** (Dec 3–6 2026). Sepolia testnet. MIT.

| | |
|---|---|
| Live demo | <!-- FILL: live demo URL --> _not deployed yet_ |
| Demo video | <!-- FILL: video URL --> _not recorded yet_ |
| Contracts | [Deployments](#deployments-sepolia) |
| On-chain proofs | [Proofs](#on-chain-proofs) |
| Spec | [docs/SPEC-v3.md](docs/SPEC-v3.md) |

---

## The problem

To use a trading strategy today, you go to its website, connect a wallet, approve a token, sign a transaction you can't read, and trust whatever the operator changed overnight. An AI agent has it worse: it needs an SDK, an API key and a custom integration for every strategy, and nothing stops a strategy from charging a fee for doing worse than a plain swap.

Send2Trade makes a strategy something you **pay by name**:

- **Send ETH to `eth-to-usdc.send2trade.eth`.** One plain transfer, from MetaMask, a hardware wallet or an agent. USDC comes back to the sender in the same transaction.
- **The rules live in the name's ENS records** (`s2t.maxEth`, `s2t.feeBps`, ...), and the contract reads them **on-chain at execution time**. If a record is missing or garbled, the trade is refused and refunded.
- **The creator earns only when the trade beats a plain Uniswap swap.** The fee comes out of the uplift; if there is no uplift, there is no fee. A strategy that keeps losing to the benchmark is demoted on-chain.
- **Fees go to whoever owns the ENS name.** Transfer the name and you transfer the strategy's future earnings.

## How it works

```mermaid
sequenceDiagram
    participant C as Caller (wallet or AI agent)
    participant ENS as ENSv2 (Sepolia)
    participant R as StrategyRouter (clone for this name)
    participant U as Uniswap v4 PoolManager
    C->>ENS: resolve eth-to-usdc.send2trade.eth (addr, s2t.* text)
    C->>R: plain ETH transfer -> receive()
    R->>ENS: registry.getResolver("send2trade") -> resolver.text(node, "s2t.*"), ownerOfNode(node)
    Note over R: fail closed if any record is missing or unparseable
    R->>R: checks: paused, maxEth, absolute ceiling, daily cap, Chainlink freshness
    alt any check fails
        R-->>C: Rejected(reason) + full ETH refund in the same tx (pull escrow if the push fails)
    else all checks pass
        R->>U: unlock -> swap full amount with a price floor
        R->>R: benchmark = plain swap on the default 0.30% pool at the same moment
        U-->>C: USDC minus performance fee
        U-->>R: performance fee (0 unless output > benchmark)
        R-->>ENS: fee -> current owner of the ENS name
        R->>R: scorecard: executions, wins, uplift; demote if win rate < 40% after 5 trades
    end
```

1. **Resolve.** The caller resolves `<strategy>.send2trade.eth` through the ENSv2 Universal Resolver. `addr` points to that strategy's `StrategyRouter` (an EIP-1167 clone). The text records hold its policy.
2. **Send.** The caller sends plain ETH. There is no calldata, approval or signature to read.
3. **Read the policy on-chain.** `receive()` asks the ENSv2 `.eth` registry for the resolver of `send2trade`, then reads `s2t.maxEth`, `s2t.feeBps`, `s2t.maxSlippageBps`, `s2t.dailyCapEth` and `s2t.paused`, plus the name's owner. Any failure means `POLICY_UNREADABLE`, and the ETH goes back.
4. **Check.** The checks run in order: paused, per-send max (and the hard-coded absolute ceiling), daily cap, Chainlink ETH/USD freshness. Each failure has its own `Reason`, which goes into the `Rejected` event, and the ETH is refunded in the same transaction.
5. **Swap.** The router swaps the whole amount on the strategy's Uniswap v4 pool, with a floor derived from the pool's spot price and the name's slippage record. If the swap fails or lands below the floor, the router emits `SLIPPAGE_OR_SWAP_FAIL` and refunds.
6. **Pay for uplift only.** The router compares the output against a **benchmark**: what a plain swap on the default 0.30% pool would pay at the same moment. If the strategy did better, its owner gets a share of the difference, capped by `s2t.feeBps`. If not, `FeeWaived` is emitted and the sender keeps everything.
7. **Score.** Every fill updates an on-chain scorecard (executions, wins, summed uplift in bps, rejections). Once a strategy has 5 executions and a win rate under 40%, it is flagged `demoted` (event `Demoted`). The on-chain `ScoutAgent` and the MCP agent both rank demoted strategies last.

### Components

| Path | What it is |
|---|---|
| `src/StrategyRouter.sol` | One router per strategy name. Handles the ENS policy read, the checks, the Uniswap v4 swap, the performance fee, the scorecard, same-tx refunds and pull escrow. |
| `src/Send2TradeNames.sol` | The ENS resolver for `send2trade.eth` (ENSIP-10 wildcard plus direct `addr`/`text`) and the subname registry. `createStrategy` and `forkStrategy` are permissionless: the caller owns the new name and its fees. Only the name owner can edit its records (`setText` / `setTexts`) or transfer the name (`transferName`). |
| `src/ScoutAgent.sol` | An **on-chain** agent that calls other agents by name. It reads the strategy list from ENS, calls `preview()` on each router, skips the ones that would reject the amount, ranks demoted strategies last, picks the best guaranteed output and pays it with a plain transfer. |
| `agent/` | `send2trade-mcp`, an MCP server with the tools `list_strategies`, `inspect`, `simulate` and `execute`. It comes with a real MCP client agent: a deterministic rule, or Claude Haiku driving the tools from a plain-language request. Every read is live from Sepolia. |
| `web/` | The marketplace dashboard: strategy cards with live ENS records, the X-Ray pipeline driven by real events, the audit log and the scorecard. |
| `test/Send2Trade.fork.t.sol` | Foundry tests on a **Sepolia fork**, against the live Uniswap v4 PoolManager, ENSv2 registry and Chainlink feed. Nothing is mocked. |
| `script/` | `Deploy.s.sol` deploys the implementation, the names contract, the three demo strategies and the scout. `register-parent.sh` registers `send2trade.eth` on the ENSv2 Sepolia registrar with our resolver. |

## What's new: four pillars plus pay-for-uplift

1. **ENS records are enforced on-chain, not just displayed.** The router reads its own policy from the name's text records inside `receive()`, at execution time ([`policy()`](src/StrategyRouter.sol#L218)). Change `s2t.maxEth` and the very next transfer is judged by the new value. Here ENS is the config, not metadata.
2. **The ENS name is the revenue asset.** Fees are paid to `ownerOfNode(node)` at the moment of execution. `transferName` hands the strategy's future earnings to the new owner. Test: `test_feeFollowsNameOwnership`.
3. **Trust tiers.** The UI and the MCP `inspect` tool label every strategy by who controls its records. An EOA owner can edit policy instantly, so it is labelled *creator-controlled*. The hard caps below bound what any owner can do. **The time-locked "guarded" tier we planned with Bloxchain is not shipped** (see [Limits](#honest-limits)).
4. **Callable by name from any wallet or any AI agent.** A person sends ETH to the name. An AI agent uses `send2trade-mcp` to discover strategies, read their live policy and scorecard, pre-flight an amount and pay by name. A contract uses `ScoutAgent.route("send2trade", USDC)`. All three end in the same plain transfer.
5. **Pay for uplift, not for activity.** The strategy's fee is a share of what it beat a plain Uniswap swap by, never a flat cut ([`performanceFee`](src/StrategyRouter.sol#L159), [`benchmarkOut`](src/StrategyRouter.sol#L168)):

   ```
   benchmark = spotOut(default 0.30% pool, ethIn) × (1 − 0.30%)
   fee = out ≤ benchmark ? 0 : min( (out − benchmark) × 50%,  out × s2t.feeBps / 10 000 )
   ```

   The benchmark ignores price impact, so it is slightly *generous to the plain swap*: a strategy only counts a win when it really did better. Every fill updates `scorecard()`, which returns executions, wins, summed uplift in bps, rejections and `demoted`. Demotion happens at ≥ 5 executions with a win rate under 40%. It recovers automatically if the win rate climbs back.

   *What the uplift comes from today:* `eth-to-usdc` is a **best-tier** strategy ([`bestPool`](src/StrategyRouter.sol#L227), [`quoteInRange`](src/StrategyRouter.sol#L245)): at execution it quotes the 0.01%, 0.05%, 0.30% and 1% ETH/USDC v4 pools with each pool's active liquidity and LP fee, swaps on the best, and emits `TierChosen`. It earns only when that beats the default 0.30% pool; live it won 4 of 4 fills (+9 bps summed). `tight-guard` trades the 0.01% pool; `fast-lane` trades the 0.30% pool itself, so price impact means it can't beat the benchmark (fee waived every time; the first deployment's `fast-lane` was auto-demoted after 5 losing fills). Richer strategies (split routes, limit names, timing) are roadmap.

6. **Fork a strategy: agents as businesses.** Anyone can call [`forkStrategy`](src/Send2TradeNames.sol#L83)`("eth-to-usdc", "my-label", maxEth, feeBps, maxSlippageBps)`. It mints `my-label.send2trade.eth` for the caller, deploys a router clone on the parent's pool setting, copies the parent's `s2t.*` records (overrides are checked against the hard caps; empty = copy), and writes `s2t.forkOf`. Whenever the fork earns a performance fee, **20% goes to the parent name's current owner** in the same transaction (event `ForkRoyalty`, [`_splitFee`](src/StrategyRouter.sol#L343)). Live: `eth-to-usdc-pro.send2trade.eth` was forked by a second wallet, and its first fill paid both owners (see proofs).

## ENS record schema

| Key | Read by | Notes |
|---|---|---|
| `s2t.maxEth` | router, on-chain | Decimal string, e.g. `0.01`. The router also enforces the hard ceiling `ABS_MAX_ETH = 0.1 ETH`. |
| `s2t.feeBps` | router, on-chain | Cap on the performance fee as a share of output. Hard cap `MAX_FEE_BPS = 100`; above it the trade fails closed. |
| `s2t.maxSlippageBps` | router, on-chain | Must be > 0 and ≤ `MAX_SLIPPAGE_BPS = 1000`. |
| `s2t.dailyCapEth` | router, on-chain | Circuit breaker on daily volume. |
| `s2t.paused` | router, on-chain | `1` or `true` pauses the strategy. |
| `s2t.tokenOut`, `description` | UI, agents | Display only. The real output token is fixed in the router. |
| `s2t.executions`, `s2t.rejections`, `s2t.volumeEthWei`, `s2t.volumeOut`, `s2t.owner` | anyone | **Computed** by the resolver from the router's live state, so any ENS client can read the track record. |
| `s2t.strategies`, `s2t.count` (on `send2trade.eth`) | ScoutAgent, MCP, UI | The strategy list. Discovery needs nothing but ENS. |

## Best-execution guarantee (new): never worse than a plain swap, or the creator pays

A strategy owner can bond USDC into their router. If a fill pays the sender less than a plain swap on the default 0.30% pool would have, the router **tops the sender up from the bond in the same transaction** (capped by the bond) and emits `GuaranteePaid(sender, shortfall, paid)`. Unbonding is two-step with a 10-minute lock (`requestUnbond` then `unbond`), and the bond keeps covering fills during the lock, so an owner can't pull it just before a bad fill. Only the ENS name's current owner can bond or unbond. The ENS records `s2t.guaranteed` and `s2t.bond` (raw USDC base units) are computed live from the bond, and `guaranteeStats()` returns the balance, top-ups paid and total paid.

Because the five `send2trade.eth` routers are not upgradeable, the guarantee build is deployed under its own parent name, **`s2t-guarantee.eth`** (Sepolia ENSv2):

| What | Address / tx |
|---|---|
| Register `s2t-guarantee.eth` | [`0x44898520…30af0`](https://sepolia.etherscan.io/tx/0x4489852015db219946b1fcf33b92c39f5faac766a4b68bffe7506be773830af0) |
| Names contract (resolver) | [`0x95FA4c1dEad86C7b30F254783F051d1D6A123448`](https://sepolia.etherscan.io/address/0x95FA4c1dEad86C7b30F254783F051d1D6A123448) |
| Router implementation | [`0xB839ab372cbfBFe8b06Fe266049e89db5123ab71`](https://sepolia.etherscan.io/address/0xB839ab372cbfBFe8b06Fe266049e89db5123ab71) |
| `fast-lane.s2t-guarantee.eth` router | [`0x94b9C157242b1aE55fB39106fC34AA9EBF10B2ad`](https://sepolia.etherscan.io/address/0x94b9C157242b1aE55fB39106fC34AA9EBF10B2ad) |
| Bond 1 USDC on fast-lane | [`0x5c223459…98f5`](https://sepolia.etherscan.io/tx/0x5c223459f9196d95b73bd6947f1c8535f2239a3713299ece81be632fd4eb98f5) |
| **Live losing fill, topped up from the bond** | [`0x22f658cb…a59f`](https://sepolia.etherscan.io/tx/0x22f658cb5e0c27f1cb53892d04a84a11a1529f932e352b591a9af7dfcd1aa59f): 0.004 ETH sent to `fast-lane.s2t-guarantee.eth` paid 186.688311 USDC vs a benchmark of 186.712363 → `FeeWaived` + `GuaranteePaid` (shortfall 0.024052 USDC, fully paid) |

Honest note: in the live proof the sender is also the strategy owner (only the deployer key was used), so the creator paid itself; the fork test `test_guaranteeTopsUpALosingFillFromTheBond` shows a separate sender ending with exactly the benchmark amount. 31 fork tests pass (Sepolia fork, no mocks).

## Invariants

| Invariant | Where |
|---|---|
| **Fee hard cap.** The fee never exceeds `MAX_FEE_BPS = 100` bps of output, whatever the ENS record says. A record above the cap is unreadable, so the trade fails closed. | `StrategyRouter.policy()`, `performanceFee()`; tests `test_feeAboveHardCapFailsClosed`, `test_performanceFeeMath` |
| **Absolute max.** No send above `ABS_MAX_ETH = 0.1 ETH` executes, even if `s2t.maxEth` says more. | `_check()`; test `test_absoluteCeilingBeatsEnsRecord` |
| **Fail closed.** A missing, empty or garbled record, a resolver change or a zero owner means `POLICY_UNREADABLE` and a refund. | `policy()`, `parseDecimal()`; tests `test_missingOrGarbledRecordFailsClosed`, `test_ensResolverChangeFailsClosed` |
| **No admin fund moves.** The router has no owner or admin role and no sweep or upgrade function. The only ETH or token exits are the swap output, the fee to the name owner, a refund to the sender, and `claimRefund` / `claimFees` to the person owed. | `StrategyRouter.sol` (no privileged functions); test `test_cannotReinitialize` |
| **Same-tx refund plus pull escrow.** Every rejection refunds the full amount in the same transaction. If the sender can't receive ETH (a contract without `receive`), the amount is credited to `refunds[sender]` and only that sender can claim it. Fees that can't be pushed wait in `feesOwed[owner]`. | `_reject()`, `_payFee()`, `claimRefund()`, `claimFees()`; tests `test_red_overMaxEthRefundedSameTx`, `test_refundEscrowWhenSenderCannotReceive`, `test_escrowCannotBeClaimedByOthers` |
| **Only the name owner edits policy.** | `Send2TradeNames.setText`; test `test_onlyNameOwnerEditsRecords` |
| **Reentrancy and callbacks.** `receive()` is locked, `unlockCallback` only accepts the PoolManager, and every ETH send follows checks-effects-interactions. | tests `test_unlockCallbackOnlyFromPoolManager`, `test_cannotReinitialize` |

## Uniswap integration (exact lines)

Swaps go through **Uniswap v4** on Sepolia: PoolManager `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`, StateView `0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C`, native ETH to Circle test USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` ([src/Sepolia.sol](src/Sepolia.sol)).

| What | Where |
|---|---|
| `unlock` from `receive()` | [src/StrategyRouter.sol#L133](src/StrategyRouter.sol#L133) |
| `unlockCallback`: `swap`, `settle`, `take` (output to the sender, fee to the router) | [src/StrategyRouter.sol#L146-L170](src/StrategyRouter.sol#L146-L170) |
| Best-tier selection across the four v4 ETH/USDC pools (`StateView.getSlot0` + `getLiquidity`) | [src/StrategyRouter.sol#L227](src/StrategyRouter.sol#L227), [#L245](src/StrategyRouter.sol#L245) |
| Price floor (mid price after LP fee, minus the slippage budget) and `sqrtPriceLimitX96` | [src/StrategyRouter.sol#L408](src/StrategyRouter.sol#L408), [#L417](src/StrategyRouter.sol#L417) |
| Benchmark "plain swap" quote on the default 0.30% pool | [src/StrategyRouter.sol#L183](src/StrategyRouter.sol#L183) |
| Performance fee on the uplift, fork royalty split | [src/StrategyRouter.sol#L174](src/StrategyRouter.sol#L174), [#L343](src/StrategyRouter.sol#L343) |

Developer feedback for the Uniswap prize is in [FEEDBACK.md](FEEDBACK.md).

## Deployments (Sepolia)

| Contract / name | Address | Tx |
|---|---|---|
| `send2trade.eth` (ENSv2 Sepolia, owner = deployer) | [`0xAd80F6cBD0cB1A4644a0Daad650D14eE8E06508a`](https://sepolia.etherscan.io/address/0xAd80F6cBD0cB1A4644a0Daad650D14eE8E06508a) is its resolver | [`0xcddf4c64…0697`](https://sepolia.etherscan.io/tx/0xcddf4c648deb985893252c97abbd186ee8a2fa56c2e37188761389e44b6d0697) (register), [`0x88f2d63a…20b0`](https://sepolia.etherscan.io/tx/0x88f2d63a8b7934fb2b4036ffee7ecef4b116ebcc5ecb993df2778eef452c20b0) (point to v3b) |
| `Send2TradeNames` (resolver, subname registry, clone factory, forks) | [`0xAd80F6cBD0cB1A4644a0Daad650D14eE8E06508a`](https://sepolia.etherscan.io/address/0xAd80F6cBD0cB1A4644a0Daad650D14eE8E06508a) | [`0x9c07be4b…66c9`](https://sepolia.etherscan.io/tx/0x9c07be4b616357ce6a58da19040a316b9a27a2bfa4c5ca14ff8427b23d4666c9) |
| `StrategyRouter` implementation | [`0x4A3Fc274EC5d13c1655098ea9794Df635C1C6388`](https://sepolia.etherscan.io/address/0x4A3Fc274EC5d13c1655098ea9794Df635C1C6388) | [`0x442e5e88…bf85`](https://sepolia.etherscan.io/tx/0x442e5e8872ec30c606d6fac8192acd1d175bb27c2838fc176a953f1de5b6bf85) |
| `eth-to-usdc.send2trade.eth` router (best tier at execution) | [`0x10005De45008eD784810245715dDF004F39DD93E`](https://sepolia.etherscan.io/address/0x10005De45008eD784810245715dDF004F39DD93E) | [`0xd3836acf…46fd`](https://sepolia.etherscan.io/tx/0xd3836acf6b625723e33c98ee8c5b45556358082ed4696c36fad1f3d2ad2246fd) |
| `tight-guard.send2trade.eth` router (v4 0.01% pool) | [`0x5B1b2299D357A11c4A64aF4FDFCF6d65E3633CC7`](https://sepolia.etherscan.io/address/0x5B1b2299D357A11c4A64aF4FDFCF6d65E3633CC7) | [`0xd7ba2ef6…eaee`](https://sepolia.etherscan.io/tx/0xd7ba2ef6b89f63010011cc5a4770d6927d46101ad67eb552800e583041e8eaee) |
| `fast-lane.send2trade.eth` router (v4 0.30% pool (= benchmark)) | [`0xD09BbF6BCA9295f6D94A40957Bdc7Af862C7C135`](https://sepolia.etherscan.io/address/0xD09BbF6BCA9295f6D94A40957Bdc7Af862C7C135) | [`0x15c31feb…437a`](https://sepolia.etherscan.io/tx/0x15c31feb18e8b01528d66df67a1ae72deabb84173e9509e4314663c67121437a) |
| `eth-to-usdc-pro.send2trade.eth` router (best tier at execution), fork of `eth-to-usdc.send2trade.eth`, owner `0xCDef…A7f5` | [`0x7c23116de65ca37eff100E4743276863f41C17B2`](https://sepolia.etherscan.io/address/0x7c23116de65ca37eff100E4743276863f41C17B2) | [`0xd59835a2…3cb4`](https://sepolia.etherscan.io/tx/0xd59835a29c2b01afda440687e89135df6e4396fc0f19aeaf81988390156b3cb4) |
| `ScoutAgent` (on-chain agent caller) | [`0x3ec465108893c49b235d7ec56327B67e1aBf1be8`](https://sepolia.etherscan.io/address/0x3ec465108893c49b235d7ec56327B67e1aBf1be8) | [`0x8a6359f1…7d5a`](https://sepolia.etherscan.io/tx/0x8a6359f16e61dae773b223fca2c0a42c1cc4576c895a1e69cca666a81e2b7d5a) |

External (official Sepolia deployments we call): Uniswap v4 PoolManager [`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`](https://sepolia.etherscan.io/address/0xE03A1074c86CFeDd5C142C4F04F1a1536e203543), StateView [`0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C`](https://sepolia.etherscan.io/address/0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C); ENSv2 ETHRegistrar [`0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3`](https://sepolia.etherscan.io/address/0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3), .eth registry [`0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`](https://sepolia.etherscan.io/address/0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4), UniversalResolver [`0x24E1D8e068620B647CA097f961A61055f4f42D72`](https://sepolia.etherscan.io/address/0x24E1D8e068620B647CA097f961A61055f4f42D72); Chainlink ETH/USD [`0x694AA1769357215DE4FAC081bf1f309aDC325306`](https://sepolia.etherscan.io/address/0x694AA1769357215DE4FAC081bf1f309aDC325306); Circle test USDC [`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`](https://sepolia.etherscan.io/address/0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238). Sources: the Uniswap v4 deployments page (developers.uniswap.org) and the "Sepolia (ENSv2)" table on docs.ens.domains/learn/deployments.

**Why ENSv2.** On Sepolia ENS marks the v1 contracts as legacy, and the v1 `ETHRegistrarController` is no longer an authorised controller of the BaseRegistrar (we checked `controllers()` on-chain), so new v1 `.eth` names can't be registered. `send2trade.eth` is registered on the ENSv2 `ETHRegistrar` (paid in ENSv2's Sepolia MockUSDC) with `Send2TradeNames` as its resolver, and the ENSv2 Universal Resolver resolves every subname through it (ENSIP-10 wildcard). Record edits go through `Send2TradeNames.setText` (the web app's Edit policy panel); we did not verify that the official ENS app can write to a custom resolver on ENSv2 Sepolia.

An earlier deployment (v3a, before forks and best-tier routing) is listed in [`deployments/superseded/sepolia-v3a.json`](deployments/superseded/sepolia-v3a.json) with its own proofs in [`docs/proof/v3a-live-run.jsonl`](docs/proof/v3a-live-run.jsonl) (including the live auto-demotion of its `fast-lane`). Its routers now fail closed, because `send2trade.eth` points at the v3b resolver.

Machine-readable: [`deployments/sepolia.json`](deployments/sepolia.json) (addresses, ENS names and nodes, ABI paths in `deployments/abi/`).

## On-chain proofs

Every row is a real Sepolia transaction on the current (v3b) deployment. Each send went to the address the ENSv2 Universal Resolver returned for the name at that moment ([`script/live-run.sh`](script/live-run.sh)); decoded events and balance deltas are in [`docs/proof/live-run.jsonl`](docs/proof/live-run.jsonl), rows in execution order.

| Step | Tx | What happened on-chain |
|---|---|---|
| Green: 0.003 ETH to `eth-to-usdc.send2trade.eth` | [`0x75ac14d2…db8b`](https://sepolia.etherscan.io/tx/0x75ac14d2d1d538aef58c85067c3b6893c5b956871c8e332d90af233649b2db8b) | picked the 1% tier; out 140.170973 USDC vs benchmark 140.061338, fee 0.054817 USDC. |
| Fork: a second wallet forks `eth-to-usdc` as `eth-to-usdc-pro` (maxEth override 0.015) | [`0xd59835a2…3cb4`](https://sepolia.etherscan.io/tx/0xd59835a29c2b01afda440687e89135df6e4396fc0f19aeaf81988390156b3cb4) | `StrategyForked`; the new name resolves to [`0x7c23116de65ca37eff100E4743276863f41C17B2`](https://sepolia.etherscan.io/address/0x7c23116de65ca37eff100E4743276863f41C17B2); records read back through the Universal Resolver: `s2t.forkOf` = `eth-to-usdc.send2trade.eth`, `s2t.maxEth` = `0.015`, `s2t.feeBps` = `30` (copied). |
| Send 0.003 ETH to the fork `eth-to-usdc-pro.send2trade.eth` | [`0xb7746ef5…048c`](https://sepolia.etherscan.io/tx/0xb7746ef54b4ad05a0c12800649752ce0e393c6960b4f34c2c2a860051f9c048c) | picked the 1% tier; out 140.091500 USDC vs benchmark 140.061338, fee 0.015081 USDC; ForkRoyalty 0.003016 USDC to the parent's owner. USDC received: parent owner (deployer) 0.003016, forker 0.012065, buyer 0.000000. |
| Transfer `eth-to-usdc.send2trade.eth` to a buyer wallet | [`0x3bd427fc…e17f`](https://sepolia.etherscan.io/tx/0x3bd427fc67bbca5d6e751ca697cd01dd41b8982da737ac6b675dbea815dbe17f) | `NameTransferred`; `s2t.owner` now reads `0x2c0058c57a3272f020839a0117b049e430c3c920`. |
| Fee waiver: 0.003 ETH to `fast-lane` (trades on the benchmark pool) | [`0xe8d2f9ca…5e50`](https://sepolia.etherscan.io/tx/0xe8d2f9ca3b4632993f85464fb61657b533de71ce784f13b763cf740ed54b5e50) | out 140.047805 USDC vs benchmark 140.061338, fee 0.000000 USDC; FeeWaived. |
| Send 0.003 ETH to `eth-to-usdc` after the transfer | [`0x7f4df36c…6f21`](https://sepolia.etherscan.io/tx/0x7f4df36c4bdf30ef62b47079fea672474a469b78dc7eb7263998eebc3e3d6f21) | picked the 0.01% tier; out 140.059827 USDC vs benchmark 140.034272, fee 0.012777 USDC. USDC received: parent owner (deployer) 0.000000, forker 0.000000, buyer 0.012777. |
| Transfer `eth-to-usdc` back to the deployer (film state) | [`0x8993d3e5…ea0a`](https://sepolia.etherscan.io/tx/0x8993d3e5dd26b2081fd64d112339f218609ffc49f7e90ac7601ce579c8dfea0a) | `NameTransferred`; `s2t.owner` now reads `0x41bb28fa09167142c88aca94027c1d707c2721b1`. |
| Red: 0.02 ETH to `tight-guard.send2trade.eth` (cap 0.01) | [`0xe44319d5…1502`](https://sepolia.etherscan.io/tx/0xe44319d5d2f50fd530f25a5b6d51d8f899d4d26af5283a41ef2d577cb6361502) | Rejected `OVER_MAX_ETH`, 0.02 ETH refunded in the same tx. |
| 0.015 ETH to `tight-guard`, cap still 0.01 | [`0xb1f8d561…ff71`](https://sepolia.etherscan.io/tx/0xb1f8d561c8a0790a6b28a5e5894d1c4ffe0df9cd528f60b02e9ae2744102ff71) | Rejected `OVER_MAX_ETH`, 0.015 ETH refunded in the same tx. (The edit before it hit a nonce clash with another process using the owner key and never landed; the next rows redo the edit.). |
| Owner sets `s2t.maxEth` = 0.01 (no change) | [`0xb904260d…c83c`](https://sepolia.etherscan.io/tx/0xb904260db8987ab775ebf54e25bc2dea87c5dad8c9e46413926ea1c90f2fc83c) | `s2t.maxEth` read back through the Universal Resolver: `0.01`. |
| Agent to agent: `ScoutAgent.route("send2trade")` with 0.012 ETH | [`0xbe9af87d…0151`](https://sepolia.etherscan.io/tx/0xbe9af87de2c556060b012b5691040e203b371e33b7a825a41e8ac7e876970151) | picked the 0.01% tier; out 560.192615 USDC vs benchmark 560.137090, fee 0.027762 USDC; routed by ScoutAgent. The scout read the strategy list and each name's router from ENS, called `preview()` on every router, skipped the two whose caps were below 0.012 ETH, compared `eth-to-usdc` with its fork `eth-to-usdc-pro` on guaranteed output net of fee, and paid `eth-to-usdc` by plain transfer. |
| Live edit: owner raises `tight-guard` `s2t.maxEth` to 0.02 | [`0xdeb8b522…1040`](https://sepolia.etherscan.io/tx/0xdeb8b522f0dcb3523e9f9ff22b1bf49465d1692dd498bf3b66bc742114b11040) | `s2t.maxEth` read back through the Universal Resolver: `0.02`. |
| Resend 0.015 ETH to `tight-guard`: passes under the new record | [`0x48f3b168…875b`](https://sepolia.etherscan.io/tx/0x48f3b168f9b2e2718ea7e6e97678565a37f526a433d3c5a86caf3e41bea2875b) | out 700.182405 USDC vs benchmark 700.171363, fee 0.005521 USDC. |
| Restore `tight-guard` `s2t.maxEth` to 0.01 (so the film can repeat red → edit → pass) | [`0x1dbe6a4b…6ac0`](https://sepolia.etherscan.io/tx/0x1dbe6a4bce29045e1b920d8fea21ba6ad1bce68b3ada940d5e3a2258badd6ac0) | `s2t.maxEth` read back through the Universal Resolver: `0.01`. |
| MCP client agent (Claude Haiku over `send2trade-mcp`), v3a deployment | [`0xbf64b998…907e`](https://sepolia.etherscan.io/tx/0xbf64b998f94b92b62b78af9063c7e6906e896d351d82d275c0dd84bf5b49907e) | Paid `eth-to-usdc` by name; trace in [docs/proof/agent-2026-12-06T14-03-06-218Z.json](docs/proof/agent-2026-12-06T14-03-06-218Z.json). |

**The name is the revenue asset, live:** before the transfer the parent owner earned the fork royalty; after `transferName`, the next `eth-to-usdc` fee went to the buyer wallet and nobody else.

Track records are readable by any ENS client as text records; snapshot through the Universal Resolver after the run: [`docs/proof/ens-snapshot.json`](docs/proof/ens-snapshot.json) (refresh with `script/ens-snapshot.sh`).

Note on prices: Sepolia's v4 ETH/USDC pools trade near 46,700 USDC per ETH while Chainlink's Sepolia ETH/USD feed reads about $1,417, so the floor and the benchmark come from the pools (StateView) and `oracleOut` in `Executed` is informational; the oracle is enforced only for freshness (`ORACLE_STALE`).

## Limit-order names and the best-execution bond (s2t-guarantee.eth)

Two newer router features are live under a separate parent, `s2t-guarantee.eth`, so the `send2trade.eth` names above stay unchanged (the bond and limit features need a new router implementation):

- **Limit-order names.** If a name has `s2t.minUsdcPerEth`, the router quotes the fill first and refunds in the same transaction with `Reason.LIMIT_NOT_MET` (appended to the enum) when the price is below the floor; the floor is also enforced on the actual swap output. Live on `limit-46000.s2t-guarantee.eth`: with the floor at 48000 (pool ~46.7k USDC/ETH) a 0.002 ETH send was refused, [`0x1b958f12…391e`](https://sepolia.etherscan.io/tx/0x1b958f120bb3b73c76dfd1413e58d47afa57db06933f29b3b6fc6ed00e48391e); the owner set the record to 46000, [`0xa2d6effc…d4cf`](https://sepolia.etherscan.io/tx/0xa2d6effcc56720ccca61ff3e62048ffc94a8c2e4b4d377c28ba12f9689f4d4cf); the same send then filled at 46,669 USDC/ETH, [`0xc365a94b…83fb`](https://sepolia.etherscan.io/tx/0xc365a94b93e98970b724ef381ee30a779cb82db0be048f9365949d61dd4083fb).
- **Best-execution bond.** The owner bonds USDC (`bond`, time-locked `requestUnbond`/`unbond`, 10 minutes). A fill below the plain-swap benchmark is topped up from the bond in the same transaction (`GuaranteePaid`); `s2t.guaranteed` / `s2t.bond` are served live. Live top-up of 0.024052 USDC on a losing `fast-lane` fill: [`0x22f658cb…a59f`](https://sepolia.etherscan.io/tx/0x22f658cb5e0c27f1cb53892d04a84a11a1529f932e352b591a9af7dfcd1aa59f) (first guarantee deployment; the sender was the strategy owner because only the owner key was used, the fork test covers a separate sender).

Addresses: `guaranteeBuild` in [`deployments/sepolia.json`](deployments/sepolia.json); proofs in [`docs/proof/limit-live.jsonl`](docs/proof/limit-live.jsonl) and [`docs/proof/guarantee-live.jsonl`](docs/proof/guarantee-live.jsonl). Fork tests: `test_limitOrderNameRefusesBelowFloorThenFillsAfterEdit`, `test_garbledLimitFailsClosed`, `test_guaranteeTopsUpALosingFillFromTheBond`, `test_guaranteeCappedByBond`, `test_unbondIsTimeLockedAndOwnerOnly`.

## Run it

Requirements: Foundry, Node ≥ 20, pnpm, and a Sepolia RPC URL. Keys go in `.env` (gitignored). Never commit them.

```bash
# .env at the repo root
SEPOLIA_RPC_URL=...        # any Sepolia RPC
DEPLOYER_KEY=...           # testnet-only key, needed only to deploy or execute
```

### Contracts

```bash
forge build
forge test -vv        # 31 tests on a Sepolia fork (reads SEPOLIA_RPC_URL): live Uniswap v4, ENSv2, Chainlink
forge script script/Deploy.s.sol --rpc-url $SEPOLIA_RPC_URL --broadcast --slow --skip-simulation
# --skip-simulation: Sepolia charged far more gas for contract creation than forge's local
# simulation predicted (the router implementation used 15.8M gas), so let the node estimate.
NAMES=0x... script/register-parent.sh             # registers send2trade.eth (ENSv2 Sepolia) with our resolver
```

### Agent and MCP server

```bash
pnpm --dir agent install
pnpm --dir agent mcp                                   # send2trade-mcp over stdio
pnpm --dir agent agent 0.003 --dry                     # rule agent: list -> simulate -> pick, stops before paying
pnpm --dir agent agent 0.003                           # ... and pays the best strategy by name
pnpm --dir agent agent "swap 0.003 ETH to USDC, cheapest" --llm   # Claude Haiku drives the MCP tools
```

To add it to an MCP client (Claude Code, Claude Desktop, ...):

```json
{ "mcpServers": { "send2trade": { "command": "pnpm", "args": ["--dir", "/path/to/send2trade/agent", "mcp"] } } }
```

`execute` is testnet-only. It is capped per call by `S2T_MAX_ETH_PER_CALL` (default 0.01) and can be disabled with `S2T_ALLOW_EXECUTE=0`. Agent runs save their full MCP trace to `docs/proof/agent-*.json`.

### Web

```bash
pnpm --dir web install
pnpm --dir web dev            # http://127.0.0.1:5288
```

The app reads `deployments/sepolia.json` and live Sepolia state. Until a deployment exists it shows "Waiting for deployment" instead of sample data.

## Prior art, and what's new

| Prior art | What it did | What Send2Trade adds |
|---|---|---|
| **Uniswap V1 exchange default function** | Sending ETH to a V1 exchange contract swapped it for the token: "send to trade" in 2018. | A policy per name that the owner edits in ENS and the contract enforces at execution time; a performance fee only on uplift; same-tx refunds with reasons. |
| **DeFi777 / ERC-777 hooks** | Sending tokens to a wrapper address triggered a DeFi action through `tokensReceived` hooks. | Plain ETH from any wallet, no token standard needed; discovery and policy through ENS names; owners paid by outcome. |
| **ShapeShift / SideShift** | Send coins to a deposit address and get another coin back. Custodial, and the operator sets the rate. | Non-custodial and settled in one transaction, with on-chain limits and an output floor the sender can read before sending. |
| **Agentic Trade Router** (ETHGlobal HackMoney 2026, ENS prize) | An agent auto-routes Uniswap v4 swaps from user preferences stored in ENS text records. The off-chain agent reads the records. | Our records are read **by the contract** in the same transaction, so a wallet with no agent at all gets the same enforcement. The *strategy* has the name and earns from it, not the user. |
| **Hank0** (ETHGlobal Tokyo 2026) | ENS names as trading permissions for a permissioned Uniswap v4 pool. | We use ENS for the strategy's own policy and revenue, not for gating who may trade. |
| **ENSIO** (ETHGlobal HackMoney 2026, ENS prize) | An ENS name as a payment endpoint: payment preferences in text records, cross-chain routing via LI.FI. | Paying the name executes a trade under an on-chain policy, and the name earns a fee for outperformance. |
| **ENSIP-31 Payment Preferences** (draft) | Lets a name publish which assets and chains it accepts (`payment-preference`, ERC-7930 addresses). | Complementary: ENSIP-31 says *how to pay* a name; `s2t.*` says *what the name will do with the payment*, and the contract enforces it. |
| **Leash** (our earlier project) | Agent spending caps enforced by a ZK circuit and an escrow. | Policy here is public ENS records and the caller can be anyone. The two are complementary. |

**The combination we believe is new:** ENS text records as **enforced, on-chain policy** (read in `receive()` and failing closed), the ENS name as a **transferable revenue asset**, a fee that exists **only for beating a plain Uniswap swap**, and an on-chain win-rate scorecard with auto-demotion that agents rank by. Strategies become small businesses that people and agents call by name.

## Honest limits

- **ETH in only.** Each strategy swaps native ETH to one output token (USDC on Sepolia). ERC-20 input (via permit) is roadmap. <!-- FILL: update if ERC-20 in lands -->
- **Testnet only.** Everything runs on Sepolia: ENSv2 Sepolia, the Uniswap v4 Sepolia pools and Chainlink's Sepolia ETH/USD feed. Thin testnet pools mean prices and uplift numbers are not mainnet-realistic.
- **Bloxchain guarded tier: cut.** The time-locked "guarded" owner (the plan was Bloxchain's governed accounts) was not built in time. Every demo strategy is EOA-owned and labelled creator-controlled; the hard caps are the anti-rug guarantee today. We do not claim the Bloxchain prize.
- **The oracle is a freshness gate, not the price floor.** The floor comes from the Uniswap pool's own spot price and the slippage record. Chainlink is used to reject stale-oracle conditions (`ORACLE_STALE`) and to log `oracleOut` for price-quality display, because Sepolia pool prices can sit far from the real ETH price.
- **The benchmark is a mid-price quote,** not a simulated swap (price impact ignored). It favours the plain swap, so wins are conservative.
- **Uplift today comes from fee-tier choice.** The demo strategies are simple routes. The fee mechanism, scorecard and demotion are general; the strategies are not sophisticated yet.
- **Senders need enough gas.** `receive()` does real work, so senders that forward only 2300 gas (Solidity `transfer`) will fail. Wallets estimate this automatically. Output goes to `msg.sender`: **do not send from an exchange withdrawal**, because the tokens would go to the exchange's hot wallet.
- **ENS app editing.** Records live in our own resolver contract (`Send2TradeNames`). Whether the official ENS app's record editor can write to it on ENSv2 Sepolia depends on that app; the web app and `cast send <names> "setText(bytes32,string,string)"` always work. <!-- FILL: confirm ENS app edit result -->

## AI attribution

**Built with Claude (Anthropic).** ETHGlobal asks every team to say where AI was used:

- **Spec and planning:** the product spec came from Nick's brother, via Nick, and is committed as [docs/SPEC-v3.md](docs/SPEC-v3.md).
- **Code:** the contracts (`src/`, `test/`, `script/`), the agent and MCP server (`agent/`), the web app (`web/`), and this README, `docs/` and `film/` were written by Claude (Claude Code, model Claude Opus) working as build agents under Nick's direction. Nick set the requirements, approved the pay-for-uplift design, chose the scope cuts, and ran the deployments and the review.
- **Reused code:** some web UI primitives (icons, state components) come from Nick's earlier MIT project Seter (same author), as noted in `web/src/ui.tsx`.
- **At runtime:** the optional `--llm` mode of the client agent uses Claude Haiku to pick tools from a plain-language request. The key is read from a local file and never logged.

## License

MIT, Copyright (c) 2026 Nivesh Gajengi. See [LICENSE](LICENSE).
