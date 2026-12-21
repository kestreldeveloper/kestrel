// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Deploy} from "../script/Deploy.s.sol";
import {VerifyDeploy} from "../script/VerifyDeploy.s.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {MockUSDG, MockDepository} from "./utils/Mocks.sol";

/// @dev VerifyDeploy against a local deployment (chain 31337). Nothing is broadcast.
contract VerifyDeployTest is Permit2Signer {
    Deploy internal script;
    VerifyDeploy internal verifier;
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal ownerSafe;
    address internal feeSafe;
    address internal job = makeAddr("anchorJob");
    KestrelCheckout internal k;
    ReceiptAnchor internal a;

    function setUp() public {
        vm.warp(1_766_160_000);
        vm.roll(100);
        _etchPermit2();
        script = new Deploy();
        verifier = new VerifyDeploy();
        usdg = new MockUSDG();
        depo = new MockDepository();
        ownerSafe = address(new MockDepository());
        feeSafe = address(new MockDepository());
        (k, a) = script.deploy(
            Deploy.Config({
                ownerSafe: ownerSafe,
                feeSafe: feeSafe,
                usdg: address(usdg),
                depository: address(depo),
                permit2: PERMIT2_ADDR,
                anchorer: job
            })
        );
    }

    function _d() internal view returns (VerifyDeploy.Deployment memory) {
        return VerifyDeploy.Deployment({
            chainId: block.chainid,
            checkout: address(k),
            anchor: address(a),
            owner: ownerSafe,
            feeSafe: feeSafe,
            usdg: address(usdg),
            permit2: PERMIT2_ADDR,
            depository: address(depo),
            anchorer: job,
            firstHour: a.FIRST_HOUR(),
            deployBlock: block.number
        });
    }

    function _expectFail(VerifyDeploy.Deployment memory d, string memory what) internal {
        vm.expectRevert(abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, what));
        verifier.check(d);
    }

    function test_check_passes() public {
        assertFalse(verifier.check(_d()));
    }

    function test_read_parsesDeploymentFile() public view {
        VerifyDeploy.Deployment memory d = verifier.read("test/fixtures/deployment.example.json");
        assertEq(d.chainId, 4663);
        assertEq(d.checkout, 0x1000000000000000000000000000000000000001);
        assertEq(d.anchor, 0x1000000000000000000000000000000000000002);
        assertEq(d.owner, 0x1000000000000000000000000000000000000003);
        assertEq(d.feeSafe, 0x1000000000000000000000000000000000000004);
        assertEq(d.usdg, 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168);
        assertEq(d.permit2, PERMIT2_ADDR);
        assertEq(d.depository, 0x4cD00E387622C35bDDB9b4c962C136462338BC31);
        assertEq(d.anchorer, address(0));
        assertEq(d.firstHour, 490600);
        assertEq(d.deployBlock, 143070391);
    }

    function test_check_fieldMismatches() public {
        VerifyDeploy.Deployment memory d = _d();
        d.chainId = 4663;
        _expectFail(d, "chain id");
        d = _d();
        d.deployBlock = block.number + 1;
        _expectFail(d, "deploy block in the future");
        d = _d();
        d.checkout = makeAddr("nothing");
        _expectFail(d, "checkout has no code");
        d = _d();
        d.anchor = makeAddr("nothing");
        _expectFail(d, "anchor has no code");
        d = _d();
        d.permit2 = address(0x1234);
        _expectFail(d, "permit2");
        d = _d();
        d.usdg = address(0x1234);
        _expectFail(d, "usdg");
        d = _d();
        d.feeSafe = address(0x1234);
        _expectFail(d, "fee safe");
        d = _d();
        d.depository = address(new MockDepository());
        _expectFail(d, "depository not allowlisted");
        d = _d();
        d.anchorer = address(0x1234);
        _expectFail(d, "anchorer");
        d = _d();
        d.firstHour += 1;
        _expectFail(d, "first hour");
        d = _d();
        d.owner = makeAddr("someoneElse");
        _expectFail(d, "checkout owner");
    }

    function test_check_paused() public {
        vm.prank(ownerSafe);
        k.pause();
        VerifyDeploy.Deployment memory d = _d();
        _expectFail(d, "paused");
    }

    function test_check_codehash() public {
        // Different immutables, same code: the masked codehash still matches (only the immutable checks fail).
        KestrelCheckout other = new KestrelCheckout(ownerSafe, k.PERMIT2(), k.USDG(), makeAddr("fee2"), address(depo));
        VerifyDeploy.Deployment memory d = _d();
        d.checkout = address(other);
        _expectFail(d, "fee safe");

        // Any other runtime is refused.
        d = _d();
        d.checkout = address(depo);
        _expectFail(d, "checkout codehash");
        d = _d();
        d.anchor = address(k);
        _expectFail(d, "anchor codehash");
        // One flipped byte outside the immutables is refused.
        bytes memory code = address(a).code;
        code[code.length - 1] = code[code.length - 1] ^ 0x01;
        d = _d();
        vm.etch(address(a), code);
        _expectFail(d, "anchor codehash");
    }

    function test_check_ownership() public {
        // Ownership offered to another account: neither "owner" nor "pending == expected".
        vm.prank(ownerSafe);
        k.transferOwnership(makeAddr("other"));
        VerifyDeploy.Deployment memory d0 = _d();
        _expectFail(d0, "checkout pending owner");

        // Deployed to an interim owner, Safe not accepted yet: passes as PENDING.
        address interim = makeAddr("interim");
        ReceiptAnchor a2 = new ReceiptAnchor(interim, job);
        vm.prank(interim);
        a2.transferOwnership(ownerSafe);
        KestrelCheckout k2 = new KestrelCheckout(interim, k.PERMIT2(), k.USDG(), feeSafe, address(depo));
        vm.prank(interim);
        k2.transferOwnership(ownerSafe);
        VerifyDeploy.Deployment memory d = _d();
        d.checkout = address(k2);
        d.anchor = address(a2);
        assertTrue(verifier.check(d));
        vm.prank(ownerSafe);
        k2.acceptOwnership();
        vm.prank(ownerSafe);
        a2.acceptOwnership();
        assertFalse(verifier.check(d));
    }

    function test_check_rerunsDeployRules() public {
        // The deploy rules are rechecked on live state: a fee Safe that later became a 7702 EOA is refused.
        VerifyDeploy.Deployment memory d = _d();
        vm.etch(feeSafe, abi.encodePacked(hex"ef0100", address(0xdead)));
        vm.expectRevert(abi.encodeWithSelector(Deploy.Delegated7702.selector, "feeSafe", feeSafe));
        verifier.check(d);
    }
}
