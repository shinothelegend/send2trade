# Send2Trade demo film (2–4 min)

ETHGlobal rejects videos shorter than 2:00 or longer than 4:00. The target is **~3:15**: about 380 words of narration at ~140 words/min, plus the time spent waiting on transactions.

House rules for this film:
- **Open on the live product.** The app is on screen from frame 1 and the narration states the problem over it.
- **Everything is real.** Every number on screen comes from Sepolia: the web app, the explorer, and a real agent run. Never type, edit or overlay fake values. Redact only with a visible box, and add captions only as captions.
- **Show the whole app.** Use full-width 1920×1080 app screens, not tight card zooms. If you zoom, measure the target box and keep z ≤ 1.35.
- **One look, product UI first.** The agent beat is the one terminal shot. It shows real stdout, rendered as it streams.

## How to record

```bash
pnpm --dir web dev                    # web app on http://127.0.0.1:5288 (vite.config.ts)
cd film && npm install                # playwright + viem (uses the installed Google Chrome; no browser download)
node record.mjs check                 # web up? deployment? wallet budget? current s2t.maxEth? (no txs)
node record.mjs all                   # records s01..s08 as separate raw takes (sends real Sepolia txs)
node record.mjs s03-green             # re-shoot one beat
node record.mjs reset                 # tight-guard s2t.maxEth back to 0.01 (owner tx) before another s05 take
```

- **Output.** Raw takes go to `/private/tmp/claude-501/s/250436157580/scratchpad/send2trade-film/` as `<shot>[-tabN]-<time>.webm`. `takes.jsonl` records every take's files, duration, tx hashes, UI status line and on-chain scorecards, so the edit can be checked against the chain.
- **Wallet.** The takes use a small **injected EIP-1193 film wallet**. It is a real signer, holding the testnet key from `.env` (`AGENT_PRIVATE_KEY` or `DEPLOYER_KEY`, never printed). It only pays Send2Trade routers, capped by `FILM_MAX_SEND_ETH`. It is not MetaMask, so **don't say "MetaMask" over these takes**; say "a wallet". For a MetaMask beat, Nick records it himself in his own browser.
- **Budget.** Run `check` first. The default amounts need ~0.037 Sepolia ETH (green 0.005 + resend 0.02 + agent 0.008 + gas; the red send is refunded). On Dec 6 at 14:05 UTC the deployer had ~0.0195 ETH, so either fund it or use the low-budget set: `GREEN_ETH=0.002 RED_ETH=0.011 NEW_MAX_ETH=0.012 AGENT_ETH=0.002`. Change the narration numbers to match.
- **Explorer.** The script uses Etherscan. If Etherscan shows a bot check, the script **does not touch it** and switches to Blockscout (`S2T_EXPLORER_FALLBACK`). If both show one, it skips the explorer beat and you record that beat by hand.
- **Live edit.** `S2T_EDIT_MODE=app` (the default) has the owner edit `s2t.maxEth` in the web app's **Edit policy** drawer. The app writes the record with `setTexts` and shows the value read back from ENS; the script then opens that tx on the explorer. This needs the film wallet to be the name owner (`DEPLOYER_KEY`). The wallet allows only `setText`/`setTexts` calls on `Send2TradeNames`, with no ETH attached. `S2T_EDIT_MODE=script` sends `setText` from the script instead. `S2T_EDIT_MODE=manual` keeps recording while someone edits the record elsewhere (ENS app or `cast`) and continues once the on-chain value changes. The records live in our own resolver (`Send2TradeNames`); whether the official ENS app can **edit** them is unverified. The script also opens the ENS app read-only; keep that clip only if it really shows the record.
- **Agent mode.** `AGENT_MODE=llm` (the default) has Claude Haiku drive the MCP tools. It needs `~/.config/grokbot/anthropic.env`; the key is never shown. `AGENT_MODE=rule` runs the deterministic selection rule.

## Shot list

