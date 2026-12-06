// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolKey, IPoolManager, IStateView, IERC20Min} from "../src/V4.sol";
import {StrategyAgent} from "../src/StrategyAgent.sol";
import {Send2TradeMarket} from "../src/Send2TradeMarket.sol";
import {ScoutAgent, IENSv2Registry} from "../src/ScoutAgent.sol";
import {Sepolia} from "../src/Sepolia.sol";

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

contract Rejector {
    // A contract that cannot receive ETH back: a refund to it must revert the whole tx.
    function poke(address payable s) external payable {
        (bool ok,) = s.call{value: msg.value}("");
        require(ok, "send failed");
    }
}

/// Every test runs against real Sepolia state: the live Uniswap v4 PoolManager and pools,
/// Circle's test USDC, and the live ENSv2 registrar, registry and Universal Resolver.
/// No mocks. Run: forge test --fork-url $SEPOLIA_RPC_URL
contract Send2TradeForkTest is Test {
    Send2TradeMarket market;
    StrategyAgent swap; // 0.30% pool, fee 30 bps
    StrategyAgent strict; // tiny size band
    ScoutAgent scout;
    address user = makeAddr("user");
    address feeTo = makeAddr("feeTo");
    string constant LABEL = "s2t-fork-test-x7";
    bytes parentDns;

    function setUp() public {
        vm.createSelectFork(vm.envString("SEPOLIA_RPC_URL"));
        parentDns = abi.encodePacked(uint8(bytes(LABEL).length), LABEL, uint8(3), "eth", uint8(0));
        market = new Send2TradeMarket(
            IPoolManager(Sepolia.POOL_MANAGER), IStateView(Sepolia.STATE_VIEW), parentDns, "Send2Trade test market"
        );
        swap = market.createStrategy("swap-usdc", _cfg(3000, 60, 0.0001 ether, 0.01 ether, 100, 30));
        strict = market.createStrategy("strict-usdc", _cfg(500, 10, 0.0001 ether, 0.0002 ether, 10, 5));
        scout = new ScoutAgent(IENSv2Registry(Sepolia.ENS_ETH_REGISTRY));
        vm.deal(user, 1 ether);
    }

    function _cfg(uint24 fee, int24 ts, uint256 minIn, uint256 maxIn, uint16 slip, uint16 feeBps)
        internal
        view
        returns (StrategyAgent.Config memory c)
    {
        c.key = PoolKey(address(0), Sepolia.USDC, fee, ts, address(0));
        c.minIn = minIn;
        c.maxIn = maxIn;
        c.slippageBps = slip;
        c.feeBps = feeBps;
        c.feeRecipient = feeTo;
        c.symbolOut = "USDC";
        c.description = "test";
    }

    function _usdc(address a) internal view returns (uint256) {
        return IERC20Min(Sepolia.USDC).balanceOf(a);
    }

    function _registerParent() internal {
        IETHRegistrar reg = IETHRegistrar(Sepolia.ENS_ETH_REGISTRAR);
        uint64 dur = 365 days;
        bytes32 secret = keccak256("s2t");
        bytes32 c = reg.makeCommitment(LABEL, address(this), secret, address(0), address(market), dur, bytes32(0));
        reg.commit(c);
        vm.warp(block.timestamp + 61);
        (uint256 base, uint256 prem) = reg.getRegisterPrice(LABEL, dur, Sepolia.ENS_MOCK_USDC);
        IMintable(Sepolia.ENS_MOCK_USDC).mint(address(this), base + prem);
        IMintable(Sepolia.ENS_MOCK_USDC).approve(address(reg), base + prem);
        reg.register(LABEL, address(this), secret, address(0), address(market), dur, Sepolia.ENS_MOCK_USDC, bytes32(0));
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    // ---------------------------------------------------------------- fills

    function test_plainTransferSwapsOnUniswapV4AndPaysSender() public {
        uint256 feeBefore = feeTo.balance;
        vm.prank(user);
        (bool ok,) = address(swap).call{value: 0.001 ether}("");
        assertTrue(ok);
        assertGt(_usdc(user), 0, "sender got USDC");
        assertEq(feeTo.balance - feeBefore, 0.001 ether * 30 / 10_000, "fee paid");
        assertEq(swap.fills(), 1);
        assertEq(swap.volumeIn(), 0.001 ether);
        assertEq(swap.volumeOut(), _usdc(user));
        assertEq(address(swap).balance, 0, "non-custodial: holds no ETH");
        assertEq(_usdc(address(swap)), 0, "non-custodial: holds no USDC");
    }

    function test_trackRecordAccumulates() public {
        for (uint256 i; i < 3; i++) {
            vm.prank(user);
            (bool ok,) = address(swap).call{value: 0.0005 ether}("");
            assertTrue(ok);
        }
        assertEq(swap.fills(), 3);
        assertEq(swap.text("s2t.fills"), "3");
        assertEq(swap.text("s2t.volumeIn"), "1500000000000000");
    }

    // ---------------------------------------------------------------- refusals

    function test_oversizedIsRefundedAtomically() public {
        uint256 before = user.balance;
        vm.prank(user);
        (bool ok,) = address(strict).call{value: 0.001 ether}("");
        assertTrue(ok);
        assertEq(user.balance, before, "full refund");
        assertEq(_usdc(user), 0);
        assertEq(strict.refusals(), 1);
        assertEq(strict.fills(), 0);
        assertEq(address(strict).balance, 0);
    }

    function test_belowMinIsRefunded() public {
        uint256 before = user.balance;
        vm.prank(user);
        (bool ok,) = address(swap).call{value: 0.00001 ether}("");
        assertTrue(ok);
        assertEq(user.balance, before);
        assertEq(swap.refusals(), 1);
    }

    function test_pausedIsRefunded() public {
        swap.setPaused(true);
        uint256 before = user.balance;
        vm.prank(user);
        (bool ok,) = address(swap).call{value: 0.001 ether}("");
        assertTrue(ok);
        assertEq(user.balance, before);
    }

    function test_slippageCapRefundsWholeAmount() public {
        // 1 bps cap on a 0.30% pool: a 0.01 ETH swap moves the price further, so the swap
        // partially fills, the callback reverts, and the strategy refunds everything.
        StrategyAgent tight = market.createStrategy("tight", _cfg(3000, 60, 0.0001 ether, 1 ether, 1, 0));
        uint256 before = user.balance;
        vm.prank(user);
        (bool ok,) = address(tight).call{value: 0.5 ether}("");
        assertTrue(ok);
        assertEq(user.balance, before, "full refund on slippage");
        assertEq(tight.refusals(), 1);
        assertEq(tight.text("s2t.lastReceipt"), string.concat("refused:slippage;block=", vm.toString(block.number), ";from=", vm.toLowercase(vm.toString(user)), ";in=500000000000000000;out=0;fee=0"));
    }

    function test_refundToContractThatRejectsRevertsWholeTx() public {
        Rejector r = new Rejector();
        vm.deal(address(r), 0);
        vm.expectRevert(bytes("send failed"));
        r.poke{value: 0.001 ether}(payable(address(strict)));
    }

    function test_onlyOwnerSetsPolicy_feeCapped() public {
        vm.prank(user);
        vm.expectRevert(StrategyAgent.NotOwner.selector);
        swap.setPolicy(1, 2, 10, 10, feeTo);
        vm.expectRevert(abi.encodeWithSelector(StrategyAgent.BadConfig.selector, "fee"));
        swap.setPolicy(1, 2, 10, 101, feeTo);
    }

    function test_unlockCallbackOnlyFromPoolManager() public {
        vm.expectRevert(StrategyAgent.NotPoolManager.selector);
        swap.unlockCallback(abi.encode(user, uint256(1)));
    }

    // ---------------------------------------------------------------- ENS

    function test_ensv2_resolvesStrategyAddressAndLiveTextThroughUniversalResolver() public {
        _registerParent();
        bytes memory name = abi.encodePacked(uint8(9), "swap-usdc", parentDns);
        (bytes memory res,) =
            IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(name, abi.encodeWithSelector(0x3b3b57de, bytes32(0)));
        assertEq(abi.decode(res, (address)), address(swap), "ENS name -> strategy contract");

        vm.prank(user);
        (bool ok,) = address(swap).call{value: 0.001 ether}("");
        assertTrue(ok);
        (res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(
            name, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.fills")
        );
        assertEq(abi.decode(res, (string)), "1", "fill shows up in the ENS text record in the same tx");
        (res,) = IUR(Sepolia.ENS_UNIVERSAL_RESOLVER).resolve(
            parentDns, abi.encodeWithSelector(0x59d1d43c, bytes32(0), "s2t.strategies")
        );
        assertEq(abi.decode(res, (string)), "swap-usdc,strict-usdc");
    }

    function test_scoutAgentDiscoversViaEnsAndCallsWithPlainTransfer() public {
        _registerParent();
        // 0.00015 ETH fits both bands; strict-usdc has the lower fee (5 bps) so the scout picks it.
        (address t, string memory l) = scout.preview(LABEL, 0.00015 ether);
        assertEq(t, address(strict));
        assertEq(l, "strict-usdc");
        // 0.001 ETH only fits swap-usdc.
        vm.prank(user);
        string memory chosen = scout.route{value: 0.001 ether}(LABEL);
        assertEq(chosen, "swap-usdc");
        assertGt(_usdc(user), 0, "output forwarded to the caller");
        assertEq(swap.fills(), 1);
        assertEq(address(scout).balance, 0);
    }

    function test_marketRejectsDuplicateAndBadLabels() public {
        vm.expectRevert(abi.encodeWithSelector(Send2TradeMarket.LabelTaken.selector, "swap-usdc"));
        market.createStrategy("swap-usdc", _cfg(3000, 60, 1, 2, 10, 0));
        vm.expectRevert(Send2TradeMarket.BadLabel.selector);
        market.createStrategy("Bad.Label", _cfg(3000, 60, 1, 2, 10, 0));
    }

    function test_unsolicitedEthToScoutReverts() public {
        vm.prank(user);
        (bool ok,) = address(scout).call{value: 1}("");
        assertFalse(ok);
    }
}
