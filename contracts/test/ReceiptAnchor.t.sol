// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";

contract ReceiptAnchorTest is Test {
    ReceiptAnchor internal anchor;
    address internal owner = makeAddr("ownerSafe");
    address internal job = makeAddr("anchorJob");
    uint64 internal lastHour;

    event Anchored(uint64 indexed hourIndex, bytes32 indexed root, address indexed by, uint256 timestamp);
    event AnchorerUpdated(address indexed previous, address indexed current);

    function setUp() public {
        vm.warp(1_766_160_000 + 1234); // mid-hour
        anchor = new ReceiptAnchor(owner, job);
        lastHour = uint64(block.timestamp / 3600) - 1;
    }

    function test_constructor() public {
        assertEq(anchor.owner(), owner);
        assertEq(anchor.anchorer(), job);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new ReceiptAnchor(address(0), job);
        ReceiptAnchor ownerOnly = new ReceiptAnchor(owner, address(0));
        assertEq(ownerOnly.anchorer(), address(0));
    }

    function test_anchor_writesOnce() public {
        bytes32 root = keccak256("root-1");
        vm.expectEmit(true, true, true, true, address(anchor));
        emit Anchored(lastHour, root, job, block.timestamp);
        vm.prank(job);
        anchor.anchor(lastHour, root);
        assertEq(anchor.rootOf(lastHour), root);
        assertEq(anchor.anchoredAt(lastHour), block.timestamp);

        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.AlreadyAnchored.selector, lastHour, root));
        anchor.anchor(lastHour, keccak256("root-2"));
        vm.prank(owner); // not even the owner can overwrite
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.AlreadyAnchored.selector, lastHour, root));
        anchor.anchor(lastHour, root);
        assertEq(anchor.rootOf(lastHour), root);
    }

    function test_anchor_ownerCanWrite() public {
        vm.prank(owner);
        anchor.anchor(lastHour - 5, keccak256("r"));
        assertEq(anchor.rootOf(lastHour - 5), keccak256("r"));
    }

    function test_anchor_onlyClosedHours() public {
        uint64 current = lastHour + 1;
        vm.startPrank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.HourNotOver.selector, current));
        anchor.anchor(current, keccak256("r"));
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.HourNotOver.selector, current + 100));
        anchor.anchor(current + 100, keccak256("r"));
        vm.stopPrank();
        // once the hour ends it can be written
        vm.warp((uint256(current) + 1) * 3600);
        vm.prank(job);
        anchor.anchor(current, keccak256("r"));
    }

    function test_anchor_rejectsZeroRoot() public {
        vm.prank(job);
        vm.expectRevert(ReceiptAnchor.ZeroRoot.selector);
        anchor.anchor(lastHour, bytes32(0));
    }

    function test_anchor_onlyOwnerOrAnchorer() public {
        address eve = makeAddr("eve");
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, eve));
        anchor.anchor(lastHour, keccak256("r"));
    }

    function test_setAnchorer() public {
        address next = makeAddr("nextJob");
        vm.expectEmit(true, true, false, false, address(anchor));
        emit AnchorerUpdated(job, next);
        vm.prank(owner);
        anchor.setAnchorer(next);
        assertEq(anchor.anchorer(), next);
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, job));
        anchor.anchor(lastHour, keccak256("r"));

        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, job));
        anchor.setAnchorer(job);

        // clearing it leaves the owner as the only writer; zero is never treated as an anchorer
        vm.prank(owner);
        anchor.setAnchorer(address(0));
        vm.prank(address(0));
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, address(0)));
        anchor.anchor(lastHour, keccak256("r"));
    }

    function test_twoStepOwnership() public {
        address eve = makeAddr("eve");
        vm.prank(owner);
        anchor.transferOwnership(eve);
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, eve));
        anchor.anchor(lastHour, keccak256("r"));
        vm.prank(eve);
        anchor.acceptOwnership();
        vm.prank(eve);
        anchor.anchor(lastHour, keccak256("r"));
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

    function testFuzz_anchor_hoursAreIndependent(uint64 h1, uint64 h2, bytes32 r1, bytes32 r2) public {
        h1 = uint64(bound(h1, 0, lastHour));
        h2 = uint64(bound(h2, 0, lastHour));
        vm.assume(h1 != h2 && r1 != 0 && r2 != 0);
        vm.startPrank(job);
        anchor.anchor(h1, r1);
        anchor.anchor(h2, r2);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.AlreadyAnchored.selector, h1, r1));
        anchor.anchor(h1, r2);
        vm.stopPrank();
        assertEq(anchor.rootOf(h1), r1);
        assertEq(anchor.rootOf(h2), r2);
    }

    function testFuzz_anchor_futureAlwaysRefused(uint64 h, uint256 nowTs) public {
        nowTs = bound(nowTs, 0, uint256(type(uint64).max));
        vm.warp(nowTs);
        h = uint64(bound(h, nowTs / 3600, type(uint64).max));
        vm.prank(job);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.HourNotOver.selector, h));
        anchor.anchor(h, keccak256("r"));
    }

    function testFuzz_anchor_strangerAlwaysFails(address caller, uint64 h, bytes32 r) public {
        vm.assume(caller != owner && caller != job);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(ReceiptAnchor.NotAnchorer.selector, caller));
        anchor.anchor(h, r);
    }
}
