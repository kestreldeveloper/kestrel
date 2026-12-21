// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";

contract ReceiptAnchorTest is Test {
    ReceiptAnchor internal anchor;
    address internal owner = makeAddr("ownerSafe");
    address internal job = makeAddr("anchorJob");
    uint64 internal first;

    event Anchored(uint64 indexed hourIndex, bytes32 indexed root, address indexed by, uint256 timestamp);
    event Superseded(uint64 indexed hourIndex, bytes32 oldRoot, bytes32 newRoot, string reason);
    event AnchorerUpdated(address indexed previous, address indexed current);

    function setUp() public {
        vm.warp(1_766_160_000 + 1234); // mid-hour
        anchor = new ReceiptAnchor(owner, job);
        first = uint64(block.timestamp / 3600);
    }

    /// @dev Moves time to just after `h` ended.
    function _after(uint64 h) internal {
        vm.warp((uint256(h) + 1) * 3600 + 1);
    }

    /// @dev Anchors FIRST_HOUR .. FIRST_HOUR + n - 1 as the job.
    function _fill(uint256 n) internal {
        _after(first + uint64(n) - 1);
        vm.startPrank(job);
        for (uint256 i; i < n; ++i) {
            anchor.anchor(first + uint64(i), keccak256(abi.encode("root", i)));
        }
        vm.stopPrank();
    }

    function test_constructor() public {
        assertEq(anchor.owner(), owner);
        assertEq(anchor.anchorer(), job);
        assertEq(anchor.FIRST_HOUR(), first);
        assertEq(anchor.nextHour(), first);
        assertFalse(anchor.isAnchored(first));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new ReceiptAnchor(address(0), job);
        ReceiptAnchor ownerOnly = new ReceiptAnchor(owner, address(0));
        assertEq(ownerOnly.anchorer(), address(0));
    }

    function test_anchor_firstHourAfterItEnds() public {
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.HourNotOver.selector, first));
        anchor.anchor(first, keccak256("r"));
        _after(first);
        bytes32 root = keccak256("root-1");
        vm.expectEmit(true, true, true, true, address(anchor));
        emit Anchored(first, root, job, block.timestamp);
        vm.prank(job);
        anchor.anchor(first, root);
        assertEq(anchor.rootOf(first), root);
        assertEq(anchor.anchoredAt(first), block.timestamp);
        assertEq(anchor.nextHour(), first + 1);
        assertTrue(anchor.isAnchored(first));
    }

    function test_anchor_contiguousOnly() public {
        _after(first + 5);
        vm.startPrank(job);
        // skipping ahead is refused
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first, first + 1));
        anchor.anchor(first + 1, keccak256("r"));
        anchor.anchor(first, keccak256("r0"));
        // rewriting the same hour is refused
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first + 1, first));
        anchor.anchor(first, keccak256("r0b"));
        anchor.anchor(first + 1, keccak256("r1"));
        vm.stopPrank();
        // not even the owner can rewrite through anchor()
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first + 2, first + 1));
        anchor.anchor(first + 1, keccak256("other"));
        assertEq(anchor.rootOf(first + 1), keccak256("r1"));
    }

    function test_anchor_nothingBeforeDeploy() public {
        _after(first);
        vm.startPrank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first, uint64(0)));
        anchor.anchor(0, keccak256("forged-1970"));
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first, first - 1));
        anchor.anchor(first - 1, keccak256("before-deploy"));
        vm.stopPrank();
        assertFalse(anchor.isAnchored(first - 1));
        assertFalse(anchor.isAnchored(0));
    }

    function test_anchor_emptyHourZeroRoot() public {
        _after(first);
        vm.prank(job);
        anchor.anchor(first, bytes32(0));
        assertTrue(anchor.isAnchored(first));
        assertEq(anchor.rootOf(first), bytes32(0));
        assertEq(anchor.nextHour(), first + 1);
    }

    function test_anchor_ownerCanWrite() public {
        _after(first);
        vm.prank(owner);
        anchor.anchor(first, keccak256("r"));
        assertEq(anchor.rootOf(first), keccak256("r"));
    }

    function test_anchor_onlyOwnerOrAnchorer() public {
        _after(first);
        address eve = makeAddr("eve");
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, eve));
        anchor.anchor(first, keccak256("r"));
    }

    function test_supersede_ownerOnly_keepsHistory() public {
        _fill(3);
        bytes32 wrong = anchor.rootOf(first + 1);
        bytes32 fixed1 = keccak256("fixed-1");
        bytes32 fixed2 = keccak256("fixed-2");

        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, job));
        anchor.supersede(first + 1, fixed1, "late receipt");
        address eve = makeAddr("eve");
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, eve));
        anchor.supersede(first + 1, fixed1, "late receipt");

        uint256 at = anchor.anchoredAt(first + 1);
        vm.expectEmit(true, false, false, true, address(anchor));
        emit Superseded(first + 1, wrong, fixed1, "late receipt");
        vm.prank(owner);
        anchor.supersede(first + 1, fixed1, "late receipt");
        vm.prank(owner);
        anchor.supersede(first + 1, fixed2, "second correction");

        assertEq(anchor.rootOf(first + 1), fixed2);
        bytes32[] memory h = anchor.history(first + 1);
        assertEq(h.length, 2);
        assertEq(h[0], wrong);
        assertEq(h[1], fixed1);
        assertEq(anchor.anchoredAt(first + 1), at);
        assertEq(anchor.nextHour(), first + 3); // supersede never moves the sequence
        assertEq(anchor.history(first).length, 0);
    }

    function test_supersede_guards() public {
        _fill(1);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchored.selector, first + 1));
        anchor.supersede(first + 1, keccak256("x"), "not yet");
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchored.selector, first - 1));
        anchor.supersede(first - 1, keccak256("x"), "before deploy");
        vm.expectRevert(ReceiptAnchor.NoReason.selector);
        anchor.supersede(first, keccak256("x"), "");
        bytes32 cur = anchor.rootOf(first);
        vm.expectRevert(ReceiptAnchor.SameRoot.selector);
        anchor.supersede(first, cur, "same");
        // an empty hour can be corrected to a real root and back
        anchor.supersede(first, bytes32(0), "was empty");
        anchor.supersede(first, cur, "restore");
        vm.stopPrank();
        assertEq(anchor.history(first).length, 2);
    }

    function test_setAnchorer() public {
        _after(first);
        address next = makeAddr("nextJob");
        vm.expectEmit(true, true, false, false, address(anchor));
        emit AnchorerUpdated(job, next);
        vm.prank(owner);
        anchor.setAnchorer(next);
        assertEq(anchor.anchorer(), next);
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, job));
        anchor.anchor(first, keccak256("r"));

        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, job));
        anchor.setAnchorer(job);

        // clearing it leaves the owner as the only writer; zero is never treated as an anchorer
        vm.prank(owner);
        anchor.setAnchorer(address(0));
        vm.prank(address(0));
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, address(0)));
        anchor.anchor(first, keccak256("r"));
    }

    function test_twoStepOwnership() public {
        _fill(1);
        address eve = makeAddr("eve");
        vm.prank(owner);
        anchor.transferOwnership(eve);
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, eve));
        anchor.supersede(first, keccak256("r"), "x");
        vm.prank(eve);
        anchor.acceptOwnership();
        vm.prank(eve);
        anchor.supersede(first, keccak256("r"), "x");
        vm.prank(owner); // the old owner lost the right
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        anchor.supersede(first, keccak256("r2"), "x");
    }

    function test_renounceDisabled() public {
        vm.prank(owner);
        vm.expectRevert(ReceiptAnchor.RenounceDisabled.selector);
        anchor.renounceOwnership();
        address eve = makeAddr("eve");
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, eve));
        anchor.renounceOwnership();
    }

    function testFuzz_anchor_onlyNextHour(uint64 h, bytes32 r) public {
        _fill(2);
        vm.assume(h != first + 2);
        vm.warp(type(uint64).max); // every hour has ended
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.OutOfOrder.selector, first + 2, h));
        anchor.anchor(h, r);
    }

    function testFuzz_anchor_futureAlwaysRefused(uint256 nowTs) public {
        // the next hour can only be anchored once it has ended
        nowTs = bound(nowTs, block.timestamp, (uint256(first) + 1) * 3600 - 1);
        vm.warp(nowTs);
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.HourNotOver.selector, first));
        anchor.anchor(first, keccak256("r"));
    }

    function testFuzz_anchor_strangerAlwaysFails(address caller, uint64 h, bytes32 r) public {
        vm.assume(caller != owner && caller != job);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, caller));
        anchor.anchor(h, r);
    }

    function testFuzz_supersede_strangerAlwaysFails(address caller, uint64 h, bytes32 r) public {
        vm.assume(caller != owner);
        _fill(1);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        anchor.supersede(h, r, "x");
    }
}
