// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IStrategyRouter {
    /// POLICY_UNREADABLE is an addition to spec v3: a missing or unparseable ENS record (fail closed).
    enum Reason {
        OK,
        PAUSED,
        OVER_MAX_ETH,
        DAILY_CAP,
        ORACLE_STALE,
        SLIPPAGE_OR_SWAP_FAIL,
        POLICY_UNREADABLE
    }

    function initialize(bytes32 ensNode, address tokenOut, uint24 poolFee) external;
    receive() external payable;
    function preview(address sender, uint256 ethIn) external view returns (Reason, uint256 minOut, uint256 fee);
    function claimRefund() external;
    function claimFees() external;

    event Executed(address indexed sender, uint256 ethIn, uint256 fee, uint256 amountOut, uint256 oracleOut);
    event Rejected(address indexed sender, uint256 ethIn, Reason reason);
    event RefundEscrowed(address indexed sender, uint256 amount);
    event FeeEscrowed(address indexed owner, uint256 amount);
}
