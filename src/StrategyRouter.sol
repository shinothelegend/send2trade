// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IStrategyRouter} from "./IStrategyRouter.sol";
import {PoolKey, SwapParams, IPoolManager, IUnlockCallback, IStateView} from "./V4.sol";

interface IENSv2Registry {
    function getResolver(string calldata label) external view returns (address);
}

/// The resolver for <parent>.eth: text records per node and the owner of each subname.
interface IS2TResolver {
    function text(bytes32 node, string calldata key) external view returns (string memory);
    function ownerOfNode(bytes32 node) external view returns (address);
}

interface IAggregatorV3 {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IS2TFactory {
    function parentLabel() external view returns (string memory);
}

/// @title StrategyRouter
/// @notice One router per strategy name (EIP-1167 clone). Send ETH to the name and receive()
/// does the rest: it reads the strategy's policy from its ENS text records on-chain at
/// execution time (fail closed), checks it, pays the fee to whoever owns the ENS name,
/// swaps the rest on Uniswap v4 with a price floor, and sends the output token to the sender,
/// all in one transaction. Anything that fails is refunded in the same transaction.
contract StrategyRouter is IStrategyRouter, IUnlockCallback {
    uint256 public constant MAX_FEE_BPS = 100; // hard cap, whatever the ENS record says
    uint256 public constant MAX_SLIPPAGE_BPS = 1000; // hard cap
    uint256 public constant ABS_MAX_ETH = 0.1 ether; // hard ceiling, whatever the ENS record says
    uint256 public constant ORACLE_MAX_AGE = 6 hours;

    IPoolManager public immutable poolManager;
    IStateView public immutable stateView;
    IENSv2Registry public immutable ensRegistry; // ENSv2 .eth registry
    IAggregatorV3 public immutable ethUsdFeed; // Chainlink ETH/USD

    address public factory;
    string public parentLabel;
    bytes32 public ensNode;
    address public tokenOut;
    uint24 public poolFee;
    int24 public tickSpacing;

    mapping(address => uint256) public refunds;
    mapping(address => uint256) public feesOwed;
    uint256 public escrowTotal;

    mapping(uint256 day => uint256 wei_) public dailyVolume;
    uint256 public executions;
    uint256 public rejections;
    uint256 public volumeEth;
    uint256 public volumeOut;

    uint256 private locked;

    error AlreadyInitialized();
    error NotPoolManager();
    error Reentrancy();
    error NothingToClaim();
    error BadPoolFee();

    struct Policy {
        uint256 maxEth;
        uint256 feeBps;
        uint256 slippageBps;
        uint256 dailyCap;
        bool paused;
        address owner;
    }

    constructor(IPoolManager pm, IStateView sv, IENSv2Registry reg, IAggregatorV3 feed) {
        poolManager = pm;
        stateView = sv;
        ensRegistry = reg;
        ethUsdFeed = feed;
        factory = address(1); // the implementation itself can never be initialized
    }

    function initialize(bytes32 node, address tokenOut_, uint24 poolFee_) external {
        if (factory != address(0)) revert AlreadyInitialized();
        factory = msg.sender;
        parentLabel = IS2TFactory(msg.sender).parentLabel();
        ensNode = node;
        tokenOut = tokenOut_;
        poolFee = poolFee_;
        if (poolFee_ == 100) tickSpacing = 1;
        else if (poolFee_ == 500) tickSpacing = 10;
        else if (poolFee_ == 3000) tickSpacing = 60;
        else if (poolFee_ == 10000) tickSpacing = 200;
        else revert BadPoolFee();
        locked = 1;
    }

    // ------------------------------------------------------------------ trigger

    receive() external payable {
        if (msg.sender == address(poolManager)) return;
        if (locked != 1) revert Reentrancy();
        locked = 2;

        (Reason r, Policy memory p) = _check(msg.value);
        if (r != Reason.OK) {
            _reject(msg.sender, msg.value, r);
        } else {
            uint256 fee = (msg.value * p.feeBps) / 10_000;
            uint256 amountIn = msg.value - fee;
            uint256 minOut = _spotOut(amountIn) * (10_000 - p.slippageBps) / 10_000;
            try poolManager.unlock(abi.encode(msg.sender, amountIn, minOut, p.slippageBps)) returns (bytes memory res) {
                uint256 out = abi.decode(res, (uint256));
                dailyVolume[block.timestamp / 1 days] += msg.value;
                executions++;
                volumeEth += msg.value;
                volumeOut += out;
                uint256 oracleOut = _oracleOut(amountIn);
                emit Executed(msg.sender, msg.value, fee, out, oracleOut);
                if (fee != 0) _payFee(p.owner, fee); // CEI: state and event first
            } catch {
                _reject(msg.sender, msg.value, Reason.SLIPPAGE_OR_SWAP_FAIL);
            }
        }
        locked = 1;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (address payer, uint256 amountIn, uint256 minOut, uint256 slip) =
            abi.decode(data, (address, uint256, uint256, uint256));
        PoolKey memory key = poolKey();
        int256 delta = poolManager.swap(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: _priceLimit(slip)}),
            ""
        );
        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        require(uint256(int256(-a0)) == amountIn, "partial fill");
        uint256 out = uint256(int256(a1));
        require(out >= minOut, "below floor");
        poolManager.settle{value: amountIn}();
        poolManager.take(key.currency1, payer, out);
        return abi.encode(out);
    }

    // ------------------------------------------------------------------ pull escrow

    function claimRefund() external {
        uint256 a = refunds[msg.sender];
        if (a == 0) revert NothingToClaim();
        refunds[msg.sender] = 0;
        escrowTotal -= a;
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok, "claim failed");
    }

    function claimFees() external {
        uint256 a = feesOwed[msg.sender];
        if (a == 0) revert NothingToClaim();
        feesOwed[msg.sender] = 0;
        escrowTotal -= a;
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok, "claim failed");
    }

    // ------------------------------------------------------------------ views

    function preview(address, uint256 ethIn) external view returns (Reason r, uint256 minOut, uint256 fee) {
        Policy memory p;
        (r, p) = _check(ethIn);
        if (r != Reason.OK) return (r, 0, 0);
        fee = (ethIn * p.feeBps) / 10_000;
        minOut = _spotOut(ethIn - fee) * (10_000 - p.slippageBps) / 10_000;
    }

    function poolKey() public view returns (PoolKey memory) {
        return PoolKey(address(0), tokenOut, poolFee, tickSpacing, address(0));
    }

    function poolId() public view returns (bytes32) {
        return keccak256(abi.encode(poolKey()));
    }

    /// Reads the live policy from ENS: ETHRegistry(v2).getResolver(parent) -> resolver.text(node, key).
    function policy() public view returns (bool ok, Policy memory p) {
        address res;
        try ensRegistry.getResolver(parentLabel) returns (address a) {
            res = a;
        } catch {
            return (false, p);
        }
        if (res == address(0)) return (false, p);
        IS2TResolver r = IS2TResolver(res);
        bool ok1;
        bool ok2;
        bool ok3;
        bool ok4;
        (ok1, p.maxEth) = _readDecimal(r, "s2t.maxEth", 18);
        (ok2, p.feeBps) = _readDecimal(r, "s2t.feeBps", 0);
        (ok3, p.slippageBps) = _readDecimal(r, "s2t.maxSlippageBps", 0);
        (ok4, p.dailyCap) = _readDecimal(r, "s2t.dailyCapEth", 18);
        try r.text(ensNode, "s2t.paused") returns (string memory s) {
            p.paused = keccak256(bytes(s)) == keccak256("1") || keccak256(bytes(s)) == keccak256("true");
        } catch {
            return (false, p);
        }
        try r.ownerOfNode(ensNode) returns (address o) {
            p.owner = o;
        } catch {
            return (false, p);
        }
        ok = ok1 && ok2 && ok3 && ok4 && p.owner != address(0) && p.feeBps <= MAX_FEE_BPS
            && p.slippageBps > 0 && p.slippageBps <= MAX_SLIPPAGE_BPS && p.maxEth > 0;
    }

    // ------------------------------------------------------------------ internal

    function _check(uint256 value) internal view returns (Reason, Policy memory p) {
        bool ok;
        (ok, p) = policy();
        if (!ok) return (Reason.POLICY_UNREADABLE, p);
        if (p.paused) return (Reason.PAUSED, p);
        if (value > p.maxEth || value > ABS_MAX_ETH || value == 0) return (Reason.OVER_MAX_ETH, p);
        if (dailyVolume[block.timestamp / 1 days] + value > p.dailyCap) return (Reason.DAILY_CAP, p);
        (, int256 answer,, uint256 updatedAt,) = ethUsdFeed.latestRoundData();
        if (answer <= 0 || block.timestamp - updatedAt > ORACLE_MAX_AGE) return (Reason.ORACLE_STALE, p);
        return (Reason.OK, p);
    }

    function _reject(address to, uint256 amount, Reason r) internal {
        rejections++;
        emit Rejected(to, amount, r);
        (bool ok,) = to.call{value: amount, gas: 50_000}("");
        if (!ok) {
            refunds[to] += amount;
            escrowTotal += amount;
            emit RefundEscrowed(to, amount);
        }
    }

    function _payFee(address owner, uint256 fee) internal {
        (bool ok,) = owner.call{value: fee, gas: 50_000}("");
        if (!ok) {
            feesOwed[owner] += fee;
            escrowTotal += fee;
            emit FeeEscrowed(owner, fee);
        }
    }

    function _readDecimal(IS2TResolver r, string memory key, uint8 decimals) internal view returns (bool, uint256) {
        try r.text(ensNode, key) returns (string memory s) {
            return parseDecimal(s, decimals);
        } catch {
            return (false, 0);
        }
    }

    /// "0.01" with 18 decimals -> 1e16. Rejects empty strings, signs, spaces, extra dots,
    /// and more fractional digits than `decimals`.
    function parseDecimal(string memory s, uint8 decimals) public pure returns (bool, uint256) {
        bytes memory b = bytes(s);
        if (b.length == 0 || b.length > 40) return (false, 0);
        uint256 intPart;
        uint256 frac;
        uint256 fracDigits;
        bool dot;
        bool anyDigit;
        for (uint256 i; i < b.length; i++) {
            bytes1 c = b[i];
            if (c == ".") {
                if (dot) return (false, 0);
                dot = true;
                continue;
            }
            if (c < "0" || c > "9") return (false, 0);
            anyDigit = true;
            uint256 d = uint8(c) - 48;
            if (dot) {
                if (++fracDigits > decimals) return (false, 0);
                frac = frac * 10 + d;
            } else {
                intPart = intPart * 10 + d;
            }
        }
        if (!anyDigit) return (false, 0);
        return (true, intPart * 10 ** decimals + frac * 10 ** (decimals - fracDigits));
    }

    function _spotOut(uint256 amountIn) internal view returns (uint256) {
        (uint160 sqrtP,,,) = stateView.getSlot0(poolId());
        return (((amountIn * uint256(sqrtP)) >> 96) * uint256(sqrtP)) >> 96;
    }

    function _oracleOut(uint256 amountIn) internal view returns (uint256) {
        (, int256 answer,,,) = ethUsdFeed.latestRoundData();
        return answer <= 0 ? 0 : (amountIn * uint256(answer)) / 1e20; // 8-dec USD -> 6-dec USDC
    }

    function _priceLimit(uint256 slip) internal view returns (uint160) {
        (uint160 sqrtP,,,) = stateView.getSlot0(poolId());
        uint256 factor = _sqrt(((10_000 - slip) * 1e36) / 10_000);
        return uint160((uint256(sqrtP) * factor) / 1e18);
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
