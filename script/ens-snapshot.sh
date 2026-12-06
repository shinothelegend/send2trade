#!/usr/bin/env bash
# Reads every strategy's policy and track record through the ENSv2 Universal Resolver (plus
# each router's scorecard) and writes docs/proof/ens-snapshot.json.
set -euo pipefail
cd "$(dirname "$0")/.."
RPC=${SEPOLIA_RPC_URL:-https://sepolia.gateway.tenderly.co}
UR=0x24E1D8e068620B647CA097f961A61055f4f42D72
dns() { node -e 'let h="0x";for(const l of process.argv[1].split(".")){h+=l.length.toString(16).padStart(2,"0")+Buffer.from(l).toString("hex")}console.log(h+"00")' "$1"; }
text() { cast abi-decode 'f()(string)' "$(cast call $UR 'resolve(bytes,bytes)(bytes,address)' "$(dns "$1")" "$(cast calldata 'text(bytes32,string)' "$(cast namehash "$1")" "$2")" --rpc-url $RPC | head -1)"; }
B=$(cast block-number --rpc-url $RPC)
{
  echo "{\"block\":$B,\"via\":\"ENSv2 UniversalResolver $UR resolve(name, text(node,key))\",\"send2trade.eth\":{\"s2t.strategies\":$(text send2trade.eth s2t.strategies)},\"names\":{"
  first=1
  for n in eth-to-usdc tight-guard fast-lane eth-to-usdc-pro; do
    N=$n.send2trade.eth; [ $first = 1 ] || echo ","; first=0; echo "\"$N\":{"; f2=1
    for k in s2t.forkOf s2t.maxEth s2t.feeBps s2t.maxSlippageBps s2t.dailyCapEth s2t.executions s2t.rejections s2t.volumeEthWei s2t.volumeOut s2t.owner; do
      [ $f2 = 1 ] || echo ","; f2=0; echo "\"$k\":$(text $N $k)"
    done
    RT=$(cast call $(node -p "require('./deployments/sepolia.json').contracts.names.address") 'routerOf(bytes32)(address)' $(cast namehash $N) --rpc-url $RPC)
    SC=$(cast call $RT 'scorecard()(uint256,uint256,int256,uint256,bool)' --rpc-url $RPC | awk '{print $1}' | paste -sd, -)
    echo ",\"scorecard(executions,wins,upliftBpsSum,rejections,demoted)\":\"$SC\"}"
  done
  echo "}}"
} | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0)),null,2))' > docs/proof/ens-snapshot.json
cat docs/proof/ens-snapshot.json
