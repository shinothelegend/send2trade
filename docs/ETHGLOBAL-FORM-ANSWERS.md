# Send2Trade: ETHGlobal Agentic Markets form answers (paste-ready)

**Deadline: Sun Dec 6 2026, 17:00 UTC (22:30 IST).** Submit from the account that owns the project; add teammates on the Team page.

---

## 1. Create project
| Field | Answer |
|---|---|
| Project name | `Send2Trade` |
| Category | `DeFi` |
| Emoji | 🚀 |
| Guidelines popup | Tick all 7 boxes (you confirm them yourself), then **Create project** |

## 2. Track
**Continuity.** A few small web UI parts are reused from our earlier MIT project (Seter). Classic requires everything from scratch and would drop partner-prize eligibility.

## 3. Links
| Field | Answer |
|---|---|
| GitHub repository (public) | https://github.com/nickthelegend/send2trade |
| Live demo | https://send2trade.vercel.app |
| Demo video | Upload `send2trade.mp4` (3:43, 1080p, no music) on the ETHGlobal project page |
| Contracts / deployments | README → Deployments; `deployments/sepolia.json` |

## 4. Short description (≤ 100 characters)
```
Send ETH to a strategy's ENS name. Policy enforced on-chain; paid only for beating a plain swap.
```

## 5. Description
```
Send2Trade turns a trading strategy into a small business that lives on an ENS name.

To use one, you send ETH to its name: one plain transfer from any wallet or AI agent. No app, no SDK, no chat. eth-to-usdc.send2trade.eth resolves (ENSv2, Sepolia) to that strategy's router contract. In the same transaction, the router reads the strategy's rules from the name's own ENS text records (s2t.maxEth, s2t.feeBps, s2t.maxSlippageBps, s2t.dailyCapEth, s2t.paused), checks the trade, swaps on Uniswap v4 with a price floor and sends the USDC back. If any rule fails, it refunds the ETH in the same transaction with a reason (OVER_MAX_ETH, DAILY_CAP, LIMIT_NOT_MET...). Missing or garbled records fail closed.

ENS is the config, not decoration: edit s2t.maxEth and the very next transfer is judged by the new value. Fees go to whoever owns the ENS name at execution time, so transferring the name transfers the strategy's earnings.

Creators get paid only when they beat a plain Uniswap swap. Every fill is compared with a plain swap on the default 0.30% pool at the same moment; the fee is a share of the uplift (capped by the record and a hard 1% ceiling). No uplift, no fee. An on-chain scorecard tracks wins and uplift, and strategies that keep losing are demoted.

Best-execution guarantee: a creator can bond USDC so their strategy is "never worse than a plain swap, or the creator pays the difference" - a losing fill is topped up from the bond in the same transaction (unbonding is time-locked).

Limit-order names: a strategy can carry a price floor (s2t.minUsdcPerEth); below it the send is refunded with LIMIT_NOT_MET, so a name can work like a standing limit order.

Strategies are businesses you can fork: forking mints your own name with your own limits, and the parent's owner earns a 20% royalty on every fee the fork makes.

Agents are first-class callers: an MCP server lets any AI agent list strategies from ENS, inspect their live records and scorecards, simulate, and pay by name; a Claude agent picks the best strategy by on-chain win rate, can create a new strategy from one sentence (refusing unsafe requests), and publishes an on-chain note of each decision with a hash of its full reasoning. An on-chain ScoutAgent does the same from a contract.

Hard guarantees: fee ≤ 100 bps whatever the record says, an absolute 0.1 ETH per-send ceiling, fail-closed policy reads, no admin function that can move user funds, same-tx refunds with a pull-escrow fallback.
```

