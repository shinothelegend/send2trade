# ETHGlobal Agentic Markets: submission fields (paste-ready)

Deadline: **Sun Dec 6 2026, 17:00 UTC** (12:00 pm EST). Late submissions are not accepted.
Video: **2–4 minutes**. The upload rejects anything shorter or longer.

---

## Before you paste: decisions only Nick can make

1. **Track.** Classic "From Scratch" requires all work to begin after Dec 3 17:00 UTC. The repo's first commit is Dec 6 2026, but `web/src/ui.tsx` reuses icons and state primitives from Seter, Nick's earlier MIT project. Projects with pre-event code "won't qualify for partner prizes or the Finalist category" on Classic. Two options:
   - Pick Classic and disclose the reused primitives (a few small UI components, credited in the README).
   - Pick Continuity, where the reuse is clearly allowed but some prizes may be Continuity-only or excluded.

   The track choice is one-time. Ask in the ETHGlobal Discord if unsure.
2. **Partner prizes:** up to 3. See the table at the bottom. The recommendation is **ENS + Uniswap Foundation**, and only those two unless their checklists are met.
3. **Repo public** before submitting. Repo URL and live demo URL go in below.

---

## Project name

```
Send2Trade
```

## Short description (≤ 100 characters; this one is 96)

```
Send ETH to a strategy's ENS name. Policy enforced on-chain; paid only for beating a plain swap.
```

## Long description

```
Send2Trade turns a trading strategy into a small business that lives on an ENS name.

To use it, you send ETH to the name: one plain transfer from MetaMask, a hardware wallet or an AI agent. eth-to-usdc.send2trade.eth resolves (ENSv2, Sepolia) to that strategy's router contract. In the same transaction, the router reads the strategy's rules from the name's own ENS text records (s2t.maxEth, s2t.feeBps, s2t.maxSlippageBps, s2t.dailyCapEth, s2t.paused), checks the trade against them, swaps on Uniswap v4 with a price floor and sends the USDC back to the sender. If any rule fails, the router emits a reason (OVER_MAX_ETH, DAILY_CAP, ORACLE_STALE, POLICY_UNREADABLE...) and refunds the ETH in the same transaction. If a record is missing or garbled, it fails closed.

ENS is the config, not decoration. Edit s2t.maxEth and the very next transfer is judged by the new value. Fees go to whoever owns the ENS name at execution time, so transferring the name transfers the strategy's earnings.

Creators get paid only when they beat a plain Uniswap swap. The router compares every fill against a benchmark: a plain swap on the default 0.30% pool at the same moment. The fee is a share of the uplift, capped by the name's feeBps record and by a hard 1% ceiling in the contract. With no uplift there is no fee. Every fill updates an on-chain scorecard (wins, uplift, rejections). A strategy whose win rate falls under 40% after 5 trades is demoted on-chain.

Strategies can be forked like businesses. forkStrategy mints a new name for the caller (e.g. eth-to-usdc-pro.send2trade.eth), clones the router, copies the parent's policy records (overrides checked against the hard caps), and pays the parent name's owner a 20% royalty on every fee the fork earns, in the same transaction.

Agents are first-class callers. The send2trade-mcp server lets any MCP client (Claude, etc.) list strategies from ENS, inspect their live records and scorecard, simulate an amount with the router's own preview(), and pay by name. An on-chain ScoutAgent does the same from a contract: it reads the strategy list from ENS, skips strategies that would refuse the amount, ranks demoted ones last and pays the best one with a plain transfer.

Hard guarantees: fee ≤ 100 bps whatever the record says, an absolute 0.1 ETH per-send ceiling, fail-closed policy reads, no admin function that can move user funds, and same-tx refunds with a pull-escrow fallback.
```

## How it's made

