// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {AgentNotes} from "../src/AgentNotes.sol";

contract AgentNotesTest is Test {
    event Note(address indexed agent, bytes32 indexed runId, bytes32 fullHash, string summary);

    function test_emitsNote() public {
        AgentNotes n = new AgentNotes();
        bytes32 h = keccak256("full reasoning");
        vm.expectEmit(true, true, false, true);
        emit Note(address(this), bytes32(uint256(1)), h, "picked eth-to-usdc");
        n.note(bytes32(uint256(1)), "picked eth-to-usdc", h);
    }

    function test_rejectsLongSummary() public {
        AgentNotes n = new AgentNotes();
        vm.expectRevert(AgentNotes.SummaryTooLong.selector);
        n.note(bytes32(0), string(new bytes(1025)), bytes32(0));
    }
}
