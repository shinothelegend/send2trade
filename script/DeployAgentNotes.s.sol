// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {AgentNotes} from "../src/AgentNotes.sol";

/// forge script script/DeployAgentNotes.s.sol --rpc-url $SEPOLIA_RPC_URL --broadcast --private-key $FORKER_KEY
contract DeployAgentNotes is Script {
    function run() external {
        vm.startBroadcast();
        AgentNotes n = new AgentNotes();
        vm.stopBroadcast();
        console.log("AgentNotes", address(n));
    }
}
