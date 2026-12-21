// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {VerifyDeploy} from "../../script/VerifyDeploy.s.sol";
import {KestrelCheckout} from "../../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../../src/ReceiptAnchor.sol";
import {Permit2Signer} from "../utils/CheckoutBase.sol";
import {MockUSDG, MockDepository} from "../utils/Mocks.sol";
import {LogFedVerifyDeploy} from "../utils/LogFedVerifyDeploy.sol";

/// L-7 regression (repo audit of 9cc5830, EvmLanePoC.t.sol turned around): a deployment made outside Deploy.s.sol
/// whose interim owner (the deployer EOA) allowlisted a hidden depository and then only OFFERED ownership to the Safe.
/// Each test FAILS while the gap is present and PASSES once VerifyDeploy is fixed. The PENDING test uses only the
/// public check(Deployment) and matches the error by string, so it also compiles against the pre-fix VerifyDeploy to
/// show the failing run; the hidden-depository test needs the log-fed verifier (local tests have no RPC).
contract L7VerifyDeployRegressionTest is Permit2Signer {
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal ownerSafe;
    address internal feeSafe;
    address internal job = makeAddr("anchorJob");
    address internal deployer = makeAddr("deployerEOA");

    function setUp() public {
        vm.warp(1_766_160_000);
        vm.roll(100);
        _etchPermit2();
        usdg = new MockUSDG();
        depo = new MockDepository();
        ownerSafe = address(new MockDepository()); // any code (31337 skips the Safe checks)
        feeSafe = address(new MockDepository());
    }

    function _interimDeploy(address evilDepo) internal returns (KestrelCheckout k, ReceiptAnchor a) {
        vm.startPrank(deployer);
        k = new KestrelCheckout(
            deployer, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(depo)
        );
        a = new ReceiptAnchor(deployer, job);
        if (evilDepo != address(0)) k.setDepository(evilDepo, true); // hidden extra entry
        k.transferOwnership(ownerSafe);
        a.transferOwnership(ownerSafe);
        vm.stopPrank();
    }

    function _d(KestrelCheckout k, ReceiptAnchor a) internal view returns (VerifyDeploy.Deployment memory) {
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

    /// PENDING with the deployer EOA still the owner: refused (the record names no deployer; Deploy.s.sol never
    /// uses an interim owner).
    function test_L7_interimOwnerPendingIsRefused() public {
        (KestrelCheckout k, ReceiptAnchor a) = _interimDeploy(address(0));
        VerifyDeploy v = new VerifyDeploy();
        VerifyDeploy.Deployment memory d = _d(k, a);
        vm.expectRevert(
            abi.encodeWithSignature("VerifyFailed(string)", "checkout interim owner is not the recorded deployer")
        );
        v.check(d);
        assertEq(k.owner(), deployer); // the interim owner still holds every owner power
    }

    /// After the Safe accepts, the extra allowlist entry the interim owner added is found by replaying the logs.
    function test_L7_hiddenDepositoryIsRefusedAfterAccept() public {
        address evilDepo = address(new MockDepository());
        LogFedVerifyDeploy v = new LogFedVerifyDeploy();
        vm.recordLogs();
        (KestrelCheckout k, ReceiptAnchor a) = _interimDeploy(evilDepo);
        v.feed(vm.getRecordedLogs());
        VerifyDeploy.Deployment memory d = _d(k, a);
        // even with the deployer recorded, the hidden entry fails while PENDING ...
        vm.expectRevert(abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, "extra depository allowlisted"));
        v.check(d, deployer);
        vm.prank(ownerSafe);
        k.acceptOwnership();
        vm.prank(ownerSafe);
        a.acceptOwnership();
        // ... and after the Safe accepts (the PoC's "plain OK").
        assertTrue(k.isDepository(evilDepo));
        vm.expectRevert(abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, "extra depository allowlisted"));
        v.check(d);
    }

    /// Control: the same interim-owner path with no extra entry, the deployer recorded, passes as PENDING and then OK.
    function test_L7_control_recordedDeployerPendingThenAccepted() public {
        LogFedVerifyDeploy v = new LogFedVerifyDeploy();
        vm.recordLogs();
        (KestrelCheckout k, ReceiptAnchor a) = _interimDeploy(address(0));
        v.feed(vm.getRecordedLogs());
        VerifyDeploy.Deployment memory d = _d(k, a);
        assertTrue(v.check(d, deployer));
        vm.prank(ownerSafe);
        k.acceptOwnership();
        vm.prank(ownerSafe);
        a.acceptOwnership();
        assertFalse(v.check(d));
    }

    /// L-7 residual (final re-score of e8a18f5, l7_late_block.sh): the interim owner allowlists a hidden depository,
    /// re-emits the recorded one at a later block and writes that block into the record, so the replay starts after
    /// the hidden entry. The record's block must now reach back to both contracts' creation: refused while PENDING
    /// and after the Safe accepts. Control: the true deploy block finds the hidden entry.
    function test_L7_lateRecordBlockIsRefused() public {
        address evilDepo = address(new MockDepository());
        LogFedVerifyDeploy v = new LogFedVerifyDeploy();
        vm.recordLogs();
        vm.startPrank(deployer);
        KestrelCheckout k = new KestrelCheckout(
            deployer, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(depo)
        );
        ReceiptAnchor a = new ReceiptAnchor(deployer, job);
        k.setDepository(evilDepo, true); // hidden extra entry
        vm.stopPrank();
        v.feed(vm.getRecordedLogs());
        uint256 deployBlock = block.number;
        vm.roll(block.number + 10);
        vm.recordLogs();
        vm.startPrank(deployer);
        k.setDepository(address(depo), true); // re-emit the recorded depository
        k.transferOwnership(ownerSafe);
        a.transferOwnership(ownerSafe);
        vm.stopPrank();
        v.feed(vm.getRecordedLogs());
        VerifyDeploy.Deployment memory d = _d(k, a); // record block = the re-emit's block
        assertTrue(k.isDepository(evilDepo));
        bytes memory late = abi.encodeWithSelector(
            VerifyDeploy.VerifyFailed.selector,
            "checkout creation not in the replayed range (record block after deploy)"
        );
        vm.expectRevert(late);
        v.check(d, deployer);
        vm.prank(ownerSafe);
        k.acceptOwnership();
        vm.prank(ownerSafe);
        a.acceptOwnership();
        vm.expectRevert(late);
        v.check(d);
        d.deployBlock = deployBlock;
        vm.expectRevert(abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, "extra depository allowlisted"));
        v.check(d);
    }
}