```
Contracts (Solidity 0.8.26, Foundry, via-IR):
- StrategyRouter: one EIP-1167 clone per strategy name. receive() is the whole product. It finds the resolver through the ENSv2 .eth registry (getResolver("send2trade")), reads text(node, "s2t.*") and the name's owner on-chain, and runs the checks in order (paused, maxEth plus a hard-coded absolute ceiling, daily cap, Chainlink ETH/USD freshness). It then calls PoolManager.unlock and swaps native ETH -> USDC inside unlockCallback (swap / settle / take) on a Uniswap v4 pool, with a sqrtPriceLimit and an output floor derived from the pool's StateView.getSlot0 and the slippage record. Rejections and failed swaps refund in the same tx. If the sender can't receive ETH, the refund goes to a per-sender pull escrow.
- Pay-for-uplift: the router quotes a "plain swap" benchmark from the default 0.30% v4 pool's mid price (net of its LP fee) at the moment of the trade. The performance fee is min(50% of the uplift, feeBps of output). It is taken in USDC with a second PoolManager.take and paid to the ENS name's current owner. A FeeWaived event is emitted when there is no uplift. The scorecard and demotion (≥5 trades, win rate <40%) live on-chain.
- Send2TradeNames: our ENSv2 resolver for send2trade.eth plus the subname registry and clone factory. It implements ENSIP-10 resolve() (wildcard, multicall) and direct addr/text. createStrategy is permissionless: the caller owns the name and its fees, and only the owner can setText. The resolver also serves computed records (s2t.executions, s2t.rejections, s2t.volumeOut, s2t.owner, and s2t.strategies on the parent), so any ENS client can read a strategy's live track record.
- Forks: Send2TradeNames.forkStrategy(parent, label, maxEth, feeBps, maxSlippageBps) mints the subname for the caller, clones a router on the parent's pool setting, copies s2t.* records and stores the parent; the router splits each performance fee 80/20 between the fork's owner and the parent's owner (ForkRoyalty event).
- Best-tier routing: eth-to-usdc quotes all four ETH/USDC v4 pools (0.01/0.05/0.30/1%) at execution from StateView slot0 + active liquidity, swaps on the best and emits TierChosen; that is where its uplift over the 0.30% benchmark comes from.
- ScoutAgent: an on-chain agent that discovers strategies through ENS alone, ranks them by router.preview() and the on-chain scorecard, and pays the winner by plain transfer.
- Live on Sepolia: green fill, red refund, live ENS edit then pass, fee waivers, a fork whose first fill paid both owners, a name transfer after which the fee went to the new owner, a ScoutAgent route, an on-chain demotion after 5 losing fills (first deployment), and a Claude Haiku MCP run that paid eth-to-usdc.send2trade.eth by name. Every tx is linked in the README.
- Tests: 27 Foundry tests on a Sepolia fork, against the real Uniswap v4 PoolManager/StateView, the ENSv2 registry and Universal Resolver, and Chainlink. They cover green, red, live edit, fail-closed, escrow, fee math, fee waiver, demotion, ownership-follows-fees, forks and royalties, best-tier routing and the scout. No mocks.

Agent layer (TypeScript, viem, @modelcontextprotocol/sdk):
- send2trade-mcp (stdio) exposes list_strategies, inspect, simulate and execute. Everything is read live from Sepolia. execute is testnet-only, with a per-call ETH cap from env.
- The client agent is a real MCP client. It runs either a deterministic rule (filter by maxEth, simulate, rank by expected output after fees) or Claude Haiku driving the MCP tools from a plain-language request. Each run writes its full MCP trace to docs/proof.

Web (React 19 + Vite + viem): the marketplace cards show live ENS records, EIP-681 pay links and QR codes. The X-Ray pipeline (Caller -> ENS read -> Policy -> Uniswap -> Receipt) is driven by the routers' real on-chain events, alongside the audit log and scorecard. The core library is shared with the agent.

Partner tech: ENSv2 on Sepolia (registry, registrar, Universal Resolver, our own ENSIP-10 resolver) and Uniswap v4 (PoolManager, StateView). Chainlink ETH/USD is used as a freshness gate.

Hacky bits:
- The router parses decimal strings from ENS text records on-chain ("0.01" -> 1e16), strictly and failing closed.
- One router implementation is cloned per ENS name, and each clone finds its own policy by asking the ENSv2 registry for its parent's resolver at execution time, so a resolver swap also fails closed.
- The resolver answers text() for keys nobody ever set, computing them from the router's live state, which makes ENS the strategy's public track record.
- Sepolia pool prices are far from the real ETH price, so Chainlink is a staleness gate and a price-quality log, not the floor.

AI use: built with Claude (Anthropic). Claude Code agents wrote the contracts, agent, web app and docs under Nick's direction. The spec is committed at docs/SPEC-v3.md, and the README has a full AI-attribution section.
```

