# Send2Trade: Build Spec v3 (target 9/10). Source: Nick's brother (Dec 6 2026), via Nick
Deadline: ETHGlobal Agentic Markets, submissions close **Dec 6 2026 17:00 UTC**. Code + live proofs by **16:00 UTC**, film + submit after.
Anything marked [verify] must be checked before it goes in the README.

## 1. Novelty pillars
1. **ENS records enforced on-chain.** The router reads its policy (maxEth, feeBps, maxSlippageBps) from the strategy's ENS text records at execution time. ENS is the config, not metadata.
2. **The ENS name is the revenue asset.** Creator fees go to whoever currently owns the subname. Transfer the name = transfer the strategy's earnings.
3. **Trust tiers (Bloxchain)** [verify; 20-min hard gate]: creator-controlled (instant edits, ⚠ badge) vs guarded (policy changes time-locked + visible before they apply, 🔒 badge). Anti-rug story. If the gate fails, cut it and say so in the README.
4. **Callable by name from any wallet or any AI agent.** MetaMask sends ETH to a .eth name; an MCP server lets an AI agent discover and pay strategies by name.

## 2. Feature plan
Core: Router (receive(), policy check, Uniswap swap, events, same-tx refund + pull-escrow fallback) · ENS subnames + on-chain policy read · fee to the ENS name owner · oracle price floor + daily-volume circuit breaker · preview() view · UI (cards, X-Ray pipeline, audit log, scorecard).
Differentiator: Bloxchain-guarded owner for one strategy (hard gate) · MCP server + client agent.
Stretch: strategy factory + "Fork" button · sender's primary ENS name in the audit log.
Roadmap only: lastReceipt record writes, per-user wildcard subnames (CCIP-Read), limit-order names (limit-2800.send2trade.eth), ERC-20 via permit.
Cut rule: if behind at 2:30 into the build, drop Bloxchain first, then MCP polish. NEVER drop the green, red and live-edit demo flows.

## 3. Architecture
Caller (MetaMask / hardware wallet / AI agent via MCP) → resolves `<strategy>.send2trade.eth` (addr → StrategyRouter clone; text → s2t.* policy; owner → creator EOA or guarded account) → plain ETH tx to receive() → router: (a) read policy from ENS on-chain, fail closed if unreadable; (b) checks → Reason; (c) fee → owner(node) (pull fallback); (d) oracle-derived amountOutMin; (e) Uniswap swap → tokens to msg.sender; (f) emit Executed/Rejected, refund ETH on reject. Events → UI (viem watchContractEvent) and MCP tools.

## 4. ENS record schema
| Key | Read by | Notes |
|---|---|---|
| s2t.maxEth | router on-chain | decimal string, e.g. 0.01 |
| s2t.feeBps | router on-chain | contract hard-caps at 100 bps |
| s2t.maxSlippageBps | router on-chain | contract-side upper bound |
| s2t.tokenOut | UI/agents | display only; real token immutable in router |
| s2t.dailyCapEth | UI, router mirror | circuit breaker |
| description, agent endpoint, payment-preference keys | UI/agents | ENSIP-25/26/31, ERC-7930 [verify]; else own keys |
Gotcha: wrapped subnames → registry owner is NameWrapper; use NameWrapper.ownerOf(uint256(node)), fall back to the registry. (If the target ENS is ENSv2, use its equivalent owner lookup.)

