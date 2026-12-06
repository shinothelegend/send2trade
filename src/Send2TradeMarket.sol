// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager, IStateView} from "./V4.sol";
import {StrategyAgent} from "./StrategyAgent.sol";
import {LibStr} from "./LibStr.sol";

/// @title Send2TradeMarket
/// @notice Factory for StrategyAgents and the ENS resolver for `<parent>.eth` and every
/// `<label>.<parent>.eth` under it (ENSIP-10 wildcard). Each subname resolves to its strategy
/// contract, and its text records (policy, fee, track record) are read live from the
/// strategy's own storage, so a fill and its ENS record update happen in the same transaction.
contract Send2TradeMarket {
    bytes4 constant ADDR = 0x3b3b57de; // addr(bytes32)
    bytes4 constant ADDR_COIN = 0xf1cb7e06; // addr(bytes32,uint256)
    bytes4 constant TEXT = 0x59d1d43c; // text(bytes32,string)
    bytes4 constant MULTICALL = 0xac9650d8; // multicall(bytes[])
    bytes4 constant EXTENDED_RESOLVER = 0x9061b923;

    IPoolManager public immutable poolManager;
    IStateView public immutable stateView;
    bytes public parentDns; // DNS-encoded parent name, e.g. "\x0asend2trade\x03eth\x00"
    bytes32 public immutable parentNode;
    string public description;

    string[] public labels;
    mapping(bytes32 labelHash => StrategyAgent) public strategyOf;
    mapping(bytes32 node => StrategyAgent) public strategyByNode;

    event StrategyListed(string label, bytes32 indexed node, address strategy, address indexed owner);

    error LabelTaken(string label);
    error BadLabel();
    error UnknownName();
    error UnsupportedResolverProfile(bytes4 selector);

    constructor(IPoolManager pm, IStateView sv, bytes memory parentDns_, string memory description_) {
        poolManager = pm;
        stateView = sv;
        parentDns = parentDns_;
        parentNode = namehash(parentDns_, 0);
        description = description_;
    }

    /// @notice Permissionless listing: anyone can publish a strategy under the parent name.
    /// The caller owns the strategy and sets its fee recipient; the label is first come, first served.
    function createStrategy(string calldata label, StrategyAgent.Config calldata c) external returns (StrategyAgent s) {
        bytes memory lb = bytes(label);
        if (lb.length == 0 || lb.length > 63) revert BadLabel();
        for (uint256 i; i < lb.length; i++) {
            bytes1 ch = lb[i];
            bool ok = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch == "-";
            if (!ok) revert BadLabel();
        }
        bytes32 lh = keccak256(lb);
        if (address(strategyOf[lh]) != address(0)) revert LabelTaken(label);
        s = new StrategyAgent(poolManager, stateView, msg.sender, label, c);
        strategyOf[lh] = s;
        bytes32 node = keccak256(abi.encodePacked(parentNode, lh));
        strategyByNode[node] = s;
        labels.push(label);
        emit StrategyListed(label, node, address(s), msg.sender);
    }

    function labelCount() external view returns (uint256) {
        return labels.length;
    }

    function strategiesText() public view returns (string memory out) {
        for (uint256 i; i < labels.length; i++) {
            out = i == 0 ? labels[i] : string.concat(out, ",", labels[i]);
        }
    }

    // ------------------------------------------------------------------ ENS resolver

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == EXTENDED_RESOLVER || id == ADDR || id == ADDR_COIN || id == TEXT;
    }

    /// ENSIP-10: resolve(dnsName, calldata).
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        (bool isParent, StrategyAgent s) = _lookup(name);
        return _answer(isParent, s, data);
    }

    /// Direct (non-wildcard) profile methods keyed by namehash.
    function addr(bytes32 node) external view returns (address) {
        if (node == parentNode) return address(this);
        return address(strategyByNode[node]);
    }

    function addr(bytes32 node, uint256 coinType) external view returns (bytes memory) {
        if (coinType != 60) return "";
        address a = node == parentNode ? address(this) : address(strategyByNode[node]);
        return a == address(0) ? bytes("") : abi.encodePacked(a);
    }

    function text(bytes32 node, string calldata key) external view returns (string memory) {
        if (node == parentNode) return _parentText(key);
        StrategyAgent s = strategyByNode[node];
        return address(s) == address(0) ? "" : s.text(key);
    }

    // ------------------------------------------------------------------ internal

    function _answer(bool isParent, StrategyAgent s, bytes calldata data) internal view returns (bytes memory) {
        bytes4 sel = bytes4(data[:4]);
        if (sel == MULTICALL) {
            bytes[] memory calls = abi.decode(data[4:], (bytes[]));
            bytes[] memory results = new bytes[](calls.length);
            for (uint256 i; i < calls.length; i++) {
                results[i] = this.answerOne(isParent, s, calls[i]);
            }
            return abi.encode(results);
        }
        return _answerOne(isParent, s, data);
    }

    function answerOne(bool isParent, StrategyAgent s, bytes calldata data) external view returns (bytes memory) {
        return _answerOne(isParent, s, data);
    }

    function _answerOne(bool isParent, StrategyAgent s, bytes calldata data) internal view returns (bytes memory) {
        bytes4 sel = bytes4(data[:4]);
        address a = isParent ? address(this) : address(s);
        if (sel == ADDR) return abi.encode(a);
        if (sel == ADDR_COIN) {
            (, uint256 coinType) = abi.decode(data[4:], (bytes32, uint256));
            return abi.encode(coinType == 60 ? abi.encodePacked(a) : bytes(""));
        }
        if (sel == TEXT) {
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            return abi.encode(isParent ? _parentText(key) : s.text(key));
        }
        revert UnsupportedResolverProfile(sel);
    }

    function _parentText(string memory key) internal view returns (string memory) {
        bytes32 k = keccak256(bytes(key));
        if (k == keccak256("description")) return description;
        if (k == keccak256("s2t.strategies")) return strategiesText();
        if (k == keccak256("s2t.count")) return LibStr.toString(labels.length);
        if (k == keccak256("s2t.market")) return LibStr.toHex(address(this));
        return "";
    }

    function _lookup(bytes calldata name) internal view returns (bool isParent, StrategyAgent s) {
        bytes32 h = keccak256(name);
        if (h == keccak256(parentDns)) return (true, StrategyAgent(payable(address(0))));
        uint256 len = uint8(name[0]);
        if (len == 0 || name.length < len + 2) revert UnknownName();
        if (keccak256(name[len + 1:]) != keccak256(parentDns)) revert UnknownName();
        s = strategyOf[keccak256(name[1:len + 1])];
        if (address(s) == address(0)) revert UnknownName();
    }

    function namehash(bytes memory dns, uint256 offset) public pure returns (bytes32) {
        uint256 len = uint8(dns[offset]);
        if (len == 0) return bytes32(0);
        bytes32 rest = namehash(dns, offset + len + 1);
        bytes32 lh;
        assembly {
            lh := keccak256(add(add(dns, 0x21), offset), len)
        }
        return keccak256(abi.encodePacked(rest, lh));
    }
}
