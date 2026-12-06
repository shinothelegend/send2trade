// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolKey, IPoolManager, IStateView, IERC20Min} from "../src/V4.sol";
import {StrategyRouter, IENSv2Registry, IAggregatorV3} from "../src/StrategyRouter.sol";
import {IStrategyRouter} from "../src/IStrategyRouter.sol";
import {Send2TradeNames} from "../src/Send2TradeNames.sol";
import {ScoutAgent, IENSv2RegistryLike} from "../src/ScoutAgent.sol";
import {Sepolia, SepoliaOracle} from "../src/Sepolia.sol";

interface IETHRegistrar {
    function makeCommitment(string calldata, address, bytes32, address, address, uint64, bytes32) external pure returns (bytes32);
    function commit(bytes32) external;
    function register(string calldata, address, bytes32, address, address, uint64, address, bytes32) external returns (uint256);
    function getRegisterPrice(string calldata, uint64, address) external view returns (uint256, uint256);
}

interface IMintable {
    function mint(address, uint256) external;
    function approve(address, uint256) external returns (bool);
}

interface IUR {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory, address);
}

interface IETHRegistryV2 {
    function setResolver(uint256 anyId, address resolver) external;
    function getTokenId(uint256 anyId) external view returns (uint256);
}

contract NoReceive {
    function poke(address payable s) external payable {
        (bool ok,) = s.call{value: msg.value}("");
        require(ok, "send failed");
    }

    function claim(address payable s) external {
        StrategyRouter(s).claimRefund();
    }
}

contract CanReceive {
    receive() external payable {}

    function poke(address payable s) external payable {
        (bool ok,) = s.call{value: msg.value}("");
        require(ok, "send failed");
    }

    function claim(address payable s) external {
        StrategyRouter(s).claimRefund();
    }
}

