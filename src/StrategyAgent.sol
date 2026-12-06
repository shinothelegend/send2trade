// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey, SwapParams, IPoolManager, IUnlockCallback, IStateView} from "./V4.sol";
import {LibStr} from "./LibStr.sol";

/// @title StrategyAgent
/// @notice A trading strategy you call with a plain ETH transfer. `receive()` checks the
/// policy on-chain; if it passes, the ETH is swapped on a Uniswap v4 pool and the output token
/// goes straight back to the sender in the same transaction. If the policy fails (size outside
/// the band, paused, or the swap would move the price past the slippage cap), the full amount
/// is refunded to the sender in the same transaction. The contract never holds user funds
/// between transactions. Its track record lives in storage and is served as ENS text records
/// by the Send2TradeMarket resolver, so every fill updates the strategy's ENS record atomically.
contract StrategyAgent is IUnlockCallback {
    using LibStr for uint256;

    uint16 public constant MAX_FEE_BPS = 100; // 1% hard cap, immutable
    uint16 public constant MAX_SLIPPAGE_BPS = 1000; // 10%

    struct Config {
        PoolKey key; // currency0 must be native ETH (address(0))
        uint256 minIn;
        uint256 maxIn;
        uint16 slippageBps; // max price impact of this swap, vs the pool's pre-swap price
        uint16 feeBps; // strategy fee, taken from the ETH input
        address feeRecipient;
        string symbolOut;
        string description;
    }

    enum Status {
        None,
        Filled,
        Refused
    }

    struct Receipt {
        address from;
        uint256 amountIn;
        uint256 amountOut;
        uint256 fee;
        uint64 blockNumber;
        Status status;
        string reason;
    }

    IPoolManager public immutable poolManager;
    IStateView public immutable stateView;
    address public immutable market;
    address public owner;
    string public label;

    Config internal cfg;
    bool public paused;

    // Track record
    uint256 public fills;
    uint256 public refusals;
    uint256 public volumeIn; // wei, gross
    uint256 public volumeOut; // output token base units
    uint256 public feesEarned; // wei
    Receipt public lastReceipt;

    uint256 private locked = 1;

    event Filled(address indexed from, uint256 amountIn, uint256 amountOut, uint256 fee, uint256 fillNumber);
    event Refused(address indexed from, uint256 amount, string reason);
    event PolicyUpdated(uint256 minIn, uint256 maxIn, uint16 slippageBps, uint16 feeBps, address feeRecipient);
    event Paused(bool paused);

    error NotOwner();
    error NotPoolManager();
    error BadConfig(string why);
    error Reentrancy();
    error RefundFailed();
    error FeeTransferFailed();
    error SlippageExceeded(uint256 wanted, uint256 filled);

    constructor(IPoolManager pm, IStateView sv, address owner_, string memory label_, Config memory c) {
        poolManager = pm;
        stateView = sv;
        market = msg.sender;
        owner = owner_;
        label = label_;
        if (c.key.currency0 != address(0)) revert BadConfig("currency0 must be ETH");
        if (c.key.currency1 == address(0)) revert BadConfig("no output token");
        cfg.key = c.key;
        cfg.symbolOut = c.symbolOut;
        cfg.description = c.description;
        _setPolicy(c.minIn, c.maxIn, c.slippageBps, c.feeBps, c.feeRecipient);
    }

    // ------------------------------------------------------------------ trigger

    /// @notice The whole API: send ETH here (or to this strategy's ENS name).
    receive() external payable {
        if (msg.sender == address(poolManager)) return; // never expected, but harmless
        if (locked != 1) revert Reentrancy();
        locked = 2;

        string memory reason = _policyCheck(msg.value);
        if (bytes(reason).length != 0) {
            _refund(msg.sender, msg.value, reason);
        } else {
            uint256 fee = (msg.value * cfg.feeBps) / 10_000;
            uint256 amountIn = msg.value - fee;
            try poolManager.unlock(abi.encode(msg.sender, amountIn)) returns (bytes memory res) {
                uint256 out = abi.decode(res, (uint256));
                if (fee != 0) {
                    (bool ok,) = cfg.feeRecipient.call{value: fee}("");
                    if (!ok) revert FeeTransferFailed();
                }
                fills++;
                volumeIn += msg.value;
                volumeOut += out;
                feesEarned += fee;
                lastReceipt = Receipt(msg.sender, msg.value, out, fee, uint64(block.number), Status.Filled, "");
                emit Filled(msg.sender, msg.value, out, fee, fills);
            } catch {
                _refund(msg.sender, msg.value, "slippage");
            }
        }
        locked = 1;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (address payer, uint256 amountIn) = abi.decode(data, (address, uint256));
        PoolKey memory key = cfg.key;
        int256 delta = poolManager.swap(
            key, SwapParams({zeroForOne: true, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: priceLimit()}), ""
        );
        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        uint256 paid = uint256(int256(-a0));
        // Fill-or-refund: a partial fill means the price limit (slippage cap) was hit.
        if (paid != amountIn) revert SlippageExceeded(amountIn, paid);
        uint256 out = uint256(int256(a1));
        poolManager.settle{value: amountIn}();
        poolManager.take(key.currency1, payer, out);
        return abi.encode(out);
    }

    // ------------------------------------------------------------------ views

    function poolId() public view returns (bytes32) {
        return keccak256(abi.encode(cfg.key));
    }

    /// sqrt price limit = current sqrtPrice * sqrt(1 - slippage). zeroForOne moves price down.
    function priceLimit() public view returns (uint160) {
        (uint160 sqrtP,,,) = stateView.getSlot0(poolId());
        uint256 factor = _sqrt(((10_000 - uint256(cfg.slippageBps)) * 1e36) / 10_000); // 1e18 scale
        return uint160((uint256(sqrtP) * factor) / 1e18);
    }

    function config() external view returns (Config memory) {
        return cfg;
    }

    function policyCheck(uint256 amount) external view returns (string memory) {
        return _policyCheck(amount);
    }

    /// @notice ENS text record values, computed from live state.
    function text(string calldata key) external view returns (string memory) {
        bytes32 k = keccak256(bytes(key));
        if (k == keccak256("description")) return cfg.description;
        if (k == keccak256("s2t.kind")) return "swap";
        if (k == keccak256("s2t.tokenIn")) return "ETH";
        if (k == keccak256("s2t.tokenOut")) return LibStr.toHex(cfg.key.currency1);
        if (k == keccak256("s2t.tokenOutSymbol")) return cfg.symbolOut;
        if (k == keccak256("s2t.pool")) return LibStr.toHex(poolId());
        if (k == keccak256("s2t.poolFee")) return uint256(cfg.key.fee).toString();
        if (k == keccak256("s2t.minIn")) return cfg.minIn.toString();
        if (k == keccak256("s2t.maxIn")) return cfg.maxIn.toString();
        if (k == keccak256("s2t.slippageBps")) return uint256(cfg.slippageBps).toString();
        if (k == keccak256("s2t.feeBps")) return uint256(cfg.feeBps).toString();
        if (k == keccak256("s2t.feeRecipient")) return LibStr.toHex(cfg.feeRecipient);
        if (k == keccak256("s2t.paused")) return paused ? "1" : "0";
        if (k == keccak256("s2t.owner")) return LibStr.toHex(owner);
        if (k == keccak256("s2t.fills")) return fills.toString();
        if (k == keccak256("s2t.refusals")) return refusals.toString();
        if (k == keccak256("s2t.volumeIn")) return volumeIn.toString();
        if (k == keccak256("s2t.volumeOut")) return volumeOut.toString();
        if (k == keccak256("s2t.feesEarned")) return feesEarned.toString();
        if (k == keccak256("s2t.lastReceipt")) return _receiptString();
        if (k == keccak256("s2t.policy")) {
            return string.concat(
                "in=ETH;out=",
                cfg.symbolOut,
                ";minIn=",
                cfg.minIn.toString(),
                ";maxIn=",
                cfg.maxIn.toString(),
                ";slippageBps=",
                uint256(cfg.slippageBps).toString(),
                ";feeBps=",
                uint256(cfg.feeBps).toString(),
                ";poolFee=",
                uint256(cfg.key.fee).toString()
            );
        }
        return "";
    }

    // ------------------------------------------------------------------ owner

    function setPolicy(uint256 minIn, uint256 maxIn, uint16 slippageBps, uint16 feeBps, address feeRecipient)
        external
    {
        if (msg.sender != owner) revert NotOwner();
        _setPolicy(minIn, maxIn, slippageBps, feeBps, feeRecipient);
    }

    function setPaused(bool p) external {
        if (msg.sender != owner) revert NotOwner();
        paused = p;
        emit Paused(p);
    }

    // ------------------------------------------------------------------ internal

    function _policyCheck(uint256 amount) internal view returns (string memory) {
        if (paused) return "paused";
        if (amount < cfg.minIn) return "below-min";
        if (amount > cfg.maxIn) return "above-max";
        return "";
    }

    function _refund(address to, uint256 amount, string memory reason) internal {
        refusals++;
        lastReceipt = Receipt(to, amount, 0, 0, uint64(block.number), Status.Refused, reason);
        emit Refused(to, amount, reason);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert RefundFailed(); // whole tx reverts: sender still keeps the ETH
    }

    function _setPolicy(uint256 minIn, uint256 maxIn, uint16 slippageBps, uint16 feeBps, address feeRecipient)
        internal
    {
        if (minIn == 0 || maxIn < minIn) revert BadConfig("size band");
        if (slippageBps == 0 || slippageBps > MAX_SLIPPAGE_BPS) revert BadConfig("slippage");
        if (feeBps > MAX_FEE_BPS) revert BadConfig("fee");
        if (feeBps != 0 && feeRecipient == address(0)) revert BadConfig("fee recipient");
        cfg.minIn = minIn;
        cfg.maxIn = maxIn;
        cfg.slippageBps = slippageBps;
        cfg.feeBps = feeBps;
        cfg.feeRecipient = feeRecipient;
        emit PolicyUpdated(minIn, maxIn, slippageBps, feeBps, feeRecipient);
    }

    function _receiptString() internal view returns (string memory) {
        Receipt memory r = lastReceipt;
        if (r.status == Status.None) return "";
        return string.concat(
            r.status == Status.Filled ? "filled" : string.concat("refused:", r.reason),
            ";block=",
            uint256(r.blockNumber).toString(),
            ";from=",
            LibStr.toHex(r.from),
            ";in=",
            r.amountIn.toString(),
            ";out=",
            r.amountOut.toString(),
            ";fee=",
            r.fee.toString()
        );
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x >> 1) + 1;
        while (y < z) {
            z = y;
            y = (x / y + y) >> 1;
        }
    }
}