## 5. Contract spec
```solidity
interface IStrategyRouter {
  enum Reason { OK, PAUSED, OVER_MAX_ETH, DAILY_CAP, ORACLE_STALE, SLIPPAGE_OR_SWAP_FAIL }
  function initialize(bytes32 ensNode, address tokenOut, uint24 poolFee) external;
  receive() external payable;
  function preview(address sender, uint256 ethIn) external view returns (Reason, uint256 minOut, uint256 fee);
  function claimRefund() external;   // pull escrow for contract/CEX senders
  function claimFees() external;     // pull fallback for name owner
  event Executed(address indexed sender, uint256 ethIn, uint256 fee, uint256 amountOut, uint256 oracleOut);
  event Rejected(address indexed sender, uint256 ethIn, Reason reason);
}
```
receive(): nonReentrant; read policy via registry → resolver → text(node,key) with one _parseDecimal(string, decimals); checks in order (paused, maxEth, daily cap, oracle freshness) → Reason; pass: fee to name owner, minOut = oracleOut × (1 − slippageBps) (Chainlink ETH/USD), wrap + swap in try/catch, tokens to msg.sender; any failure: emit Rejected and refund ETH in the same tx; if the refund call fails, credit refunds[sender].
Invariants (README): feeBps ≤ 100 hard cap + hard-coded absolute maxEth ceiling; no admin function can move user funds; router holds no ETH between txs except escrow; missing/unparseable record = reject (fail closed); CEI around every ETH send.
Testnet risk: if the Sepolia pool price is far from the oracle, the floor rejects every swap. Check at hour 0; if they diverge, use QuoterV2 (or the v4 quoter) as reference and call the oracle check "advisory" in the README.

## 6. Bloxchain (20-min hard gate) [verify]
Needs: mint a guarded account on the target chain; it can call an arbitrary target with an allowlisted selector; time-delay/multi-step workflow. Design: fast-lane.send2trade.eth owned by the guarded account; policy edits go through the time-locked flow; UI shows a "Pending policy change" banner with countdown + 🔒 badge; tight-guard stays EOA-owned (⚠ Creator-controlled) so the ENS-app live edit works. If the gate fails: cut, README honest.

## 7. Uniswap
Swap on the version that has a liquid Sepolia pool [verify address + pool + fee tier]; hour-0 quote check. README links router, pool and the swap line numbers. Executed.oracleOut lets the UI show price quality (executed vs oracle, bps).

## 8. Agent layer
MCP server `send2trade-mcp`: list_strategies() (read ENS records for known names), inspect(name) (records, owner, trust tier, scorecard), simulate(name, ethAmount) (preview()), execute(name, ethAmount) (send ETH to the name; testnet-only guard + per-call max via env). Client agent: same library + selection rule (filter maxEth ≥ amount, rank by fee + price quality); optionally Claude picks from a plain-language request (Haiku via ~/.config/grokbot/anthropic.env, never print the key).

## 9. Frontend
Dark terminal look, one screen, three zones: marketplace cards (name, fee, max, trust badge, live ENS record drawer, EIP-681 link + QR, "Run via Client Agent", pending-change banner); X-Ray pipeline (Caller → ENS read → Policy → Uniswap → Receipt) driven by real events, with a pre-flight mode animating preview(); audit log + scorecard (allowed/rejected hashes side by side, success rate, volume, avg price quality, sender's primary ENS name). 375 px and desktop, no overflow.

## 10. Repo
contracts (Foundry: src/, test/), script/ (deploy, setRecords, seedStrategies), agent/ (core, mcp-server, cli), web/, README.md (architecture, invariants, limitations, contract links), docs/SUBMISSION.md (paste-ready ETHGlobal fields + AI-use attribution: built with Claude).
Deployed addresses go in `deployments/sepolia.json` (written by the contracts builder, read by agent + web).

## 12. Demo script (~3 min)
Green: 0.005 ETH from MetaMask to eth-to-usdc.send2trade.eth → pipeline lights up, swap lands, scorecard updates. Red: 0.05 ETH to tight-guard.send2trade.eth (cap 0.01) → stops at Policy with OVER_MAX_ETH, refunded same tx. Live edit: raise s2t.maxEth in the ENS app, resend → passes. Guarded: propose a change on fast-lane → pending banner, can't apply until the delay ends. Agent: AI agent via MCP asked to swap 0.03 ETH → skips strategies that can't take it, picks the best, pays by name.

## 13. Judge Q&A
Rug? Hard caps (fee ≤ 100 bps, absolute max), fail-closed reads, time-locked policy for guarded strategies; creator-controlled ones labelled. Why is the name valuable? Fees follow the owner; strategies are tradable. Why not x402? No server, any wallet can call, policy enforced on-chain.