| # | Time | Take | Screen | Action |
|---|---|---|---|---|
| 1 | 0:00–0:18 | `s01-open` | App, full width: market bar (spot, executed, rejected, wins vs plain swap), three strategy cards, Send panel | Cursor drifts across the three cards |
| 2 | 0:18–0:36 | `s02-records` | `eth-to-usdc` card with the **ENS records** drawer open (live from the resolver) | Hover `s2t.maxEth`, `s2t.feeBps` |
| 3 | 0:36–1:10 | `s03-green` | Send panel → X-Ray | Pick `eth-to-usdc.send2trade.eth`, type `0.005`, **Pre-flight** (preview() animates the pipeline), **Send**. X-Ray: Caller ✓ → ENS read ✓ → Policy ✓ → Uniswap v4 ✓ → **Beat plain swap?** (uplift bps, fee paid or waived) → Receipt with tx link |
| 4 | 1:10–1:38 | `s04-red` (tab1 app, tab2 explorer) | X-Ray stops at **Policy: OVER_MAX_ETH**, Receipt "refunded in the same tx" → explorer tx page → event log | Send `0.02` to `tight-guard` (cap 0.01) |
| 5 | 1:38–2:12 | `s05-live-edit` | tight-guard records show `s2t.maxEth 0.01` → **Edit policy** drawer: owner types `0.03`, **Write 1 record**, "Written · read back from ENS" → the `setTexts` tx on the explorer → (ENS app read-only, if it renders) → app reloads, records show `0.03` → same `0.02` send passes | Edit, then resend |
| 6 | 2:12–2:48 | `s06-agent` (tab1 terminal, tab2 app) | Real MCP client run streaming: `list_strategies`, `simulate`, skips with reasons, pick, `execute`, Etherscan link → app **Agent runs** tab shows the saved run | One command |
| 7 | 2:48–3:06 | `s07-scorecard` | **Scorecard** tab; `fast-lane` card: win rate 0%, fees waived, **Demoted** badge; `eth-to-usdc` win rate and avg uplift | Hover cards |
| 8 | 3:06–3:18 | `s08-close` | App top, full width | Hold |

## Narration

Plain words and short sentences, at ~140 words/min. The numbers in brackets must match the take: read them off `takes.jsonl`, never off this page.

**1. Open (0:00)**
> This is Send2Trade, live on Sepolia. Using a trading strategy today means trusting a website, approving tokens, and hoping nobody changed the rules overnight. An AI agent has it worse: a custom integration for every strategy, and a fee whether the strategy helped or not.

**2. Records (0:18)**
> Here, every strategy is an ENS name. Its rules are the name's text records: max per send, fee cap, slippage, daily cap. They aren't decoration. The router contract reads them on-chain, inside the trade, every single time.

**3. Green (0:36)**
> Let's send [0.005] ETH to eth-to-usdc dot send2trade dot eth. It's one plain transfer: no approval, no calldata. Pre-flight asks the router's own preview first. Now send. The X-Ray follows the real events: ENS read, policy passed, Uniswap v4 swap, and USDC back to the sender in the same transaction. This step is the business model. Did it beat a plain Uniswap swap? Only the uplift earns a fee, and that fee goes to whoever owns the name.

**4. Red (1:10)**
> Now an oversized send: [0.02] ETH to tight-guard, whose record caps it at [0.01]. It stops at Policy: over max ETH. Nothing was swapped, and the full amount came back in the same transaction. Here it is on Etherscan: the refund, and the Rejected event with its reason.

**5. Live edit (1:38)**
> The owner raises s2t dot maxEth to [0.03]. That's one ENS record update, and nothing gets redeployed. The app reads it straight back from ENS, and the exact same send now goes through. ENS is the config, and the contract enforces it.

**6. Agent (2:12)**
> Agents call strategies the same way. This is a real MCP client, driven by Claude Haiku. It lists the strategies straight from ENS, skips the ones that can't take the amount, compares their win rates against a plain swap, and pays the best one by name. The run is saved as proof, and it shows up right here in the app.

**7. Scorecard (2:48)**
> Every fill updates an on-chain scorecard. Fast-lane is just the plain pool, so it never beats the benchmark. Its fees were waived, and after five trades it was demoted automatically. Agents and the on-chain scout now rank it last.

**8. Close (3:06)**
> Fees are hard-capped at one percent, there's a hard ETH ceiling, reads fail closed, and no admin can touch funds. Send2Trade: strategies you pay by name, paid only when they beat the default.

Word count: ~375, which is ~2:41 of speech. The tx waits (green, red, resend, agent) fill the remaining ~30 s with picture only. Don't speed up the footage, and don't cut a wait in a way that changes what the chain did.

