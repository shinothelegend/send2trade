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
        POLICY_UNREADABLE,
        LIMIT_NOT_MET // appended: s2t.minUsdcPerEth floor not met by the best quote
    }

    function initialize(bytes32 ensNode, address tokenOut, uint24 poolFee) external;
    receive() external payable;
    function preview(address sender, uint256 ethIn) external view returns (Reason, uint256 minOut, uint256 fee);
    function claimRefund() external;
    function claimFees() external;

    /// fee and amountOut are in tokenOut units; amountOut is the gross swap output (the sender gets amountOut - fee).
    /// benchmarkOut is what a plain swap on the default pool would have paid at the same moment.
    event Executed(
        address indexed sender, uint256 ethIn, uint256 fee, uint256 amountOut, uint256 oracleOut, uint256 benchmarkOut
    );
    event FeeWaived(address indexed sender, uint256 amountOut, uint256 benchmarkOut);
    event Demoted(bool demoted, uint256 executions, uint256 wins);
    event Rejected(address indexed sender, uint256 ethIn, Reason reason);
    event RefundEscrowed(address indexed sender, uint256 amount);
    event FeeEscrowed(address indexed owner, uint256 amount);

    function scorecard()
        external
        view
        returns (uint256 executions, uint256 wins, int256 upliftBpsSum, uint256 rejections, bool demoted);
}
