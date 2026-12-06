# Notes for Nick (Send2Trade)

- **Funding (testnet only, no real money):** 0.08 Sepolia ETH moved from the Noren arc-deployer (`projects/noren/.env.arc-deployer`, `0x4B2A…3F80`, same practice as Bulkkot and Nistar) to the new Send2Trade deployer `0x41bb28fA09167142c88acA94027c1D707C2721b1`, tx [`0xa6af903e…5c97`](https://sepolia.etherscan.io/tx/0xa6af903ec26231b13bdc3f70c919ed61a027d66ae73956d7574edb9dc1385c97). The deployer then funded the demo caller wallet `0x74F990792e0F6b68cb63085760e12D6295ff3B6B` with 0.045 + 0.01 ETH.
- **Keys:** `DEPLOYER_KEY` and `CALLER_KEY` live only in the gitignored `.env` at the repo root. They are testnet keys created for this project.
- **ENS:** `send2trade.eth` is registered on **ENSv2 Sepolia** for one year (paid 8 MockUSDC, ENSv2's open-mint test token), owner = deployer. ENSv1 on Sepolia can no longer register new `.eth` names (its controller is no longer authorised), so v1 was not an option.
- **Gas:** Sepolia gas was ~0.002 gwei; the whole deploy + live run cost well under 0.001 ETH in fees. Most of the ETH spent went into the swaps themselves (the caller received the USDC).
- **For the film:** `tight-guard.send2trade.eth` is back at `s2t.maxEth = 0.01`, so red (0.02 ETH, `OVER_MAX_ETH`) → edit (raise to 0.03) → pass can be filmed again. Edit with `script/live-run.sh edit 0.03` (owner key) or `cast send <names> "setText(bytes32,string,string)"`. Set it back to 0.01 afterwards.
- **Not done:** Bloxchain guarded tier (cut, as the spec allows); the official ENS app's record editor writing to our custom resolver was not tested.