## Links

| Field | Value |
|---|---|
| GitHub repository | `<!-- FILL: https://github.com/nickthelegend/send2trade -->` (must be public) |
| Demo video (2–4 min) | `<!-- FILL: video URL -->` |
| Live demo | `<!-- FILL: live demo URL -->` (**required by ENS**: "a video alone won't qualify") |
| Contracts | see README → Deployments (`deployments/sepolia.json`) |

## Tech tags (suggested)

```
Solidity, Foundry, Uniswap v4, ENS, ENSv2, MCP, TypeScript, viem, React, Vite, Chainlink, Sepolia, Claude
```

---

## Partner prizes: what each one requires (from the live /prizes page, Dec 6)

Up to **3** partner prizes per submission. Select only the ones whose checklist is met at submission time.

| Partner prize | Select? | Requirements (as listed) | Our status |
|---|---|---|---|
| **ENS: Best Integration of AI Agents with ENSv2** ($5,000: 2k/1.5k/1k/500) | **Yes** | ENS must visibly improve agent identity/discoverability, "not just a cosmetic add-on". Names registered on **Sepolia or mainnet** and resolving (mainnet earns a bonus). **No hard-coded values.** **A working live demo link is required; a video alone won't qualify.** | Strategy names resolve through ENSv2 Sepolia; records are the enforced policy; discovery via the `s2t.strategies` record. Done: `send2trade.eth` is registered on the ENSv2 Sepolia registrar (tx `0xcddf4c64…0697`), and its subnames resolve through the Universal Resolver (README → On-chain proofs). **Still needed:** a hosted live demo URL. Also confirm the hosted web app reads strategies from ENS and `deployments/sepolia.json` rather than hard-coded values. |
| **Uniswap Foundation: Build with Uniswap** ($3,000: 1.5k/1k/500), or the $2,000 Continuity variant if on Continuity | **Yes** | Uses any part of the Uniswap stack. Public repo. A **`FEEDBACK.md`** in the repo, plus the **Uniswap Developer Feedback Form** filed with a link to it. The README must point to the exact contracts/lines used. | v4 PoolManager/StateView swap in `StrategyRouter`; the README has an exact-lines table. **Still needed:** `FEEDBACK.md` (not written yet; nobody owns it, so assign it) and Nick files the feedback form. |
| **ParticleCS: Best Governed Agentic App with Bloxchain** ($1,750) | **No** | Latest `@bloxchain/contracts` + SDK, at least one **governed Account** on a supported network, and a 2–4 min video showing an **allowed and a rejected action on-chain** through it. Root `FEEDBACK.md` + feedback form. | Not met: no Bloxchain code in the repo (the guarded tier was cut). Our allowed/rejected demo uses our own router, not a Bloxchain account. |
| **Tachi: Best Agentic App on Bitcoin with Tachi** ($1,750) | **No** | Contract deployed on **Tachi Bitcoin Signet**, an end-to-end flow with signet explorer links, and a README saying what is autonomous vs mocked, plus a security note. | Not met: Send2Trade is Ethereum Sepolia only (one chain per project). |
| Hedera prizes | No | Hedera accounts / Hedera testnet. | Not applicable. |

## AI-use attribution (paste if the form asks separately)

```
Built with Claude (Anthropic). Claude Code agents (Claude Opus) wrote the Solidity contracts, Foundry fork tests, deploy scripts, the MCP server and client agent, the React web app, the README and the demo-film scripts, working from the spec at docs/SPEC-v3.md under Nick's direction. Nick chose the product and the scope cuts, approved the pay-for-uplift design, reviewed the output; Claude ran the Sepolia deployments and live proof transactions with testnet keys. Some web UI primitives come from Nick's earlier MIT project Seter (credited in web/src/ui.tsx). At runtime, the optional --llm agent mode uses Claude Haiku to choose MCP tool calls.
```
