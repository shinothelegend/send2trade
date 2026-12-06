// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IStrategyRouter} from "./IStrategyRouter.sol";
import {PoolKey, SwapParams, IPoolManager, IUnlockCallback, IStateView, IERC20Min} from "./V4.sol";

interface IENSv2Registry {
    function getResolver(string calldata label) external view returns (address);
}

/// The resolver for <parent>.eth: text records per node and the owner of each subname.
interface IS2TResolver {
    function text(bytes32 node, string calldata key) external view returns (string memory);
    function ownerOfNode(bytes32 node) external view returns (address);
    function parentOfNode(bytes32 node) external view returns (bytes32);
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
/// execution time (fail closed), checks it, swaps the full amount on Uniswap v4 with a price
/// floor and sends the output token to the sender, all in one transaction. The strategy is
/// paid only for beating a plain swap on the default pool: a share of the uplift, capped by
/// its ENS feeBps, paid in the output token to whoever owns the ENS name. Anything that fails
/// is refunded in the same transaction.
contract StrategyRouter is IStrategyRouter, IUnlockCallback {
    uint256 public constant MAX_FEE_BPS = 100; // hard cap, whatever the ENS record says
    uint256 public constant MAX_SLIPPAGE_BPS = 1000; // hard cap
    uint256 public constant ABS_MAX_ETH = 0.1 ether; // hard ceiling, whatever the ENS record says
    uint256 public constant ORACLE_MAX_AGE = 6 hours;
    uint24 public constant BENCHMARK_POOL_FEE = 3000; // the default 0.30% tier is the "plain swap"
    int24 public constant BENCHMARK_TICK_SPACING = 60;
    uint256 public constant UPLIFT_SHARE_BPS = 5000; // the strategy may keep up to half of what it beat the benchmark by
    uint256 public constant DEMOTE_MIN_EXECUTIONS = 5;
    uint256 public constant DEMOTE_WIN_RATE_PCT = 40;
    uint256 public constant FORK_ROYALTY_BPS = 2000; // a fork pays 20% of its performance fee to its parent's owner
    uint24 public constant AUTO_TIER = 0; // poolFee 0 = pick the best v4 fee tier at execution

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
    uint256 public wins;
    int256 public upliftBpsSum;
    bool public demoted;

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
        uint256 minOutPerEth; // optional limit (s2t.minUsdcPerEth, tokenOut base units per 1 ETH); 0 = none
        address parentOwner; // owner of the strategy this one was forked from (0 if none)
        bytes32 parentNode;
    }

    event ForkRoyalty(address indexed parentOwner, bytes32 indexed parentNode, uint256 amount);
    event TierChosen(uint24 poolFee, uint256 quotedOut);
    event GuaranteePaid(address indexed sender, uint256 shortfall, uint256 paid);
    event Bonded(address indexed owner, uint256 amount, uint256 bondBalance);
    event UnbondRequested(address indexed owner, uint256 amount, uint256 readyAt);
    event Unbonded(address indexed owner, uint256 amount, uint256 bondBalance);

