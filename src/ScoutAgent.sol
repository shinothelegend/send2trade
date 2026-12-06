// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {LibStr} from "./LibStr.sol";
import {IERC20Min} from "./V4.sol";

interface IENSv2Registry {
    function getResolver(string calldata label) external view returns (address);
}

interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

/// @title ScoutAgent
/// @notice An agent that calls other agents. Given only a parent ENS name, it finds the
/// resolver through the ENSv2 .eth registry, reads the list of strategies and each
/// strategy's policy and track record from ENS text records, picks the cheapest strategy
/// whose size band fits, and invokes it with a plain ETH transfer (no ABI). Whatever comes
/// back (output token or a refund) is forwarded to the caller in the same transaction.
contract ScoutAgent {
    IENSv2Registry public immutable ethRegistry;
    uint256 private locked = 1;

    event Scouted(string label, address strategy, uint256 feeBps, uint256 fills);
    event Routed(address indexed caller, string label, address strategy, uint256 amountIn, uint256 tokenOut, uint256 ethBack);

    error NoStrategyFits();
    error NoResolver();

    constructor(IENSv2Registry ethRegistry_) {
        ethRegistry = ethRegistry_;
    }

    receive() external payable {
        require(locked == 2, "ScoutAgent: unsolicited ETH");
    }

    /// @param parentLabel the .eth label of the market, e.g. "send2trade" for send2trade.eth
    function route(string calldata parentLabel) external payable returns (string memory chosen) {
        require(locked == 1, "ScoutAgent: reentrancy");
        locked = 2;
        IExtendedResolver r = IExtendedResolver(ethRegistry.getResolver(parentLabel));
        if (address(r) == address(0)) revert NoResolver();
        bytes memory parent = abi.encodePacked(uint8(bytes(parentLabel).length), parentLabel, uint8(3), "eth", uint8(0));

        (address target, string memory label) = _pick(r, parent, msg.value);
        chosen = label;
        bytes memory name = abi.encodePacked(uint8(bytes(label).length), label, parent);
        address tokenOut = _addrFromHex(_text(r, name, "s2t.tokenOut"));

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

    /// View-only discovery, so a caller can see the choice before sending.
    function preview(string calldata parentLabel, uint256 amount) external view returns (address target, string memory label) {
        IExtendedResolver r = IExtendedResolver(ethRegistry.getResolver(parentLabel));
        if (address(r) == address(0)) revert NoResolver();
        bytes memory parent = abi.encodePacked(uint8(bytes(parentLabel).length), parentLabel, uint8(3), "eth", uint8(0));
        return _pickView(r, parent, amount);
    }

    function _pick(IExtendedResolver r, bytes memory parent, uint256 amount) internal returns (address, string memory) {
        (address t, string memory l) = _pickView(r, parent, amount);
        bytes memory name = abi.encodePacked(uint8(bytes(l).length), l, parent);
        emit Scouted(l, t, LibStr.parseUint(_text(r, name, "s2t.feeBps")), LibStr.parseUint(_text(r, name, "s2t.fills")));
        return (t, l);
    }

    function _pickView(IExtendedResolver r, bytes memory parent, uint256 amount)
        internal
        view
        returns (address best, string memory bestLabel)
    {
        string memory list = _text(r, parent, "s2t.strategies");
        bytes memory lb = bytes(list);
        uint256 bestFee = type(uint256).max;
        uint256 bestFills;
        uint256 start;
        for (uint256 i; i <= lb.length; i++) {
            if (i != lb.length && lb[i] != ",") continue;
            bytes memory label = new bytes(i - start);
            for (uint256 j; j < label.length; j++) label[j] = lb[start + j];
            start = i + 1;
            if (label.length == 0) continue;
            bytes memory name = abi.encodePacked(uint8(label.length), label, parent);
            if (LibStr.eq(_text(r, name, "s2t.paused"), "1")) continue;
            if (amount < LibStr.parseUint(_text(r, name, "s2t.minIn"))) continue;
            if (amount > LibStr.parseUint(_text(r, name, "s2t.maxIn"))) continue;
            uint256 fee = LibStr.parseUint(_text(r, name, "s2t.feeBps"));
            uint256 fills = LibStr.parseUint(_text(r, name, "s2t.fills"));
            if (fee < bestFee || (fee == bestFee && fills > bestFills)) {
                bestFee = fee;
                bestFills = fills;
                bestLabel = string(label);
                best = abi.decode(r.resolve(name, abi.encodeWithSelector(0x3b3b57de, bytes32(0))), (address));
            }
        }
        if (best == address(0)) revert NoStrategyFits();
    }

    function _text(IExtendedResolver r, bytes memory name, string memory key) internal view returns (string memory) {
        return abi.decode(r.resolve(name, abi.encodeWithSelector(0x59d1d43c, bytes32(0), key)), (string));
    }

    function _addrFromHex(string memory s) internal pure returns (address) {
        bytes memory b = bytes(s);
        require(b.length == 42, "ScoutAgent: bad address");
        uint160 v;
        for (uint256 i = 2; i < 42; i++) {
            uint8 c = uint8(b[i]);
            uint8 d = c >= 97 ? c - 87 : c >= 65 ? c - 55 : c - 48;
            v = v * 16 + d;
        }
        return address(v);
    }
}
