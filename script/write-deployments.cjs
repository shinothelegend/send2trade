// Writes deployments/sepolia.json and deployments/abi/*.json from the latest Deploy broadcast.
// Usage: node script/write-deployments.cjs   (run from the repo root after Deploy.s.sol)
const fs = require("fs");
const { execSync } = require("child_process");
const nh = (n) => execSync(`cast namehash ${n}`).toString().trim();
for (const c of ["StrategyRouter", "Send2TradeNames", "ScoutAgent"]) {
  const j = require(`../out/${c}.sol/${c}.json`);
  fs.writeFileSync(`deployments/abi/${c}.json`, JSON.stringify(j.abi, null, 1));
}
const b = require("../broadcast/Deploy.s.sol/11155111/run-latest.json");
const tx = b.transactions.map((t) => t.hash);
const addr = (i) => b.receipts.find((r) => r.transactionHash === tx[i]).contractAddress;
const prev = fs.existsSync("deployments/sepolia.json") ? JSON.parse(fs.readFileSync("deployments/sepolia.json")) : {};
const names = execSync(`cast to-check-sum-address ${addr(1)}`).toString().trim();
const routerOf = (l) => execSync(`cast call ${names} "routerOf(bytes32)(address)" ${nh(l + ".send2trade.eth")} --rpc-url https://sepolia.gateway.tenderly.co`).toString().trim();
const strat = (label, poolFee, i) => ({ name: `${label}.send2trade.eth`, label, router: routerOf(label), node: nh(`${label}.send2trade.eth`), poolFee, createTx: tx[i], abi: "deployments/abi/StrategyRouter.json" });
const d = {
  ...prev,
  version: "v3b (forks + best-tier routing)",
  deployer: "0x41bb28fA09167142c88acA94027c1D707C2721b1",
  parent: { ...prev.parent, resolver: names, setResolverTx: process.env.SET_RESOLVER_TX || prev.parent?.setResolverTx },
  contracts: {
    routerImplementation: { address: execSync(`cast to-check-sum-address ${addr(0)}`).toString().trim(), abi: "deployments/abi/StrategyRouter.json", tx: tx[0] },
    names: { address: names, abi: "deployments/abi/Send2TradeNames.json", tx: tx[1], note: "resolver for send2trade.eth + subname registry + router clone factory + forkStrategy" },
    scoutAgent: { address: execSync(`cast to-check-sum-address ${addr(5)}`).toString().trim(), abi: "deployments/abi/ScoutAgent.json", tx: tx[5] },
  },
  strategies: [strat("eth-to-usdc", 0, 2), strat("tight-guard", 100, 3), strat("fast-lane", 3000, 4), ...(prev.forks || [])],
  poolFeeNote: "poolFee 0 = best tier: the router quotes the 0.01/0.05/0.30/1% v4 pools at execution and swaps on the best (event TierChosen)",
  forkRoyaltyBps: 2000,
  recordEditing: "Owners edit records with a plain call: Send2TradeNames.setText(bytes32 node, string key, string value) or setTexts(bytes32 node, (string,string)[] records), msg.sender must be ownerOfNode(node). The official ENS app editor is NOT verified to write to this custom resolver on ENSv2 Sepolia: use the web 'Edit policy' panel (which calls setText) for the live edit in the film.",
  superseded: [{ version: "v3a", manifest: "deployments/superseded/sepolia-v3a.json", note: "first deployment; its routers now fail closed because send2trade.eth points at the v3b resolver" }],
};
fs.writeFileSync("deployments/sepolia.json", JSON.stringify(d, null, 2) + "\n");
console.log(JSON.stringify({ names: d.contracts.names.address, strategies: d.strategies.map((s) => [s.label, s.router]) }));
