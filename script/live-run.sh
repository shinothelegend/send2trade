#!/usr/bin/env bash
# Live Sepolia proof run. Every send goes to an address resolved from the ENS name through the
# ENSv2 Universal Resolver at that moment. Appends one JSON line per step to docs/proof/live-run.jsonl.
# Steps: green | red | edit <v> | resend | waived | agent | fork | fork-send | transfer | transfer-send | transfer-back
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
RPC=${SEPOLIA_RPC_URL}
UR=0x24E1D8e068620B647CA097f961A61055f4f42D72
NAMES=$(node -p 'require("./deployments/sepolia.json").contracts.names.address')
SCOUT=$(node -p 'require("./deployments/sepolia.json").contracts.scoutAgent.address')
USDC=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
OUT=docs/proof/live-run.jsonl
CALLER=$(cast wallet address --private-key "$CALLER_KEY")

dns() { node -e 'let h="0x";for(const l of process.argv[1].split(".")){h+=l.length.toString(16).padStart(2,"0")+Buffer.from(l).toString("hex")}console.log(h+"00")' "$1"; }
resolve_addr() { cast abi-decode 'f()(address)' "$(cast call $UR 'resolve(bytes,bytes)(bytes,address)' "$(dns "$1")" "$(cast calldata 'addr(bytes32)' "$(cast namehash "$1")")" --rpc-url $RPC | head -1)"; }
resolve_text() { cast abi-decode 'f()(string)' "$(cast call $UR 'resolve(bytes,bytes)(bytes,address)' "$(dns "$1")" "$(cast calldata 'text(bytes32,string)' "$(cast namehash "$1")" "$2")" --rpc-url $RPC | head -1)" | tr -d '"'; }
usdc() { cast call $USDC 'balanceOf(address)(uint256)' "$1" --rpc-url $RPC | awk '{print $1}'; }
eth() { cast balance "$1" --rpc-url $RPC; }

record() { # step name to valueWei txhash extra
  local rc; rc=$(cast receipt "$4" --json --rpc-url $RPC)
  node script/decode-receipt.cjs "$1" "$2" "$3" "$4" "$5" <<<"$rc" | tee -a $OUT
}

send_to_name() { # step name valueWei
  local to; to=$(resolve_addr "$2")
  echo "# $1: $2 resolves to $to (maxEth record: $(resolve_text "$2" s2t.maxEth))" >&2
  local b0 u0; b0=$(eth $CALLER); u0=$(usdc $CALLER)
  local h; h=$(cast send "$to" --value "$3" --private-key "$CALLER_KEY" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
  local b1 u1; b1=$(eth $CALLER); u1=$(usdc $CALLER)
  record "$1" "$2" "$3" "$h" "{\"router\":\"$to\",\"callerEthBefore\":\"$b0\",\"callerEthAfter\":\"$b1\",\"callerUsdcDelta\":\"$((u1-u0))\"}"
}

case "${1:-}" in
  green)  send_to_name green eth-to-usdc.send2trade.eth 3000000000000000 ;;
  red)    send_to_name red tight-guard.send2trade.eth 20000000000000000 ;;
  edit)
    NODE=$(cast namehash tight-guard.send2trade.eth)
    h=$(cast send $NAMES 'setText(bytes32,string,string)' $NODE s2t.maxEth "${2:-0.03}" --private-key "$DEPLOYER_KEY" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
    record edit tight-guard.send2trade.eth 0 "$h" "{\"key\":\"s2t.maxEth\",\"value\":\"${2:-0.03}\",\"readBack\":\"$(resolve_text tight-guard.send2trade.eth s2t.maxEth)\"}" ;;
  resend) send_to_name resend tight-guard.send2trade.eth 15000000000000000 ;;
  waived) send_to_name waived fast-lane.send2trade.eth 3000000000000000 ;;
  fork)
    FORKER=$(cast wallet address --private-key "$FORKER_KEY")
    h=$(cast send $NAMES 'forkStrategy(string,string,string,string,string)' eth-to-usdc eth-to-usdc-pro 0.015 "" "" --private-key "$FORKER_KEY" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
    record fork eth-to-usdc-pro.send2trade.eth 0 "$h" "{\"forker\":\"$FORKER\",\"resolvesTo\":\"$(resolve_addr eth-to-usdc-pro.send2trade.eth)\",\"forkOf\":\"$(resolve_text eth-to-usdc-pro.send2trade.eth s2t.forkOf)\",\"maxEth\":\"$(resolve_text eth-to-usdc-pro.send2trade.eth s2t.maxEth)\",\"feeBps\":\"$(resolve_text eth-to-usdc-pro.send2trade.eth s2t.feeBps)\"}" ;;
  fork-send|transfer-send)
    NAME=eth-to-usdc-pro.send2trade.eth; [ "$1" = transfer-send ] && NAME=eth-to-usdc.send2trade.eth
    FORKER=$(cast wallet address --private-key "$FORKER_KEY"); BUYER=$(cast wallet address --private-key "$BUYER_KEY"); DEP=$(cast wallet address --private-key "$DEPLOYER_KEY")
    d0=$(usdc $DEP); f0=$(usdc $FORKER); b0=$(usdc $BUYER)
    to=$(resolve_addr $NAME)
    echo "# $1: $NAME resolves to $to, owner $(resolve_text $NAME s2t.owner)" >&2
    h=$(cast send "$to" --value 3000000000000000 --private-key "$CALLER_KEY" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
    record "$1" $NAME 3000000000000000 "$h" "{\"router\":\"$to\",\"usdcDelta\":{\"deployer(parent owner)\":\"$(( $(usdc $DEP)-d0 ))\",\"forker\":\"$(( $(usdc $FORKER)-f0 ))\",\"buyer\":\"$(( $(usdc $BUYER)-b0 ))\"}}" ;;
  transfer|transfer-back)
    NODE=$(cast namehash eth-to-usdc.send2trade.eth); BUYER=$(cast wallet address --private-key "$BUYER_KEY"); DEP=$(cast wallet address --private-key "$DEPLOYER_KEY")
    if [ "$1" = transfer ]; then K=$DEPLOYER_KEY; TO=$BUYER; else K=$BUYER_KEY; TO=$DEP; fi
    h=$(cast send $NAMES 'transferName(bytes32,address)' $NODE $TO --private-key "$K" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
    record "$1" eth-to-usdc.send2trade.eth 0 "$h" "{\"newOwner\":\"$TO\",\"ownerRecord\":\"$(resolve_text eth-to-usdc.send2trade.eth s2t.owner)\"}" ;;
  agent)
    PICK=$(cast call $SCOUT 'preview(string,uint256)(address,string,uint256)' send2trade 12000000000000000 --rpc-url $RPC | tr '\n' ' ')
    echo "# agent: ScoutAgent preview for 0.015 ETH -> $PICK" >&2
    u0=$(usdc $CALLER)
    h=$(cast send $SCOUT 'route(string,address)' send2trade $USDC --value 12000000000000000 --private-key "$CALLER_KEY" --rpc-url $RPC --json | node -p 'JSON.parse(require("fs").readFileSync(0)).transactionHash')
    u1=$(usdc $CALLER)
    record agent send2trade.eth 12000000000000000 "$h" "{\"scout\":\"$SCOUT\",\"preview\":\"$(echo $PICK | tr -d '"')\",\"callerUsdcDelta\":\"$((u1-u0))\"}" ;;
  *) echo "usage: $0 green|red|edit [value]|resend|waived|agent" >&2; exit 1 ;;
esac