    uint256 public constant UNBOND_DELAY = 10 minutes;
    /// Best-execution bond, in tokenOut. If a fill pays less than the plain-swap benchmark, the
    /// router tops the sender up from this bond in the same transaction. The bond belongs to the
    /// strategy (it moves with the ENS name); only the name's current owner can bond or unbond.
    uint256 public bondBalance;
    uint256 public unbondAmount;
    uint256 public unbondReadyAt;
    uint256 public guaranteesPaid; // count
    uint256 public guaranteeTotal; // tokenOut paid from the bond
    error NotNameOwner();
    error UnbondNotReady();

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
        if (poolFee_ == AUTO_TIER) tickSpacing = 0;
        else if (poolFee_ == 100) tickSpacing = 1;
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
            (PoolKey memory key, uint256 quoted) = bestPool(msg.value);
            if (poolFee == AUTO_TIER) emit TierChosen(key.fee, quoted);
            uint256 minOut = _floor(key, msg.value, p.slippageBps);
            uint256 limitOut = (msg.value * p.minOutPerEth) / 1e18; // the limit is also enforced on the actual fill
            if (limitOut > minOut) minOut = limitOut;
            uint256 bench = benchmarkOut(msg.value);
            try poolManager.unlock(
                abi.encode(msg.sender, msg.value, minOut, p.slippageBps, bench, p.feeBps, key.fee, key.tickSpacing)
            ) returns (bytes memory res) {
                (uint256 out, uint256 fee) = abi.decode(res, (uint256, uint256));
                _record(msg.sender, msg.value, out, fee, bench);
                if (out < bench && bondBalance != 0) _payGuarantee(msg.sender, bench - out);
                if (fee != 0) _splitFee(p, fee);
            } catch {
                _reject(msg.sender, msg.value, Reason.SLIPPAGE_OR_SWAP_FAIL);
            }
        }
        locked = 1;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (address payer, uint256 amountIn, uint256 minOut, uint256 slip, uint256 bench, uint256 feeBps, uint24 fee24, int24 ts) =
            abi.decode(data, (address, uint256, uint256, uint256, uint256, uint256, uint24, int24));
        PoolKey memory key = PoolKey(address(0), tokenOut, fee24, ts, address(0));
        int256 delta = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: _priceLimit(keccak256(abi.encode(key)), slip)
            }),
            ""
        );
        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        require(uint256(int256(-a0)) == amountIn, "partial fill");
        uint256 out = uint256(int256(a1));
        require(out >= minOut, "below floor");
        uint256 fee = performanceFee(out, bench, feeBps);
        poolManager.settle{value: amountIn}();
        poolManager.take(key.currency1, payer, out - fee);
        if (fee != 0) poolManager.take(key.currency1, address(this), fee);
        return abi.encode(out, fee);
    }

    /// Performance fee: zero unless the strategy beat the plain-swap benchmark; then at most
    /// UPLIFT_SHARE_BPS of the uplift, and never more than feeBps (from ENS, hard-capped) of the output.
    function performanceFee(uint256 out, uint256 bench, uint256 feeBps) public pure returns (uint256) {
        if (out <= bench) return 0;
        uint256 share = ((out - bench) * UPLIFT_SHARE_BPS) / 10_000;
        uint256 cap = (out * feeBps) / 10_000;
        return share < cap ? share : cap;
    }

    /// What a plain swap of `ethIn` on the default 0.30% pool pays at the current mid price,
    /// after that pool's LP fee (price impact ignored, so the benchmark is slightly generous).
    function benchmarkOut(uint256 ethIn) public view returns (uint256) {
        bytes32 id = keccak256(abi.encode(PoolKey(address(0), tokenOut, BENCHMARK_POOL_FEE, BENCHMARK_TICK_SPACING, address(0))));
        return _spotOut(id, ethIn) * (1_000_000 - BENCHMARK_POOL_FEE) / 1_000_000;
    }

    function scorecard() external view returns (uint256, uint256, int256, uint256, bool) {
        return (executions, wins, upliftBpsSum, rejections, demoted);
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

    /// Fees are paid in tokenOut; if the push to the name owner failed they wait here.
    // ------------------------------------------------------------------ best-execution bond

    function bond(uint256 amount) external {
        _onlyNameOwner();
        require(IERC20Min(tokenOut).transferFrom(msg.sender, address(this), amount), "bond transfer");
        bondBalance += amount;
        emit Bonded(msg.sender, amount, bondBalance);
    }

    /// Starts the time lock. The bond keeps covering fills until unbond() runs.
    function requestUnbond(uint256 amount) external {
        _onlyNameOwner();
        unbondAmount = amount;
        unbondReadyAt = block.timestamp + UNBOND_DELAY;
        emit UnbondRequested(msg.sender, amount, unbondReadyAt);
    }

    function unbond() external {
        _onlyNameOwner();
        if (unbondReadyAt == 0 || block.timestamp < unbondReadyAt) revert UnbondNotReady();
        uint256 a = unbondAmount < bondBalance ? unbondAmount : bondBalance;
        bondBalance -= a;
        unbondAmount = 0;
        unbondReadyAt = 0;
        require(IERC20Min(tokenOut).transfer(msg.sender, a), "unbond transfer");
        emit Unbonded(msg.sender, a, bondBalance);
    }

    function guaranteeStats() external view returns (uint256 balance, uint256 count, uint256 total, uint256 pendingUnbond, uint256 readyAt) {
        return (bondBalance, guaranteesPaid, guaranteeTotal, unbondAmount, unbondReadyAt);
    }

    function _payGuarantee(address to, uint256 shortfall) internal {
        uint256 paid = shortfall < bondBalance ? shortfall : bondBalance;
        bondBalance -= paid;
        guaranteesPaid++;
        guaranteeTotal += paid;
        emit GuaranteePaid(to, shortfall, paid);
        require(IERC20Min(tokenOut).transfer(to, paid), "guarantee transfer");
    }

    function _onlyNameOwner() internal view {
        (bool ok, Policy memory p) = policy();
        if (!ok || p.owner != msg.sender) revert NotNameOwner();
    }

    function claimFees() external {
        uint256 a = feesOwed[msg.sender];
        if (a == 0) revert NothingToClaim();
        feesOwed[msg.sender] = 0;
        require(IERC20Min(tokenOut).transfer(msg.sender, a), "claim failed");
    }

    // ------------------------------------------------------------------ views

    /// minOut: the floor the swap must clear (before fee). fee: the performance fee at today's
    /// mid prices (0 if this strategy would not beat the benchmark), in tokenOut units.
    function preview(address, uint256 ethIn) external view returns (Reason r, uint256 minOut, uint256 fee) {
        Policy memory p;
        (r, p) = _check(ethIn);
        if (r != Reason.OK) return (r, 0, 0);
        (PoolKey memory key, uint256 quoted) = bestPool(ethIn);
        minOut = _floor(key, ethIn, p.slippageBps);
        fee = performanceFee(quoted, benchmarkOut(ethIn), p.feeBps);
    }

    /// The fixed pool, or (poolFee 0) the best ETH/tokenOut v4 fee tier for this amount. The
    /// quote is exact for a swap that stays inside the current tick range: it uses the pool's
    /// active liquidity and charges the LP fee on the input.
    function bestPool(uint256 ethIn) public view returns (PoolKey memory best, uint256 bestOut) {
        if (poolFee != AUTO_TIER) {
            best = poolKey();
            return (best, quoteInRange(best, ethIn));
        }
        uint24[4] memory fees = [uint24(100), 500, 3000, 10000];
        int24[4] memory spacings = [int24(1), 10, 60, 200];
        for (uint256 i; i < 4; i++) {
            PoolKey memory k = PoolKey(address(0), tokenOut, fees[i], spacings[i], address(0));
            uint256 q = quoteInRange(k, ethIn);
            if (q > bestOut) {
                bestOut = q;
                best = k;
            }
        }
        require(bestOut != 0, "no liquid tier");
    }

    function quoteInRange(PoolKey memory key, uint256 ethIn) public view returns (uint256) {
        bytes32 id = keccak256(abi.encode(key));
        (uint160 sqrtP,,,) = stateView.getSlot0(id);
        uint256 liq = stateView.getLiquidity(id);
        if (sqrtP == 0 || liq == 0) return 0;
        uint256 amount = ethIn * (1_000_000 - key.fee) / 1_000_000;
        uint256 s = uint256(sqrtP);
        uint256 sNew = (liq * s) / (liq + ((amount * s) >> 96));
        return (liq * (s - sNew)) >> 96;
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
        try r.text(ensNode, "s2t.minUsdcPerEth") returns (string memory lim) {
            if (bytes(lim).length != 0) {
                bool okL;
                (okL, p.minOutPerEth) = parseDecimal(lim, 6);
                if (!okL) return (false, p);
            }
        } catch {
            return (false, p);
        }
        try r.parentOfNode(ensNode) returns (bytes32 pn) {
            if (pn != bytes32(0)) {
                p.parentNode = pn;
                p.parentOwner = r.ownerOfNode(pn);
            }
        } catch {}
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
        if (p.minOutPerEth != 0) {
            (, uint256 q) = bestPool(value);
            if (q < (value * p.minOutPerEth) / 1e18) return (Reason.LIMIT_NOT_MET, p);
        }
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

    function _record(address sender, uint256 ethIn, uint256 out, uint256 fee, uint256 bench) internal {
        dailyVolume[block.timestamp / 1 days] += ethIn;
        executions++;
        volumeEth += ethIn;
        volumeOut += out;
        if (out > bench) wins++;
        if (bench != 0) upliftBpsSum += ((int256(out) - int256(bench)) * 10_000) / int256(bench);
        emit Executed(sender, ethIn, fee, out, _oracleOut(ethIn), bench);
        if (fee == 0) emit FeeWaived(sender, out, bench);
        bool d = executions >= DEMOTE_MIN_EXECUTIONS && wins * 100 < executions * DEMOTE_WIN_RATE_PCT;
        if (d != demoted) {
            demoted = d;
            emit Demoted(d, executions, wins);
        }
    }

    function _splitFee(Policy memory p, uint256 fee) internal {
        if (p.parentOwner != address(0) && p.parentOwner != p.owner) {
            uint256 royalty = (fee * FORK_ROYALTY_BPS) / 10_000;
            if (royalty != 0) {
                emit ForkRoyalty(p.parentOwner, p.parentNode, royalty);
                _payFee(p.parentOwner, royalty);
                fee -= royalty;
            }
        }
        _payFee(p.owner, fee);
    }

    function _payFee(address owner, uint256 fee) internal {
        try IERC20Min(tokenOut).transfer(owner, fee) returns (bool ok) {
            if (ok) return;
        } catch {}
        feesOwed[owner] += fee;
        emit FeeEscrowed(owner, fee);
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

    function _spotOut(bytes32 id, uint256 amountIn) internal view returns (uint256) {
        (uint160 sqrtP,,,) = stateView.getSlot0(id);
        return (((amountIn * uint256(sqrtP)) >> 96) * uint256(sqrtP)) >> 96;
    }

    /// Floor = mid-price output after the pool's LP fee, minus the slippage (price impact) budget.
    function _floor(PoolKey memory key, uint256 ethIn, uint256 slip) internal view returns (uint256) {
        return _spotOut(keccak256(abi.encode(key)), ethIn) * (1_000_000 - key.fee) / 1_000_000 * (10_000 - slip) / 10_000;
    }

    function _oracleOut(uint256 amountIn) internal view returns (uint256) {
        (, int256 answer,,,) = ethUsdFeed.latestRoundData();
        return answer <= 0 ? 0 : (amountIn * uint256(answer)) / 1e20; // 8-dec USD -> 6-dec USDC
    }

    function _priceLimit(bytes32 id, uint256 slip) internal view returns (uint160) {
        (uint160 sqrtP,,,) = stateView.getSlot0(id);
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
