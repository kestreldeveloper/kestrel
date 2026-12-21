// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChainBlock, IArbSys} from "../script/ChainBlock.sol";
import {ArbSysStub} from "./poc/F1L2BlockRegression.t.sol";

contract ChainBlockHarness {
    function current() external view returns (uint256) {
        return ChainBlock.current();
    }
}

/// @dev ChainBlock.current(): the chain's own block number. ArbSys on 4663 and 46630 (fail closed on a bad answer),
/// `block.number` everywhere else. Forge serves its own ArbSys on 4663 and 46630, so the answer is set with mocks.
contract ChainBlockTest is Test {
    ChainBlockHarness internal h;
    bytes internal call = abi.encodeCall(IArbSys.arbBlockNumber, ());

    function setUp() public {
        h = new ChainBlockHarness();
        vm.roll(26_678_542);
    }

    /// @dev The chain's own number runs 116,620,927 ahead of `block.number` (the fork run's numbers).
    function _ownAhead() internal {
        vm.mockFunction(address(100), address(new ArbSysStub(116_620_927)), call);
    }

    function test_local_usesBlockNumber_evenWithAnArbSysAnswer() public {
        _ownAhead();
        assertEq(block.chainid, 31337);
        assertEq(h.current(), block.number);
    }

    function test_robinhoodChains_useArbSys() public {
        _ownAhead();
        uint256[2] memory ids = [uint256(4663), 46630];
        for (uint256 i; i < ids.length; ++i) {
            vm.chainId(ids[i]);
            assertEq(h.current(), 143_299_469);
        }
        vm.roll(block.number + 2);
        assertEq(h.current(), 143_299_471);
    }

    function test_robinhoodChains_failClosedOnABadAnswer() public {
        vm.chainId(4663);
        vm.mockCallRevert(address(100), call, "");
        vm.expectRevert(abi.encodeWithSelector(ChainBlock.NoArbSys.selector, 4663));
        h.current();
        vm.clearMockedCalls();
        vm.chainId(46630);
        vm.mockCall(address(100), call, hex"");
        vm.expectRevert(abi.encodeWithSelector(ChainBlock.NoArbSys.selector, 46630));
        h.current();
        vm.mockCall(address(100), call, abi.encode(uint256(1), uint256(2)));
        vm.expectRevert(abi.encodeWithSelector(ChainBlock.NoArbSys.selector, 46630));
        h.current();
    }
}
