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
| `src/Send2TradeNames.sol` | The ENS resolver for `send2trade.eth` (ENSIP-10 wildcard plus direct `addr`/`text`) and the subname registry. `createStrategy` is permissionless: the caller owns the new name and its fees. Only the name owner can edit its records. |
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

   *What the uplift comes from today:* each demo strategy routes to a different Uniswap v4 fee tier. `eth-to-usdc` uses the 0.05% pool, whose lower LP fee can beat the 0.30% default; on Sepolia it won its first live fill (+3 bps, fee paid) and lost its second (-9 bps, fee waived), because that thin pool's price had moved. The scorecard records both honestly. `fast-lane` uses the 0.30% pool itself, so it can never beat the benchmark and never earns a fee. That makes it a live example of the fee waiver and of demotion. Richer strategies (split routes, limit names, timing) are roadmap.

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
| `unlock` from `receive()` | [src/StrategyRouter.sol#L122](src/StrategyRouter.sol#L122) |
| `unlockCallback`: `swap`, `settle`, `take` (output to the sender, fee to the router) | [src/StrategyRouter.sol#L135-L155](src/StrategyRouter.sol#L135-L155) |
| Price floor from v4 `StateView.getSlot0` | [src/StrategyRouter.sol#L337](src/StrategyRouter.sol#L337), [#L347](src/StrategyRouter.sol#L347) |
| Benchmark "plain swap" quote on the default 0.30% pool | [src/StrategyRouter.sol#L168](src/StrategyRouter.sol#L168) |
| Performance fee on the uplift | [src/StrategyRouter.sol#L159](src/StrategyRouter.sol#L159) |

Developer feedback for the Uniswap prize is in [FEEDBACK.md](FEEDBACK.md) <!-- FILL: FEEDBACK.md (required by Uniswap; not written yet) -->.

## Deployments (Sepolia)

| Contract / name | Address | Deploy tx |
|---|---|---|
| `send2trade.eth` (ENSv2 Sepolia, owner = deployer) | [`0x60d03151C4Afc6137c21F1dA650Cea8E81A2be65`](https://sepolia.etherscan.io/address/0x60d03151C4Afc6137c21F1dA650Cea8E81A2be65) is its resolver | [`0xcddf4c64…0697`](https://sepolia.etherscan.io/tx/0xcddf4c648deb985893252c97abbd186ee8a2fa56c2e37188761389e44b6d0697) |
| `Send2TradeNames` (resolver + subname registry + factory) | [`0x60d03151C4Afc6137c21F1dA650Cea8E81A2be65`](https://sepolia.etherscan.io/address/0x60d03151C4Afc6137c21F1dA650Cea8E81A2be65) | [`0x6a93b982…97bb`](https://sepolia.etherscan.io/tx/0x6a93b9822f7ace61e42db38340ca0f8dc4300954cb52bd351bf10d9478a097bb) |
| `StrategyRouter` implementation | [`0xf6De9B44025012910c5f249F2615D7D8Ef40b2fC`](https://sepolia.etherscan.io/address/0xf6De9B44025012910c5f249F2615D7D8Ef40b2fC) | [`0x2e06c2e1…e677`](https://sepolia.etherscan.io/tx/0x2e06c2e11370b1e0791000e9f8bf9e32d8316f522f287de0009998619272e677) |
| `eth-to-usdc.send2trade.eth` router (v4 0.05% pool) | [`0xd164B9397e18692eE528a13Ac928bF17a138b43f`](https://sepolia.etherscan.io/address/0xd164B9397e18692eE528a13Ac928bF17a138b43f) | [`0xaae1ef79…825e`](https://sepolia.etherscan.io/tx/0xaae1ef7964213152345896ab97c13aa58907f085fbb26e9f4e757428e070825e) |
| `tight-guard.send2trade.eth` router (v4 0.01% pool) | [`0xD2F826EA68721E72288ea928Abc6A2Af9C98811a`](https://sepolia.etherscan.io/address/0xD2F826EA68721E72288ea928Abc6A2Af9C98811a) | [`0x7a175ee8…5ac0`](https://sepolia.etherscan.io/tx/0x7a175ee8340f61162c04f9e7a82929693f7b8d62ee25f79a9bf312728a845ac0) |
| `fast-lane.send2trade.eth` router (v4 0.30% pool) | [`0xe687d751c3F2C5c2eB76DAd9d869F14B810aCd57`](https://sepolia.etherscan.io/address/0xe687d751c3F2C5c2eB76DAd9d869F14B810aCd57) | [`0xb651ddd4…77bb`](https://sepolia.etherscan.io/tx/0xb651ddd44d114e6650bf46e2e719a3c38114e42359a517e060d0288d0c5677bb) |
| `ScoutAgent` (on-chain agent caller) | [`0x1cEc667423422CDeE96eEb6a3FFCD956D7EC9D56`](https://sepolia.etherscan.io/address/0x1cEc667423422CDeE96eEb6a3FFCD956D7EC9D56) | [`0xd85909d4…e6b1`](https://sepolia.etherscan.io/tx/0xd85909d403ea7ebfad4f60a2cffac1441f18ff6b5a4915e4ac9b2ea156a3e6b1) |

External (official Sepolia deployments we call): Uniswap v4 PoolManager [`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`](https://sepolia.etherscan.io/address/0xE03A1074c86CFeDd5C142C4F04F1a1536e203543), StateView [`0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C`](https://sepolia.etherscan.io/address/0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C); ENSv2 ETHRegistrar [`0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3`](https://sepolia.etherscan.io/address/0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3), .eth registry [`0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`](https://sepolia.etherscan.io/address/0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4), UniversalResolver [`0x24E1D8e068620B647CA097f961A61055f4f42D72`](https://sepolia.etherscan.io/address/0x24E1D8e068620B647CA097f961A61055f4f42D72); Chainlink ETH/USD [`0x694AA1769357215DE4FAC081bf1f309aDC325306`](https://sepolia.etherscan.io/address/0x694AA1769357215DE4FAC081bf1f309aDC325306); Circle test USDC [`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`](https://sepolia.etherscan.io/address/0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238). Sources: Uniswap v4 deployments page (developers.uniswap.org) and the "Sepolia (ENSv2)" table on docs.ens.domains/learn/deployments.

**Why ENSv2.** On Sepolia the ENSv1 contracts are marked legacy by ENS: the v1 `ETHRegistrarController` is no longer an authorised controller of the BaseRegistrar (we checked `controllers()` on-chain), so new v1 `.eth` names can't be registered. `send2trade.eth` is registered on the ENSv2 `ETHRegistrar` (paid in ENSv2's Sepolia MockUSDC) with `Send2TradeNames` as its resolver, and the ENSv2 Universal Resolver resolves every subname through it (ENSIP-10 wildcard).

Machine-readable: [`deployments/sepolia.json`](deployments/sepolia.json) (addresses, ENS names and nodes, ABI paths in `deployments/abi/`).

## On-chain proofs

Every row is a real Sepolia transaction. Each send went to the address the ENSv2 Universal Resolver returned for the name at that moment ([`script/live-run.sh`](script/live-run.sh)); the raw receipts, decoded events and balance deltas are in [`docs/proof/live-run.jsonl`](docs/proof/live-run.jsonl).

| Step | Tx | What happened on-chain |
|---|---|---|
| Green: 0.005 ETH sent to `eth-to-usdc.send2trade.eth` | [`0x62d3b287…c51b`](https://sepolia.etherscan.io/tx/0x62d3b287ff782d1ebc45e9469fe94ed37ffda78f8b490bb2eb171cd7c426c51b) | Executed: out 233.611505 USDC vs benchmark 233.525823, fee 0.042841 USDC. |
| Red: 0.02 ETH to `tight-guard.send2trade.eth` (cap 0.01) | [`0x6431ec3f…4728`](https://sepolia.etherscan.io/tx/0x6431ec3f867e25a1e609654b54b0cf3d445f94d10d9a8ca272535da506b34728) | Rejected `OVER_MAX_ETH`, 0.02 ETH refunded in the same tx. |
| Live edit: owner raises `tight-guard` `s2t.maxEth` to 0.03 | [`0x28461bca…8589`](https://sepolia.etherscan.io/tx/0x28461bca7c785f421d0e544e5ea985ac1ea40bcd4876a3341552b5c816688589) | `s2t.maxEth` set to `0.03`, read back through the Universal Resolver: `0.03`. |
| Resend: same 0.02 ETH to `tight-guard` passes | [`0x3a3a4592…a894`](https://sepolia.etherscan.io/tx/0x3a3a4592d26db00474623bfab146151818b4257a7be3f5a277f1a1aba708a894) | Executed: out 933.884987 USDC vs benchmark 934.103295, fee 0.000000 USDC; FeeWaived. |
| Fee waiver: 0.004 ETH to `fast-lane` (trades on the benchmark pool) | [`0x1c802654…5ee7`](https://sepolia.etherscan.io/tx/0x1c80265403baa413f4e10e2f03c3878994650028c477b46f17c350830b875ee7) | Executed: out 186.796586 USDC vs benchmark 186.820658, fee 0.000000 USDC; FeeWaived. |
| Agent to agent: `ScoutAgent.route("send2trade")` with 0.015 ETH | [`0xf7b6552c…a569`](https://sepolia.etherscan.io/tx/0xf7b6552ceb852c061b97e9fefb39fbd8a240c536ce4d52ed399a287e37b4a569) | Executed: out 700.338057 USDC vs benchmark 700.396935, fee 0.000000 USDC; FeeWaived; Routed by ScoutAgent. The scout read the list and every policy from ENS, previewed all three routers, and picked `tight-guard` (its cap was 0.03 at that moment, and its 0.01% pool gave the best guaranteed output). |
| MCP client agent (Claude Haiku over `send2trade-mcp`) paid `eth-to-usdc` by name, 0.0055 ETH | [`0xbf64b998…907e`](https://sepolia.etherscan.io/tx/0xbf64b998f94b92b62b78af9063c7e6906e896d351d82d275c0dd84bf5b49907e) | Trace: [docs/proof/agent-2026-12-06T14-03-06-218Z.json](docs/proof/agent-2026-12-06T14-03-06-218Z.json) |
| Restore: `tight-guard` `s2t.maxEth` back to 0.01 (so the film can repeat red → edit → pass) | [`0x4e7bb701…540d`](https://sepolia.etherscan.io/tx/0x4e7bb7011c9c1bbc30c203c6a20d54ae068308f9786d82f36b216d49c660540d) | `s2t.maxEth` set to `0.01`, read back through the Universal Resolver: `0.01`. |
| Demotion run 1/4: 0.0005 ETH to `fast-lane` | [`0x30c20b60…3386`](https://sepolia.etherscan.io/tx/0x30c20b605f2c4c1b955a62aacb7df5da5c440413d59e4e5a00a89ba642033386) | Executed: out 23.346188 USDC vs benchmark 23.346563, fee 0.000000 USDC; FeeWaived. |
| Demotion run 2/4: 0.0005 ETH to `fast-lane` | [`0x9dfc9e4e…950b`](https://sepolia.etherscan.io/tx/0x9dfc9e4e68551bca5d2f64da7c869703aeb379fdbc3462c1aea42bd11784950b) | Executed: out 23.345436 USDC vs benchmark 23.345811, fee 0.000000 USDC; FeeWaived. |
| Demotion run 3/4: 0.0005 ETH to `fast-lane` | [`0x767e0f21…71d8`](https://sepolia.etherscan.io/tx/0x767e0f21d6a0af69bde359963f649e865ba1e33abd491171e7116377288471d8) | Executed: out 23.344684 USDC vs benchmark 23.345060, fee 0.000000 USDC; FeeWaived. |
| Demotion run 4/4: 0.0005 ETH to `fast-lane` | [`0x66d5712a…64ff`](https://sepolia.etherscan.io/tx/0x66d5712a29340ca11e4cd4560637cee6fe61f14a335c819767e1a6112d1964ff) | Executed: out 23.343932 USDC vs benchmark 23.344308, fee 0.000000 USDC; FeeWaived; **Demoted** (executions 5, wins 0). |

The track records are readable by any ENS client as text records. Snapshot through the Universal Resolver after the run: [`docs/proof/ens-snapshot.json`](docs/proof/ens-snapshot.json). At block 12282696: `eth-to-usdc` 2 executions / 1 win, `tight-guard` 2 executions / 0 wins / 1 rejection, `fast-lane` 5 executions / 0 wins / **demoted**. Refresh with `script/ens-snapshot.sh`.

Note on prices: Sepolia's v4 ETH/USDC pools trade near 46,700 USDC per ETH, while Chainlink's Sepolia ETH/USD feed reads about $1,417. That is why the floor and the benchmark come from the pools themselves (StateView), and `oracleOut` in `Executed` is informational; the oracle is only enforced for freshness (`ORACLE_STALE`).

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
forge test -vv        # 24 tests on a Sepolia fork (reads SEPOLIA_RPC_URL): live Uniswap v4, ENSv2, Chainlink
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
