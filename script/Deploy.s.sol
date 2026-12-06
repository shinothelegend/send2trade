// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager, IStateView} from "../src/V4.sol";
import {StrategyRouter, IENSv2Registry, IAggregatorV3} from "../src/StrategyRouter.sol";
import {Send2TradeNames} from "../src/Send2TradeNames.sol";
import {ScoutAgent, IENSv2RegistryLike} from "../src/ScoutAgent.sol";
import {Sepolia, SepoliaOracle} from "../src/Sepolia.sol";

/// Deploys the router implementation, the resolver/registry for <PARENT_LABEL>.eth, the three
/// demo strategies (with their ENS policy records) and the ScoutAgent.
/// forge script script/Deploy.s.sol --rpc-url $SEPOLIA_RPC_URL --broadcast --slow
/// The parent .eth name is registered separately (script/register-parent.sh) with this
/// contract as its resolver.
contract Deploy is Script {
    function recs(string memory maxEth, string memory feeBps, string memory slip, string memory cap, string memory d)
        internal
        pure
        returns (Send2TradeNames.Record[] memory r)
    {
        r = new Send2TradeNames.Record[](6);
        r[0] = Send2TradeNames.Record("s2t.maxEth", maxEth);
        r[1] = Send2TradeNames.Record("s2t.feeBps", feeBps);
        r[2] = Send2TradeNames.Record("s2t.maxSlippageBps", slip);
        r[3] = Send2TradeNames.Record("s2t.dailyCapEth", cap);
        r[4] = Send2TradeNames.Record("s2t.tokenOut", "USDC");
        r[5] = Send2TradeNames.Record("description", d);
    }

    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        string memory parent = vm.envOr("PARENT_LABEL", string("send2trade"));
        vm.startBroadcast(pk);
        StrategyRouter impl = new StrategyRouter(
            IPoolManager(Sepolia.POOL_MANAGER),
            IStateView(Sepolia.STATE_VIEW),
            IENSv2Registry(Sepolia.ENS_ETH_REGISTRY),
            IAggregatorV3(SepoliaOracle.CHAINLINK_ETH_USD)
        );
        Send2TradeNames names = new Send2TradeNames(address(impl), parent);
        address a = names.createStrategy(
            "eth-to-usdc", Sepolia.USDC, 0,
            recs("0.02", "30", "100", "0.1", "Best-tier ETH to USDC: quotes every Uniswap v4 fee tier at execution and swaps on the best one. Paid only when it beats the default 0.30% pool. Up to 0.02 ETH.")
        );
        address b = names.createStrategy(
            "tight-guard", Sepolia.USDC, 100,
            recs("0.01", "10", "50", "0.1", "ETH to USDC on the Uniswap v4 0.01% pool with a tight 0.01 ETH cap. Oversized sends are refunded in the same tx.")
        );
        address c = names.createStrategy(
            "fast-lane", Sepolia.USDC, 3000,
            recs("0.005", "5", "50", "0.05", "Plain ETH to USDC on the default 0.30% pool. It cannot beat the benchmark, so it never earns a fee. Up to 0.005 ETH.")
        );
        ScoutAgent s = new ScoutAgent(IENSv2RegistryLike(Sepolia.ENS_ETH_REGISTRY));
        vm.stopBroadcast();
        console.log("routerImpl", address(impl));
        console.log("names", address(names));
        console.log("eth-to-usdc", a);
        console.log("tight-guard", b);
        console.log("fast-lane", c);
        console.log("scout", address(s));
    }
}
