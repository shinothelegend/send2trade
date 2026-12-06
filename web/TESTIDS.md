# web/ test ids (for film/record.mjs)

One page. All ids are stable `data-testid` values.

| Element | data-testid | Notes |
|---|---|---|
| Connect wallet (nav) | `connect-wallet` | only rendered while disconnected |
| Amount input (ETH) | `amount-input` | |
| Name picker button | `name-picker` | opens a listbox |
| Name picker option | `name-option-<label>` | e.g. `name-option-tight-guard` |
| Send button | `send-button` | text: "Send" (connected) / "Connect & send" |
| Result card | `result-card` | `data-state` = `waiting` \| `empty` \| `executed` \| `rejected` |
| Result verdict line | `result-verdict` | "Beat a plain swap by …" / "Didn't beat a plain swap · fee waived" / refund line |
| Progress steps | `progress-step-name`, `progress-step-policy`, `progress-step-uniswap`, `progress-step-beat`, `progress-step-done` | `data-state` = `idle` \| `run` \| `ok` \| `bad` \| `skip` |
| Strategy row | `strategy-row-<label>` | click the row's main button to fill the send form |
| Row menu (⋯) | `row-menu-<label>` | opens the side sheet |
| Side sheet | `sheet` | Escape or backdrop closes it |
| Edit policy fields | `edit-maxEth`, `edit-feeBps`, `edit-maxSlippageBps` | enabled only for the name owner |
| Edit policy save | `edit-save` | |
| Edit policy read-back | `edit-readback` | appears after the tx; values read back from ENS |
| Fork fields | `fork-label`, `fork-maxEth`, `fork-feeBps`, `fork-maxSlippageBps` | |
| Fork submit | `fork-submit` | |
| Fork result | `fork-result` | |
| ENS records list | `ens-records` | inside the sheet |
| Agent input | `agent-input` | |
| Agent run | `agent-run` | needs `pnpm --dir agent serve` (proxied at /api/agent); runs Haiku and sends for real (capped) |
| Agent timeline | `agent-timeline` | 4 lines: considered / skipped / chose / tx |
| Result guarantee line | `result-guarantee` | only when the receipt has GuaranteePaid |
| Share button / dialog / download | `share-button`, `share-card`, `share-download` | link is `?tx=<hash>` |
| Guarantee badge | `guarantee-badge-<label>` | when ENS `s2t.guaranteed` = 1 |
| Agent mode tabs | `agent-mode-swap`, `agent-mode-create` | |
| Create-by-chat input / button / result | `agent-create-input`, `agent-create-run`, `agent-create-result` | POST /api/agent/create |
| Guarantee-build rows | `strategy-row-g-<label>`, `guarantee-badge-g-<label>` | names under s2t-guarantee.eth (bond shown in USDC) |
| Limit badge | `limit-badge-<label>` | when ENS `s2t.minUsdcPerEth` is set; the sheet then also has `edit-minUsdcPerEth` (owner) |
| Agent on-chain note | `agent-note` | when a run has `noteTx` / `summary` |

Shared receipt: open `/?tx=<hash>`; e.g. the live guarantee top-up `/?tx=0x22f658cb5e0c27f1cb53892d04a84a11a1529f932e352b591a9af7dfcd1aa59f` shows `result-guarantee`.
