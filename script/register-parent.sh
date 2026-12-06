#!/usr/bin/env bash
# Registers <PARENT_LABEL>.eth on the live ENSv2 Sepolia ETHRegistrar with Send2TradeNames as
# its resolver. Payment token: ENSv2 Sepolia MockUSDC (open mint, testnet only).
# Usage: NAMES=0x... script/register-parent.sh   (reads DEPLOYER_KEY / SEPOLIA_RPC_URL from .env)
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
RPC=${SEPOLIA_RPC_URL}
LABEL=${PARENT_LABEL:-send2trade}
REG=0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3
PAY=0x240b0316Df57887DBBE58b586508b19e633a14aa
: "${NAMES:?set NAMES to the Send2TradeNames address}"
ME=$(cast wallet address --private-key "$DEPLOYER_KEY")
DUR=31536000
SECRET=$(cast keccak "send2trade-$(date +%s)")
ZERO=0x0000000000000000000000000000000000000000
ZERO32=0x0000000000000000000000000000000000000000000000000000000000000000
echo "available: $(cast call $REG 'isAvailable(string)(bool)' $LABEL --rpc-url $RPC)"
PRICE=$(cast call $REG 'getRegisterPrice(string,uint64,address)(uint256,uint256)' $LABEL $DUR $PAY --rpc-url $RPC | awk '{print $1}' | paste -sd+ - | bc)
echo "price (MockUSDC base units): $PRICE"
send() { cast send "$@" --private-key "$DEPLOYER_KEY" --rpc-url $RPC --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.transactionHash,j.status)})'; }
echo "mint:     $(send $PAY 'mint(address,uint256)' $ME $PRICE)"
echo "approve:  $(send $PAY 'approve(address,uint256)' $REG $PRICE)"
C=$(cast call $REG 'makeCommitment(string,address,bytes32,address,address,uint64,bytes32)(bytes32)' $LABEL $ME $SECRET $ZERO $NAMES $DUR $ZERO32 --rpc-url $RPC)
echo "commit:   $(send $REG 'commit(bytes32)' $C)"
sleep 75
echo "register: $(send $REG 'register(string,address,bytes32,address,address,uint64,address,bytes32)' $LABEL $ME $SECRET $ZERO $NAMES $DUR $PAY $ZERO32)"
echo "resolver: $(cast call 0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4 'getResolver(string)(address)' $LABEL --rpc-url $RPC)"
