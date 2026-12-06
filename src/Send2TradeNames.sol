// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {StrategyRouter} from "./StrategyRouter.sol";
import {LibStr} from "./LibStr.sol";

/// @title Send2TradeNames
/// @notice The ENS resolver for <parent>.eth (set as its resolver in the ENSv2 .eth registry)
/// and the registry of its strategy subnames. Each `<label>.<parent>.eth`:
///   - resolves (ENSIP-10 wildcard, and direct addr/text by namehash) to its StrategyRouter clone;
///   - has text records (s2t.maxEth, s2t.feeBps, ...) that only the subname's owner can edit,
///     and that the router reads on-chain at execution time;
///   - has an owner that receives the strategy's fees. Transferring the subname transfers the
///     strategy's future earnings.
contract Send2TradeNames {
    bytes4 constant ADDR = 0x3b3b57de; // addr(bytes32)
    bytes4 constant ADDR_COIN = 0xf1cb7e06; // addr(bytes32,uint256)
    bytes4 constant TEXT = 0x59d1d43c; // text(bytes32,string)
    bytes4 constant MULTICALL = 0xac9650d8; // multicall(bytes[])
    bytes4 constant EXTENDED_RESOLVER = 0x9061b923;

    address public immutable routerImplementation;
    string public parentLabel; // e.g. "send2trade"
    bytes public parentDns; // DNS-encoded "<parent>.eth"
    bytes32 public immutable parentNode;
    address public parentOwner;

    string[] public labels;
    mapping(bytes32 labelHash => bytes32 node) public nodeOfLabel;
    mapping(bytes32 node => address) public routerOf;
    mapping(bytes32 node => address) internal owners;
    mapping(bytes32 node => string) public labelOf;
    mapping(bytes32 node => mapping(string key => string)) internal texts;
    mapping(bytes32 node => bytes32 parent) public parentOf; // set for forked strategies

    event StrategyCreated(string label, bytes32 indexed node, address router, address indexed owner);
    event TextChanged(bytes32 indexed node, string indexed indexedKey, string key, string value);
    event StrategyForked(string label, bytes32 indexed node, bytes32 indexed parentNode, address router, address indexed owner);
    event NameTransferred(bytes32 indexed node, address indexed from, address indexed to);

    error LabelTaken(string label);
    error BadLabel();
    error NotNameOwner();
    error UnknownName();
    error UnsupportedResolverProfile(bytes4 selector);
    error BadOverride(string key);

    struct Record {
        string key;
        string value;
    }

    constructor(address routerImpl, string memory parentLabel_) {
        routerImplementation = routerImpl;
        parentLabel = parentLabel_;
        parentDns = abi.encodePacked(uint8(bytes(parentLabel_).length), parentLabel_, uint8(3), "eth", uint8(0));
        parentNode = keccak256(abi.encodePacked(keccak256(abi.encodePacked(bytes32(0), keccak256("eth"))), keccak256(bytes(parentLabel_))));
        parentOwner = msg.sender;
        owners[parentNode] = msg.sender;
    }

    // ------------------------------------------------------------------ strategies

    /// Permissionless: anyone can open a strategy name; the caller owns it and earns its fees.
    /// poolFee 0 = the router picks the best Uniswap v4 fee tier at execution.
    function createStrategy(string calldata label, address tokenOut, uint24 poolFee, Record[] calldata records)
        external
        returns (address router)
    {
        bytes32 node;
        (node, router) = _create(label, msg.sender);
        for (uint256 i; i < records.length; i++) {
            _setText(node, records[i].key, records[i].value);
        }
        StrategyRouter(payable(router)).initialize(node, tokenOut, poolFee);
        emit StrategyCreated(label, node, router, msg.sender);
    }

    /// Fork a strategy: mints `<label>.<parent>.eth` for the caller with a new router clone that
    /// trades the same token on the same pool setting, copies the parent's s2t.* records, and lets
    /// the caller override maxEth / feeBps / maxSlippageBps (empty string = copy) within the hard
    /// caps. The parent's owner earns FORK_ROYALTY_BPS of every performance fee the fork earns.
    function forkStrategy(
        string calldata parentLabel_,
        string calldata label,
        string calldata maxEth,
        string calldata feeBps,
        string calldata maxSlippageBps
    ) external returns (address router) {
        bytes32 pn = nodeOfLabel[keccak256(bytes(parentLabel_))];
        if (pn == bytes32(0)) revert UnknownName();
        StrategyRouter pr = StrategyRouter(payable(routerOf[pn]));
        bytes32 node;
        (node, router) = _create(label, msg.sender);
        parentOf[node] = pn;
        _copyOrSet(pn, node, "s2t.maxEth", maxEth, 18, StrategyRouter(payable(routerImplementation)).ABS_MAX_ETH());
        _copyOrSet(pn, node, "s2t.feeBps", feeBps, 0, StrategyRouter(payable(routerImplementation)).MAX_FEE_BPS());
        _copyOrSet(pn, node, "s2t.maxSlippageBps", maxSlippageBps, 0, StrategyRouter(payable(routerImplementation)).MAX_SLIPPAGE_BPS());
        _setText(node, "s2t.dailyCapEth", texts[pn]["s2t.dailyCapEth"]);
        _setText(node, "s2t.tokenOut", texts[pn]["s2t.tokenOut"]);
        _setText(node, "s2t.forkOf", string.concat(labelOf[pn], ".", parentLabel, ".eth"));
        _setText(node, "description", string.concat("Fork of ", labelOf[pn], ".", parentLabel, ".eth. ", texts[pn]["description"]));
        StrategyRouter(payable(router)).initialize(node, pr.tokenOut(), pr.poolFee());
        emit StrategyCreated(label, node, router, msg.sender);
        emit StrategyForked(label, node, pn, router, msg.sender);
    }

    function parentOfNode(bytes32 node) external view returns (bytes32) {
        return parentOf[node];
    }

    function _copyOrSet(bytes32 from, bytes32 to, string memory key, string calldata v, uint8 decimals, uint256 cap)
        internal
    {
        if (bytes(v).length == 0) {
            _setText(to, key, texts[from][key]);
            return;
        }
        (bool ok, uint256 x) = StrategyRouter(payable(routerImplementation)).parseDecimal(v, decimals);
        if (!ok || x > cap || x == 0) revert BadOverride(key);
        _setText(to, key, v);
    }

    function _create(string calldata label, address owner) internal returns (bytes32 node, address router) {
        bytes memory lb = bytes(label);
        if (lb.length == 0 || lb.length > 63) revert BadLabel();
        for (uint256 i; i < lb.length; i++) {
            bytes1 ch = lb[i];
            if (!((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch == "-")) revert BadLabel();
        }
        bytes32 lh = keccak256(lb);
        if (nodeOfLabel[lh] != bytes32(0)) revert LabelTaken(label);
        node = keccak256(abi.encodePacked(parentNode, lh));
        router = _clone(routerImplementation);
        nodeOfLabel[lh] = node;
        routerOf[node] = router;
        owners[node] = owner;
        labelOf[node] = label;
        labels.push(label);
    }

    function setText(bytes32 node, string calldata key, string calldata value) external {
        if (owners[node] != msg.sender || msg.sender == address(0)) revert NotNameOwner();
        _setText(node, key, value);
    }

    function setTexts(bytes32 node, Record[] calldata records) external {
        if (owners[node] != msg.sender || msg.sender == address(0)) revert NotNameOwner();
        for (uint256 i; i < records.length; i++) {
            _setText(node, records[i].key, records[i].value);
        }
    }

    function transferName(bytes32 node, address to) external {
        if (owners[node] != msg.sender || msg.sender == address(0)) revert NotNameOwner();
        require(to != address(0), "zero owner");
        owners[node] = to;
        if (node == parentNode) parentOwner = to;
        emit NameTransferred(node, msg.sender, to);
    }

    function ownerOfNode(bytes32 node) external view returns (address) {
        return owners[node];
    }

    function labelCount() external view returns (uint256) {
        return labels.length;
    }

    function nodeOf(string calldata label) external view returns (bytes32) {
        return nodeOfLabel[keccak256(bytes(label))];
    }

    // ------------------------------------------------------------------ ENS resolver

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == EXTENDED_RESOLVER || id == ADDR || id == ADDR_COIN || id == TEXT;
    }

    function addr(bytes32 node) public view returns (address) {
        return node == parentNode ? address(this) : routerOf[node];
    }

    function addr(bytes32 node, uint256 coinType) external view returns (bytes memory) {
        address a = addr(node);
        return (coinType != 60 || a == address(0)) ? bytes("") : abi.encodePacked(a);
    }

    function text(bytes32 node, string calldata key) public view returns (string memory) {
        if (node == parentNode) {
            bytes32 k = keccak256(bytes(key));
            if (k == keccak256("s2t.strategies")) return _strategiesText();
            if (k == keccak256("s2t.count")) return LibStr.toString(labels.length);
        }
        address r = routerOf[node];
        if (r != address(0)) {
            bytes32 k = keccak256(bytes(key));
            StrategyRouter sr = StrategyRouter(payable(r));
            if (k == keccak256("s2t.executions")) return LibStr.toString(sr.executions());
            if (k == keccak256("s2t.rejections")) return LibStr.toString(sr.rejections());
            if (k == keccak256("s2t.volumeEthWei")) return LibStr.toString(sr.volumeEth());
            if (k == keccak256("s2t.volumeOut")) return LibStr.toString(sr.volumeOut());
            if (k == keccak256("s2t.owner")) return LibStr.toHex(owners[node]);
            if (k == keccak256("s2t.guaranteed")) return sr.bondBalance() != 0 ? "1" : "0";
            if (k == keccak256("s2t.bond")) return LibStr.toString(sr.bondBalance());
        }
        return texts[node][key];
    }

    /// ENSIP-10 wildcard entry point used by the ENSv2 Universal Resolver.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        bytes32 node = _nodeOfDns(name);
        bytes4 sel = bytes4(data[:4]);
        if (sel == MULTICALL) {
            bytes[] memory calls = abi.decode(data[4:], (bytes[]));
            bytes[] memory results = new bytes[](calls.length);
            for (uint256 i; i < calls.length; i++) {
                results[i] = this.answer(node, calls[i]);
            }
            return abi.encode(results);
        }
        return this.answer(node, data);
    }

    function answer(bytes32 node, bytes calldata data) external view returns (bytes memory) {
        bytes4 sel = bytes4(data[:4]);
        if (sel == ADDR) return abi.encode(addr(node));
        if (sel == ADDR_COIN) {
            (, uint256 coinType) = abi.decode(data[4:], (bytes32, uint256));
            address a = addr(node);
            return abi.encode(coinType == 60 && a != address(0) ? abi.encodePacked(a) : bytes(""));
        }
        if (sel == TEXT) {
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            return abi.encode(this.text(node, key));
        }
        revert UnsupportedResolverProfile(sel);
    }

    // ------------------------------------------------------------------ internal

    function _setText(bytes32 node, string memory key, string memory value) internal {
        texts[node][key] = value;
        emit TextChanged(node, key, key, value);
    }

    function _strategiesText() internal view returns (string memory out) {
        for (uint256 i; i < labels.length; i++) {
            out = i == 0 ? labels[i] : string.concat(out, ",", labels[i]);
        }
    }

    function _nodeOfDns(bytes calldata name) internal view returns (bytes32) {
        if (keccak256(name) == keccak256(parentDns)) return parentNode;
        uint256 len = uint8(name[0]);
        if (len == 0 || name.length < len + 2) revert UnknownName();
        if (keccak256(name[len + 1:]) != keccak256(parentDns)) revert UnknownName();
        bytes32 node = nodeOfLabel[keccak256(name[1:len + 1])];
        if (node == bytes32(0)) revert UnknownName();
        return node;
    }

    function _clone(address impl) internal returns (address inst) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000)
            mstore(add(ptr, 0x14), shl(0x60, impl))
            mstore(add(ptr, 0x28), 0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000)
            inst := create(0, ptr, 0x37)
        }
        require(inst != address(0), "clone failed");
    }
}
