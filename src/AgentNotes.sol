// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Public log of agent decisions: a short summary plus the keccak256 of the full reasoning
///         text (kept off-chain in docs/proof), so anyone can check the published text was not edited.
contract AgentNotes {
    event Note(address indexed agent, bytes32 indexed runId, bytes32 fullHash, string summary);

    error SummaryTooLong();

    function note(bytes32 runId, string calldata summary, bytes32 fullHash) external {
        if (bytes(summary).length > 1024) revert SummaryTooLong();
        emit Note(msg.sender, runId, fullHash, summary);
    }
}
