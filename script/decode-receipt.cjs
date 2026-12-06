// Decodes a Send2Trade receipt (stdin JSON) into one JSON line. Used by script/live-run.sh.
const { execSync } = require("child_process");
const [step, name, value, hash, extra] = process.argv.slice(2);
const rc = JSON.parse(require("fs").readFileSync(0, "utf8"));
const k = (s) => execSync(`cast keccak "${s}"`).toString().trim();
const T = {
  [k("Executed(address,uint256,uint256,uint256,uint256,uint256)")]: ["Executed", ["ethIn", "fee", "amountOut", "oracleOut", "benchmarkOut"]],
  [k("Rejected(address,uint256,uint8)")]: ["Rejected", ["ethIn", "reason"]],
  [k("FeeWaived(address,uint256,uint256)")]: ["FeeWaived", ["amountOut", "benchmarkOut"]],
  [k("Demoted(bool,uint256,uint256)")]: ["Demoted", ["demoted", "executions", "wins"]],
  [k("RefundEscrowed(address,uint256)")]: ["RefundEscrowed", ["amount"]],
  [k("FeeEscrowed(address,uint256)")]: ["FeeEscrowed", ["amount"]],
  [k("TextChanged(bytes32,string,string,string)")]: ["TextChanged", []],
  [k("Routed(address,string,address,uint256,uint256,uint256)")]: ["Routed", []],
  [k("ForkRoyalty(address,bytes32,uint256)")]: ["ForkRoyalty", ["amount"]],
  [k("TierChosen(uint24,uint256)")]: ["TierChosen", ["poolFee", "quotedOut"]],
  [k("StrategyForked(string,bytes32,bytes32,address,address)")]: ["StrategyForked", []],
  [k("NameTransferred(bytes32,address,address)")]: ["NameTransferred", []],
  [k("GuaranteePaid(address,uint256,uint256)")]: ["GuaranteePaid", ["shortfall", "paid"]],
  [k("Bonded(address,uint256,uint256)")]: ["Bonded", ["amount", "bondBalance"]],
};
const R = ["OK", "PAUSED", "OVER_MAX_ETH", "DAILY_CAP", "ORACLE_STALE", "SLIPPAGE_OR_SWAP_FAIL", "POLICY_UNREADABLE", "LIMIT_NOT_MET"];
const events = [];
for (const l of rc.logs) {
  const t = T[l.topics[0]];
  if (!t) continue;
  const ev = { event: t[0], address: l.address };
  const words = (l.data.slice(2).match(/.{64}/g) || []).map((w) => BigInt("0x" + w));
  t[1].forEach((f, i) => (ev[f] = f === "reason" ? R[Number(words[i])] : words[i].toString()));
  events.push(ev);
}
const line = {
  step, name, valueWei: value, tx: hash, status: rc.status === "0x1" ? "success" : "failed", block: parseInt(rc.blockNumber, 16),
  etherscan: `https://sepolia.etherscan.io/tx/${hash}`, events, ...(extra ? JSON.parse(extra) : {}),
};
console.log(JSON.stringify(line));