**Conditional lines.** Check each against the take before using it:
- Beat 3: "Did it beat a plain swap?" Read the X-Ray step. If it shows **waived** (no uplift on this fill), say "This time it didn't, so the fee was waived and the sender kept everything" instead.
- Beat 5: mention the ENS app only if its clip really shows `s2t.maxEth`.
- Beat 6: describe exactly what the agent printed: which strategies it skipped and why, and what it picked. If `AGENT_ETH ≤ 0.005`, nothing is skipped for size. Say "skips the demoted one" only if it did.
- Beat 7: "demoted" only if `takes.jsonl` → `s07-scorecard.scorecards["fast-lane"].demoted` is `true`. (It was true at 14:04 UTC on Dec 6.)

## Edit

- **Assemble.** Concatenate takes in shot order with straight cuts or short crossfades, re-encoded to H.264 1920×1080 30 fps: `ffmpeg -f concat -safe 0 -i list.txt -r 30 -c:v libx264 -crf 18 -pix_fmt yuv420p film.mp4`.
- **Trims.** Trim only dead air at the start and end of each take. Inside a take, keep every frame between the click and the result.
- **Voice.** Use local Chatterbox (house rule), or ElevenLabs if Nick provides it. No robotic TTS.
- **Music.** A low bed, not shared with any other entry.
- **Final check.**
  - Length is between 2:00 and 4:00.
  - Every tx hash on screen opens on Sepolia Etherscan.
  - No key or `.env` content is visible. (The agent's `proof →` line shows a repo path; that's fine.)
- **Upload.** Upload the video and paste its URL into README and `docs/SUBMISSION.md`.

## Recorded cut (Dec 6, 2026, takes 14:24–14:39 UTC)

Final film: `docs/film/send2trade.mp4` (3:30, 1920×1080) and `docs/film/send2trade-phone.mp4` (1280×720). Voice: ElevenLabs (Alice). Take index with tx hashes and UI status lines: `docs/film/takes.jsonl`. Every tx below is `status 1` on Sepolia.

| Beat | What happened on chain | Tx |
|---|---|---|
| Green | 0.005 ETH to `eth-to-usdc` → 233.38 USDC. Beat plain swap? **No** (233.38 vs 233.39, −0.4 bps), so the fee was **waived**; the narration says so. | `0x69481259be8e20a76a2dc757072da84577f5e55c0561adcfb0170f2a9fa486f3` |
| Red | 0.02 ETH to `tight-guard` (cap 0.01) → `OVER_MAX_ETH`, 0.02 ETH refunded in the same tx (Etherscan internal transfer back to the sender). | `0xa53fdf74385fcf8325b775e9c52099fc7ebc43aae778dea90aafc38a420210fa` |
| Live edit | Owner wrote `s2t.maxEth = 0.03` in the Edit policy drawer (`setTexts`), read back from ENS. | `0x0fab75dca3261e4804e38eba821cbce746cf175787e199fd7e351fbfb6210c96` |
| Resend | The same 0.02 ETH to `tight-guard` → executed, 933.45 USDC. | `0x5cc45d57b37e2d57a58d7f0bbf740fb14d1f49fe699a659653e144aba820e27e` |
| Agent | Run agent button (Claude Haiku, live, 0.008 ETH): read 5 names from ENS, skipped `fast-lane` (maxEth 0.005 < 0.008), simulated 4, paid `eth-to-usdc-pro` (win rate 100%, +2.0 bps) → 373.35 USDC, fee waived (−2.0 bps). Proof: `docs/proof/agent-2026-12-06T14-37-09-651Z.json`. | `0xdf8b304c768cf8bcfbc29381b136fa4ff7eee904dc7fd7d424a16d9a2d7436d4` |
| Fork | `eth-to-usdc` forked as `eth-to-usdc-film` (`forkStrategy`), read back from ENS; leaderboard shown. Royalty line on screen: `eth-to-usdc-pro` has paid its parent 0.0030 USDC. | `0x70f46d66b0e5302bd4f8ceb2de2765858eb5d805f6d5f61f9c424953a80e6528` |
| Reset | `tight-guard` `s2t.maxEth` back to 0.01 after the takes. | `0x80710f67179eabd97bf8c979085d2a68680587e7556b3d1ac220b1481e66fe77` |

Changes from the script above: `fast-lane` was **not** demoted at recording time (1 execution, 0 wins), so the film says "zero wins", not "demoted". The ENS app clip showed the name but not the `s2t.*` records, so it is not in the cut. The agent beat is the app's Run agent button, not a terminal. Long Sepolia waits are shortened with a visible caption; no on-screen output was edited.