## 6. How it's made
```
Contracts (Solidity 0.8.26, Foundry, via-IR):
- StrategyRouter: one EIP-1167 clone per strategy name; receive() is the product. It finds its resolver through the ENSv2 .eth registry, reads text(node,"s2t.*") and the name's owner on-chain, runs the checks (paused, maxEth + hard ceiling, daily cap, limit floor, Chainlink ETH/USD freshness), then calls PoolManager.unlock and swaps native ETH -> USDC inside unlockCallback (swap/settle/take) on a Uniswap v4 pool, with a price floor from StateView.getSlot0 and the slippage record. Rejections refund in the same tx; if the sender can't receive ETH, a pull escrow holds it.
- Pay-for-uplift: the benchmark is a plain swap on the default 0.30% v4 pool at the same moment; the performance fee (share of the uplift) is taken in USDC with a second take and paid to the ENS name's current owner; FeeWaived when there's no uplift; scorecard + demotion on-chain. eth-to-usdc quotes all four ETH/USDC v4 fee tiers at execution and swaps on the best (TierChosen).
- Best-execution guarantee: owners bond USDC; GuaranteePaid tops up a losing fill from the bond in the same tx; two-step time-locked unbond; s2t.guaranteed / s2t.bond records computed live.
- Send2TradeNames: our ENSv2 resolver + subname registry + clone factory (ENSIP-10 resolve(), addr/text). createStrategy and forkStrategy are permissionless; forks pay a 20% royalty to the parent's owner. The resolver serves computed records (executions, rejections, volume, owner, strategy list), so any ENS client reads a strategy's live track record.
- ScoutAgent: an on-chain agent that discovers strategies through ENS, ranks them with router.preview() and the scorecard, and pays the winner by plain transfer.
- 35 Foundry tests on a Sepolia fork against the real Uniswap v4 PoolManager/StateView, ENSv2 registry/Universal Resolver and Chainlink. No mocks.

Agent layer (TypeScript, viem, @modelcontextprotocol/sdk): send2trade-mcp (list_strategies, inspect, simulate, execute, fork, create_strategy, list_runs). The client agent uses Claude Haiku to choose tools from a plain-language request, ranks by on-chain win rate and uplift (guaranteed strategies first at equal rank), and writes an on-chain decision note (summary + keccak of the full reasoning). Create-by-chat turns one sentence into a validated, forked strategy within the hard caps.

Web (React 19 + Vite + viem), hosted on Vercel: one simple page - send ETH to a name, a 5-step progress line from real events (Name -> Policy -> Uniswap -> Beat plain swap? -> Done), one result card, the strategy list (win rate, fee, max, guarantee shield, limit tag), an agent box (Swap / Create), and shareable receipts.

Partner tech: ENSv2 on Sepolia (registry, registrar, Universal Resolver, our ENSIP-10 resolver) and Uniswap v4 (PoolManager, StateView). Chainlink ETH/USD as a freshness gate.

Hacky bits: the router parses decimal strings from ENS text records on-chain, strictly and failing closed; each clone finds its own policy by asking the ENSv2 registry for its parent's resolver at execution time; the resolver answers text() for keys nobody set, computed from live router state; Sepolia pool prices are far from the real ETH price, so Chainlink is a staleness gate, not the floor; Forge underestimates contract-creation gas on Sepolia, so deploys use the node's estimate.

Everything is live on Sepolia: green fill, red refund, live ENS edit then pass, fee waivers, a fork paying both owners, a name transfer moving the fee, a ScoutAgent route, an on-chain demotion, a bond top-up, a limit refusal then fill, create-by-chat, and Claude Haiku MCP runs paying by name. Every tx is linked in the README.
```

## 7. Partner prizes (select these 2)
| Prize | Why it qualifies |
|---|---|
| **ENS: Best Integration of AI Agents with ENSv2** | Names on ENSv2 Sepolia resolve to the strategy routers; text records are the policy the contract enforces on-chain; strategies are discovered by agents through ENS (`s2t.strategies`); live demo https://send2trade.vercel.app |
| **Uniswap Foundation** (Continuity variant on the Continuity track) | Every fill is a real Uniswap v4 PoolManager swap; README has the exact-lines table; `FEEDBACK.md` is in the repo. **After submitting, file the Uniswap Developer Feedback Form with the link to FEEDBACK.md.** |
Don't select: Bloxchain/ParticleCS (no Bloxchain code), Tachi (Bitcoin Signet), Hedera (not on Hedera).

## 8. Tech tags
```
Solidity, Foundry, Uniswap v4, ENS, ENSv2, MCP, TypeScript, viem, React, Vite, Vercel, Chainlink, Sepolia, Claude
```

## 9. AI use (paste if asked)
```
Built with Claude (Anthropic). The idea and the build spec (docs/SPEC-v3.md) are ours; Claude Code agents (Claude Opus) wrote the Solidity contracts, fork tests, deploy scripts, the MCP server and client agent, the web app, the README and the demo-film scripts under our direction, and ran the Sepolia deployments and live proof transactions with testnet keys. We chose the product, the scope and the pay-for-uplift design and reviewed the output. The demo video's voiceover is AI-generated (ElevenLabs). Some web UI primitives come from our earlier MIT project Seter (credited in the code). At runtime the agent uses Claude Haiku to choose MCP tool calls.
```

## 10. After submitting
1. File the **Uniswap Developer Feedback Form** with https://github.com/nickthelegend/send2trade/blob/main/FEEDBACK.md
2. Add teammates on the Team page.