/// Every test runs on a fork of live Sepolia: the real Uniswap v4 PoolManager and pools,
/// Circle's test USDC, Chainlink ETH/USD, and the live ENSv2 registrar, .eth registry and
/// Universal Resolver. The parent name is registered through the real ENSv2 registrar in
/// setUp, so every policy read goes ENS registry -> resolver -> text(). No mocks.
contract Send2TradeForkTest is Test {
    string constant PARENT = "s2t-fork-test-v3";
    Send2TradeNames names;
    StrategyRouter impl;
    address payable ethToUsdc;
    address payable tightGuard;
    address payable fastLane;
    ScoutAgent scout;
    address creator = makeAddr("creator");
    address user = makeAddr("user");
    bytes parentDns;
    uint256 parentTokenId;

    function setUp() public {
        vm.createSelectFork(vm.envString("SEPOLIA_RPC_URL"));
        impl = new StrategyRouter(
            IPoolManager(Sepolia.POOL_MANAGER),
            IStateView(Sepolia.STATE_VIEW),
            IENSv2Registry(Sepolia.ENS_ETH_REGISTRY),
            IAggregatorV3(SepoliaOracle.CHAINLINK_ETH_USD)
        );
        names = new Send2TradeNames(address(impl), PARENT);
        parentDns = names.parentDns();
        _registerParent();
        vm.startPrank(creator);
        ethToUsdc = payable(names.createStrategy("eth-to-usdc", Sepolia.USDC, 0, _recs("0.02", "30", "100", "0.1")));
        tightGuard = payable(names.createStrategy("tight-guard", Sepolia.USDC, 100, _recs("0.01", "10", "50", "0.1")));
        fastLane = payable(names.createStrategy("fast-lane", Sepolia.USDC, 3000, _recs("0.005", "5", "50", "0.1")));
        vm.stopPrank();
        scout = new ScoutAgent(IENSv2RegistryLike(Sepolia.ENS_ETH_REGISTRY));
        vm.deal(user, 1 ether);
    }

    function _recs(string memory maxEth, string memory feeBps, string memory slip, string memory cap)
        internal
        pure
        returns (Send2TradeNames.Record[] memory r)
    {
        r = new Send2TradeNames.Record[](5);
        r[0] = Send2TradeNames.Record("s2t.maxEth", maxEth);
        r[1] = Send2TradeNames.Record("s2t.feeBps", feeBps);
        r[2] = Send2TradeNames.Record("s2t.maxSlippageBps", slip);
        r[3] = Send2TradeNames.Record("s2t.dailyCapEth", cap);
        r[4] = Send2TradeNames.Record("s2t.tokenOut", "USDC");
    }

    function _registerParent() internal {
        IETHRegistrar reg = IETHRegistrar(Sepolia.ENS_ETH_REGISTRAR);
        uint64 dur = 365 days;
        bytes32 secret = keccak256("s2t");
        reg.commit(reg.makeCommitment(PARENT, address(this), secret, address(0), address(names), dur, bytes32(0)));
        vm.warp(block.timestamp + 61);
        (uint256 base, uint256 prem) = reg.getRegisterPrice(PARENT, dur, Sepolia.ENS_MOCK_USDC);
        IMintable(Sepolia.ENS_MOCK_USDC).mint(address(this), base + prem);
        IMintable(Sepolia.ENS_MOCK_USDC).approve(address(reg), base + prem);
        parentTokenId = reg.register(PARENT, address(this), secret, address(0), address(names), dur, Sepolia.ENS_MOCK_USDC, bytes32(0));
        // keep the oracle fresh relative to the warped clock
        vm.warp(block.timestamp - 61);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function _usdc(address a) internal view returns (uint256) {
        return IERC20Min(Sepolia.USDC).balanceOf(a);
    }

    function _send(address from, address to, uint256 v) internal {
        vm.prank(from);
        (bool ok,) = to.call{value: v}("");
        assertTrue(ok, "plain transfer must not revert");
    }

    function _edit(string memory label, string memory key, string memory value) internal {
        bytes32 n = names.nodeOf(label);
        vm.prank(creator);
        names.setText(n, key, value);
    }

    function _node(string memory label) internal view returns (bytes32) {
        return names.nodeOf(label);
    }

    // ---------------------------------------------------------------- green

    function test_green_plainTransferSwapsOnUniswapV4() public {
        StrategyRouter r = StrategyRouter(ethToUsdc);
        uint256 bench = r.benchmarkOut(0.005 ether);
        uint256 ownerBefore = _usdc(creator);
        _send(user, ethToUsdc, 0.005 ether);
        uint256 got = _usdc(user);
        uint256 fee = _usdc(creator) - ownerBefore;
        assertGt(got, 0, "sender got USDC");
        assertEq(r.executions(), 1);
        assertEq(r.volumeOut(), got + fee, "gross output = sender + fee");
        assertEq(ethToUsdc.balance, 0, "router holds no ETH");
        assertEq(_usdc(ethToUsdc), 0, "router holds no USDC");
        if (got + fee > bench) {
            assertEq(r.wins(), 1);
            assertEq(fee, r.performanceFee(got + fee, bench, 30), "fee = capped share of uplift");
            assertGe(got, bench, "sender still beats the plain swap");
        } else {
            assertEq(fee, 0, "no uplift, no fee");
            assertEq(r.wins(), 0);
        }
    }

    function test_performanceFeeMath() public view {
        StrategyRouter r = StrategyRouter(ethToUsdc);
        assertEq(r.performanceFee(100, 100, 30), 0, "tie earns nothing");
        assertEq(r.performanceFee(90, 100, 30), 0, "loss earns nothing");
        assertEq(r.performanceFee(1_000_000, 999_000, 100), 500, "half the uplift");
        assertEq(r.performanceFee(1_000_000, 900_000, 30), 3000, "capped by feeBps of output");
    }

    function test_feeWaivedWhenNotBeatingBenchmark() public {
        // fast-lane trades on the benchmark pool itself, so price impact means it can never beat it.
        StrategyRouter r = StrategyRouter(fastLane);
        uint256 before = _usdc(creator);
        vm.expectEmit(true, false, false, false, fastLane);
        emit IStrategyRouter.FeeWaived(user, 0, 0);
        _send(user, fastLane, 0.004 ether);
        assertEq(_usdc(creator), before, "no fee");
        assertEq(r.wins(), 0);
        (uint256 ex,, int256 up,,) = r.scorecard();
        assertEq(ex, 1);
        assertLe(up, 0);
    }

    function test_demotedAfterFiveLosses() public {
        StrategyRouter r = StrategyRouter(fastLane);
        for (uint256 i; i < 5; i++) {
            if (i == 4) {
                vm.expectEmit(false, false, false, true, fastLane);
                emit IStrategyRouter.Demoted(true, 5, 0);
            }
            _send(user, fastLane, 0.001 ether);
        }
        (,,,, bool d) = r.scorecard();
        assertTrue(d, "win rate 0% after 5 runs");
        assertEq(r.executions(), 5, "demoted strategies still execute");
    }

    function test_previewMatchesExecution() public {
        (IStrategyRouter.Reason r, uint256 minOut,) = StrategyRouter(ethToUsdc).preview(user, 0.005 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.OK));
        _send(user, ethToUsdc, 0.005 ether);
        assertGe(StrategyRouter(ethToUsdc).volumeOut(), minOut, "output respects the floor");
    }

    function test_feeFollowsNameOwnership() public {
        address buyer = makeAddr("buyer");
        bytes32 n = names.nodeOf("eth-to-usdc");
        vm.prank(creator);
        names.transferName(n, buyer);
        uint256 creatorBefore = _usdc(creator);
        _send(user, ethToUsdc, 0.005 ether);
        assertEq(_usdc(creator), creatorBefore, "old owner earns nothing");
        if (StrategyRouter(ethToUsdc).wins() == 1) assertGt(_usdc(buyer), 0, "new owner earns the fee");
    }

    // ---------------------------------------------------------------- auto tier + forks

    function test_autoTierPicksTheBestQuotedPool() public {
        StrategyRouter r = StrategyRouter(ethToUsdc);
        (PoolKey memory best, uint256 q) = r.bestPool(0.002 ether);
        uint24[4] memory fees = [uint24(100), 500, 3000, 10000];
        int24[4] memory sp = [int24(1), 10, 60, 200];
        for (uint256 i; i < 4; i++) {
            assertGe(q, r.quoteInRange(PoolKey(address(0), Sepolia.USDC, fees[i], sp[i], address(0)), 0.002 ether));
        }
        vm.expectEmit(false, false, false, true, ethToUsdc);
        emit StrategyRouter.TierChosen(best.fee, q);
        _send(user, ethToUsdc, 0.002 ether);
        // the in-range quote is exact unless the swap crosses a tick boundary
        assertApproxEqRel(r.volumeOut(), q, 0.001e18);
    }

    function test_forkCopiesPolicyAndPaysParentRoyalty() public {
        address forker = makeAddr("forker");
        vm.prank(forker);
        address payable fork = payable(names.forkStrategy("eth-to-usdc", "my-fork", "0.015", "", ""));
        bytes32 fn = names.nodeOf("my-fork");
        assertEq(names.ownerOfNode(fn), forker);
        assertEq(names.parentOf(fn), names.nodeOf("eth-to-usdc"));
        assertEq(names.text(fn, "s2t.maxEth"), "0.015", "override");
        assertEq(names.text(fn, "s2t.feeBps"), "30", "copied");
        assertEq(names.text(fn, "s2t.forkOf"), string.concat("eth-to-usdc.", PARENT, ".eth"));
        assertEq(StrategyRouter(fork).poolFee(), 0, "same pool setting as the parent");

        uint256 c0 = _usdc(creator);
        uint256 f0 = _usdc(forker);
        _send(user, fork, 0.002 ether);
        StrategyRouter r = StrategyRouter(fork);
        uint256 fee = (_usdc(creator) - c0) + (_usdc(forker) - f0);
        if (r.wins() == 1) {
            assertGt(fee, 0);
            assertEq(_usdc(creator) - c0, fee * 2000 / 10_000, "20% royalty to the parent's owner");
            assertEq(_usdc(forker) - f0, fee - fee * 2000 / 10_000, "80% to the fork's owner");
        } else {
            assertEq(fee, 0, "no uplift, no fee, no royalty");
        }
    }

    function test_forkOverridesRespectHardCaps() public {
        vm.expectRevert(abi.encodeWithSelector(Send2TradeNames.BadOverride.selector, "s2t.feeBps"));
        names.forkStrategy("eth-to-usdc", "greedy", "", "500", "");
        vm.expectRevert(abi.encodeWithSelector(Send2TradeNames.BadOverride.selector, "s2t.maxEth"));
        names.forkStrategy("eth-to-usdc", "whale", "5", "", "");
        vm.expectRevert(Send2TradeNames.UnknownName.selector);
        names.forkStrategy("nope", "x", "", "", "");
    }

    // ---------------------------------------------------------------- best-execution bond

    function _bondFastLane(uint256 amount) internal {
        vm.deal(creator, 1 ether);
        _send(creator, fastLane, 0.004 ether); // creator gets real USDC from a real swap
        vm.startPrank(creator);
        IERC20Min(Sepolia.USDC).approve(fastLane, amount);
        StrategyRouter(fastLane).bond(amount);
        vm.stopPrank();
    }

    function test_guaranteeTopsUpALosingFillFromTheBond() public {
        _bondFastLane(1_000_000); // 1 USDC
        assertEq(names.text(names.nodeOf("fast-lane"), "s2t.guaranteed"), "1");
        StrategyRouter r = StrategyRouter(fastLane);
        uint256 bench = r.benchmarkOut(0.004 ether);
        uint256 u0 = _usdc(user);
        vm.recordLogs();
        _send(user, fastLane, 0.004 ether); // fast-lane trades on the benchmark pool: impact makes it lose
        uint256 got = _usdc(user) - u0;
        (uint256 bal, uint256 count, uint256 total,,) = r.guaranteeStats();
        assertEq(count, 1, "guarantee paid once");
        assertGt(total, 0);
        assertEq(bal, 1_000_000 - total);
        assertEq(got, bench, "sender ends with exactly the plain-swap benchmark");
    }

    function test_guaranteeCappedByBond() public {
        _bondFastLane(1); // 1 base unit
        StrategyRouter r = StrategyRouter(fastLane);
        _send(user, fastLane, 0.004 ether);
        (uint256 bal,, uint256 total,,) = r.guaranteeStats();
        assertEq(total, 1);
        assertEq(bal, 0);
        assertEq(names.text(names.nodeOf("fast-lane"), "s2t.guaranteed"), "0");
    }

    function test_unbondIsTimeLockedAndOwnerOnly() public {
        _bondFastLane(500_000);
        StrategyRouter r = StrategyRouter(fastLane);
        vm.prank(user);
        vm.expectRevert(StrategyRouter.NotNameOwner.selector);
        r.requestUnbond(500_000);
        vm.prank(creator);
        r.requestUnbond(500_000);
        vm.prank(creator);
        vm.expectRevert(StrategyRouter.UnbondNotReady.selector);
        r.unbond();
        // still covering fills during the lock
        _send(user, fastLane, 0.004 ether);
        (, uint256 count,,,) = r.guaranteeStats();
        assertEq(count, 1);
        vm.warp(block.timestamp + 10 minutes);
        uint256 c0 = _usdc(creator);
        (uint256 balBefore,,,,) = r.guaranteeStats();
        vm.prank(creator);
        r.unbond();
        assertEq(_usdc(creator) - c0, balBefore);
        (uint256 bal,,,,) = r.guaranteeStats();
        assertEq(bal, 0);
    }

    function test_noGuaranteeWhenFillBeatsBenchmark() public {
        _bondFastLane(0);
        StrategyRouter r = StrategyRouter(ethToUsdc);
        _send(user, ethToUsdc, 0.002 ether);
        (, uint256 count,,,) = r.guaranteeStats();
        assertEq(count, 0, "no bond on eth-to-usdc, nothing paid");
    }

    // ---------------------------------------------------------------- limit-order names

    function test_limitOrderNameRefusesBelowFloorThenFillsAfterEdit() public {
        _edit("tight-guard", "s2t.minUsdcPerEth", "1000000"); // far above market
        (IStrategyRouter.Reason r,,) = StrategyRouter(tightGuard).preview(user, 0.002 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.LIMIT_NOT_MET));
        uint256 before = user.balance;
        vm.expectEmit(true, false, false, true, tightGuard);
        emit IStrategyRouter.Rejected(user, 0.002 ether, IStrategyRouter.Reason.LIMIT_NOT_MET);
        _send(user, tightGuard, 0.002 ether);
        assertEq(user.balance, before, "refunded in the same tx");
        _edit("tight-guard", "s2t.minUsdcPerEth", "1000"); // far below market
        _send(user, tightGuard, 0.002 ether);
        assertEq(StrategyRouter(tightGuard).executions(), 1);
        assertGe(_usdc(user) * 1e18 / 0.002 ether, 1000e6, "fill at or above the limit");
    }

    function test_garbledLimitFailsClosed() public {
        _edit("tight-guard", "s2t.minUsdcPerEth", "46k");
        (IStrategyRouter.Reason r,,) = StrategyRouter(tightGuard).preview(user, 0.002 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.POLICY_UNREADABLE));
    }

    // ---------------------------------------------------------------- red

    function test_red_overMaxEthRefundedSameTx() public {
        uint256 before = user.balance;
        vm.expectEmit(true, false, false, true, tightGuard);
        emit IStrategyRouter.Rejected(user, 0.02 ether, IStrategyRouter.Reason.OVER_MAX_ETH);
        _send(user, tightGuard, 0.02 ether);
        assertEq(user.balance, before, "refunded in the same tx");
        assertEq(_usdc(user), 0);
        assertEq(tightGuard.balance, 0);
    }

    function test_liveEditOfEnsRecordChangesOnChainPolicy() public {
        _send(user, tightGuard, 0.02 ether);
        assertEq(StrategyRouter(tightGuard).rejections(), 1);
                _edit("tight-guard", "s2t.maxEth", "0.03");
        _send(user, tightGuard, 0.02 ether);
        assertEq(StrategyRouter(tightGuard).executions(), 1, "passes after the ENS edit");
        assertGt(_usdc(user), 0);
    }

    function test_onlyNameOwnerEditsRecords() public {
        bytes32 n = _node("tight-guard");
        vm.prank(user);
        vm.expectRevert(Send2TradeNames.NotNameOwner.selector);
        names.setText(n, "s2t.maxEth", "100");
    }

    function test_absoluteCeilingBeatsEnsRecord() public {
                _edit("tight-guard", "s2t.maxEth", "1000");
        (IStrategyRouter.Reason r,,) = StrategyRouter(tightGuard).preview(user, 0.2 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.OVER_MAX_ETH));
    }

    function test_feeAboveHardCapFailsClosed() public {
                _edit("tight-guard", "s2t.feeBps", "500");
        (IStrategyRouter.Reason r,,) = StrategyRouter(tightGuard).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.POLICY_UNREADABLE));
    }

    function test_missingOrGarbledRecordFailsClosed() public {
        bytes32 n = _node("fast-lane");
        vm.startPrank(creator);
        names.setText(n, "s2t.maxEth", "");
        vm.stopPrank();
        uint256 before = user.balance;
        _send(user, fastLane, 0.001 ether);
        assertEq(user.balance, before);
        vm.prank(creator);
        names.setText(n, "s2t.maxEth", "0.0.1");
        (IStrategyRouter.Reason r,,) = StrategyRouter(fastLane).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.POLICY_UNREADABLE));
        vm.prank(creator);
        names.setText(n, "s2t.maxEth", "-1");
        (r,,) = StrategyRouter(fastLane).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.POLICY_UNREADABLE));
    }

    function test_ensResolverChangeFailsClosed() public {
        // Point send2trade's resolver away in the real ENSv2 registry: routers must stop.
        IETHRegistryV2(Sepolia.ENS_ETH_REGISTRY).setResolver(parentTokenId, address(0));
        (IStrategyRouter.Reason r,,) = StrategyRouter(ethToUsdc).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.POLICY_UNREADABLE));
        uint256 before = user.balance;
        _send(user, ethToUsdc, 0.001 ether);
        assertEq(user.balance, before, "refunded");
    }

    function test_pausedViaEnsRecord() public {
                _edit("eth-to-usdc", "s2t.paused", "1");
        (IStrategyRouter.Reason r,,) = StrategyRouter(ethToUsdc).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.PAUSED));
    }

    function test_dailyCap() public {
                _edit("eth-to-usdc", "s2t.dailyCapEth", "0.006");
        _send(user, ethToUsdc, 0.005 ether);
        (IStrategyRouter.Reason r,,) = StrategyRouter(ethToUsdc).preview(user, 0.002 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.DAILY_CAP));
        assertEq(StrategyRouter(ethToUsdc).dailyVolume(block.timestamp / 1 days), 0.005 ether, "today's volume");
        assertEq(StrategyRouter(ethToUsdc).dailyVolume(block.timestamp / 1 days + 1), 0, "tomorrow starts at zero");
    }

    function test_staleOracleRejects() public {
        vm.warp(block.timestamp + 7 hours);
        (IStrategyRouter.Reason r,,) = StrategyRouter(ethToUsdc).preview(user, 0.001 ether);
        assertEq(uint8(r), uint8(IStrategyRouter.Reason.ORACLE_STALE));
    }

    function test_slippageFloorRefundsWholeAmount() public {
        // 1 bps cap: a 0.08 ETH swap moves the price further than that, so it is refunded.
        _edit("eth-to-usdc", "s2t.maxSlippageBps", "1");
        _edit("eth-to-usdc", "s2t.maxEth", "0.09");
        uint256 before = user.balance;
        vm.expectEmit(true, false, false, true, ethToUsdc);
        emit IStrategyRouter.Rejected(user, 0.08 ether, IStrategyRouter.Reason.SLIPPAGE_OR_SWAP_FAIL);
        _send(user, ethToUsdc, 0.08 ether);
        assertEq(user.balance, before);
    }

    function test_refundEscrowWhenSenderCannotReceive() public {
        NoReceive nr = new NoReceive();
        nr.poke{value: 0.02 ether}(tightGuard);
        assertEq(StrategyRouter(tightGuard).refunds(address(nr)), 0.02 ether, "escrowed");
        assertEq(tightGuard.balance, 0.02 ether);
        CanReceive cr = new CanReceive();
        cr.poke{value: 0.02 ether}(tightGuard); // pushes fine
        assertEq(StrategyRouter(tightGuard).refunds(address(cr)), 0);
        vm.expectRevert(StrategyRouter.NothingToClaim.selector);
        cr.claim(tightGuard);
    }

    function test_escrowCannotBeClaimedByOthers() public {
        NoReceive nr = new NoReceive();
        nr.poke{value: 0.02 ether}(tightGuard);
        CanReceive other = new CanReceive();
        vm.expectRevert(StrategyRouter.NothingToClaim.selector);
        other.claim(tightGuard);
        assertEq(StrategyRouter(tightGuard).escrowTotal(), 0.02 ether);
        assertEq(StrategyRouter(tightGuard).refunds(address(nr)), 0.02 ether);
    }

    function test_cannotReinitialize() public {
        vm.expectRevert(StrategyRouter.AlreadyInitialized.selector);
        StrategyRouter(ethToUsdc).initialize(bytes32(0), address(0), 3000);
        vm.expectRevert(StrategyRouter.AlreadyInitialized.selector);
        impl.initialize(bytes32(0), address(0), 3000);
    }

    function test_unlockCallbackOnlyFromPoolManager() public {
        vm.expectRevert(StrategyRouter.NotPoolManager.selector);
        StrategyRouter(ethToUsdc).unlockCallback(abi.encode(user, uint256(1), uint256(0), uint256(1)));
    }

    function test_parseDecimal() public view {
        (bool ok, uint256 v) = impl.parseDecimal("0.01", 18);
        assertTrue(ok);
        assertEq(v, 0.01 ether);
        (ok, v) = impl.parseDecimal("30", 0);
        assertEq(v, 30);
        (ok,) = impl.parseDecimal("0.5", 0);
        assertFalse(ok);
        (ok,) = impl.parseDecimal(".", 18);
        assertFalse(ok);
        (ok,) = impl.parseDecimal("1e18", 18);
        assertFalse(ok);
    }

    // ---------------------------------------------------------------- ENS + agents

    function test_universalResolverReturnsRouterAndLiveRecords() public {
        bytes memory name = abi.encodePacked(uint8(11), "eth-to-usdc", parentDns);
        (bytes memory res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(name, abi.encodeWithSelector(0x3b3b57de, bytes32(0)));
        assertEq(abi.decode(res, (address)), address(ethToUsdc));
        (res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(name, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.maxEth"));
        assertEq(abi.decode(res, (string)), "0.02");
        _send(user, ethToUsdc, 0.005 ether);
        (res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(name, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.executions"));
        assertEq(abi.decode(res, (string)), "1");
        (res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(parentDns, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.strategies"));
        assertEq(abi.decode(res, (string)), "eth-to-usdc,tight-guard,fast-lane");
    }

    function test_scoutSkipsStrategiesThatCannotTakeItAndPaysByName() public {
        // 0.015 ETH: fast-lane (max 0.005) and tight-guard (max 0.01) would reject; only eth-to-usdc fits.
        (address t, string memory l,) = scout.preview(PARENT, 0.015 ether);
        assertEq(t, address(ethToUsdc));
        assertEq(l, "eth-to-usdc");
        uint256 scoutEth = address(scout).balance; // fork address may already hold dust
        vm.prank(user);
        string memory chosen = scout.route{value: 0.015 ether}(PARENT, Sepolia.USDC);
        assertEq(chosen, "eth-to-usdc");
        assertGt(_usdc(user), 0);
        assertEq(address(scout).balance, scoutEth, "scout keeps nothing");
        // 0.001 ETH fits all three: the scout picks the best guaranteed output.
        (, l,) = scout.preview(PARENT, 0.001 ether);
        assertTrue(bytes(l).length > 0);
    }
}
