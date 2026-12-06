// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20Min} from "./V4.sol";
import {IStrategyRouter} from "./IStrategyRouter.sol";

interface IENSv2RegistryLike {
    function getResolver(string calldata label) external view returns (address);
}

interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

/// @title ScoutAgent
/// @notice An on-chain agent that calls other agents by name. Given only a parent label
/// ("send2trade" for send2trade.eth) it finds the resolver through the ENSv2 .eth registry,
/// reads the strategy list from ENS, resolves each strategy name to its router, asks each
/// router for a preview() of this amount, skips the ones that would reject it, ranks demoted
/// strategies last, picks the best guaranteed output net of the performance fee, and pays it
/// with a plain ETH transfer.
/// Output tokens (or a refund) are forwarded to the caller in the same transaction.
contract ScoutAgent {
    IENSv2RegistryLike public immutable ethRegistry;
    uint256 private locked = 1;

    event Routed(address indexed caller, string label, address router, uint256 amountIn, uint256 tokenOut, uint256 ethBack);

    error NoStrategyFits();
    error NoResolver();

    constructor(IENSv2RegistryLike ethRegistry_) {
        ethRegistry = ethRegistry_;
    }

    receive() external payable {
        require(locked == 2, "ScoutAgent: unsolicited ETH");
    }

    function route(string calldata parentLabel, address tokenOut) external payable returns (string memory label) {
        require(locked == 1, "ScoutAgent: reentrancy");
        locked = 2;
        address target;
        (target, label,) = preview(parentLabel, msg.value);
        uint256 tokBefore = IERC20Min(tokenOut).balanceOf(address(this));
        uint256 ethBefore = address(this).balance - msg.value;
        (bool ok,) = target.call{value: msg.value}(""); // the plain transfer
        require(ok, "ScoutAgent: strategy call failed");
        uint256 tokOut = IERC20Min(tokenOut).balanceOf(address(this)) - tokBefore;
        uint256 ethBack = address(this).balance - ethBefore;
        if (tokOut != 0) require(IERC20Min(tokenOut).transfer(msg.sender, tokOut), "ScoutAgent: token forward");
        if (ethBack != 0) {
            (bool ok2,) = msg.sender.call{value: ethBack}("");
            require(ok2, "ScoutAgent: eth forward");
        }
        emit Routed(msg.sender, label, target, msg.value, tokOut, ethBack);
        locked = 1;
    }

    function preview(string calldata parentLabel, uint256 amount)
        public
        view
        returns (address best, string memory bestLabel, uint256 bestMinOut)
    {
        IExtendedResolver r = IExtendedResolver(ethRegistry.getResolver(parentLabel));
        if (address(r) == address(0)) revert NoResolver();
        bytes memory parent = abi.encodePacked(uint8(bytes(parentLabel).length), parentLabel, uint8(3), "eth", uint8(0));
        bytes memory lb = bytes(abi.decode(r.resolve(parent, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.strategies")), (string)));
        uint256 start;
        bool bestDemoted;
        for (uint256 i; i <= lb.length; i++) {
            if (i != lb.length && lb[i] != ",") continue;
            bytes memory label = new bytes(i - start);
            for (uint256 j; j < label.length; j++) label[j] = lb[start + j];
            start = i + 1;
            if (label.length == 0) continue;
            bytes memory name = abi.encodePacked(uint8(label.length), label, parent);
            address router = abi.decode(r.resolve(name, abi.encodeWithSelector(0x3b3b57de, bytes32(0))), (address));
            if (router == address(0)) continue;
            (IStrategyRouter.Reason reason, uint256 minOut, uint256 fee) =
                IStrategyRouter(payable(router)).preview(address(this), amount);
            if (reason != IStrategyRouter.Reason.OK) continue;
            (,,,, bool demoted) = IStrategyRouter(payable(router)).scorecard();
            uint256 net = minOut > fee ? minOut - fee : 0;
            // Demoted strategies (win rate < 40% after 5 runs) rank below every healthy one.
            if (best == address(0) || (bestDemoted && !demoted) || (bestDemoted == demoted && net > bestMinOut)) {
                best = router;
                bestLabel = string(label);
                bestMinOut = net;
                bestDemoted = demoted;
            }
        }
        if (best == address(0)) revert NoStrategyFits();
    }
}
