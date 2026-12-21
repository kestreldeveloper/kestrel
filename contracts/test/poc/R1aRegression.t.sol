// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../../src/ReceiptAnchor.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {Permit2Signer} from "../utils/CheckoutBase.sol";
import {SafeKit} from "../utils/SafeKit.sol";
import {MockUSDG, MockDepository} from "../utils/Mocks.sol";

/// Round 1a regressions: each PoC from docs/reports/round1a-poc/R1aPoC.t.sol turned around. Each test FAILS while the
/// finding is present and PASSES once it is fixed. Errors are matched by signature string (not by selector constant)
/// and the anchor correction is a low-level call, so the file also compiles against the pre-fix contracts (minus the
/// Order `payer` lines) to show the failing run.
contract R1aRegressionTest is Permit2Signer {
    KestrelCheckout internal checkout;
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal owner = makeAddr("ownerSafe");
    address internal feeSafe = makeAddr("feeSafe");
    address internal buyer;
    uint256 internal buyerKey;
    address internal eve;
    uint256 internal eveKey;

    uint256 internal constant DEPOSIT = 50_040_000;
    uint256 internal constant FEE = 1_500_000;

    function setUp() public {
        vm.warp(1_766_000_000);
        _etchPermit2();
        usdg = new MockUSDG();
        depo = new MockDepository();
        checkout =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(depo));
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        (eve, eveKey) = makeAddrAndKey("eve");
        usdg.mint(buyer, 1_000e6);
        usdg.mint(eve, 1e6);
        vm.prank(buyer);
        usdg.approve(PERMIT2_ADDR, type(uint256).max);
        vm.prank(eve);
        usdg.approve(PERMIT2_ADDR, type(uint256).max);
    }

    function _victimOrder(bytes32 orderId) internal view returns (KestrelCheckout.Order memory) {
        return KestrelCheckout.Order({
            orderId: orderId,
            relayRequestId: keccak256("victim-relay-request"),
            payer: buyer,
            depository: address(depo),
            depositAmount: DEPOSIT,
            feeAmount: FEE,
            feeSafe: feeSafe,
            deadline: block.timestamp + 15 minutes
        });
    }

    /// @dev Eve's own order reusing the victim's two ids: 1 micro-USDG deposit, no fee, signed and sent by eve.
    function _eveCopy(KestrelCheckout.Order memory v) internal view returns (KestrelCheckout.Order memory) {
        return KestrelCheckout.Order({
            orderId: v.orderId,
            relayRequestId: v.relayRequestId,
            payer: eve,
            depository: v.depository,
            depositAmount: 1,
            feeAmount: 0,
            feeSafe: v.feeSafe,
            deadline: v.deadline
        });
    }

    function _pay(uint256 key, address who, KestrelCheckout.Order memory o, uint256 nonce) internal {
        ISignatureTransfer.PermitTransferFrom memory p =
            _permit(address(usdg), o.depositAmount + o.feeAmount, nonce, o.deadline);
        bytes memory sig = _sign(key, address(checkout), p, o);
        vm.prank(who);
        checkout.pay(o, p, sig);
    }

    /// r1a-pay-01: a stranger who learns a buyer's order id and Relay request id can no longer use them up.
    function test_reg_pay01_strangerCannotBurnBuyerIds() public {
        KestrelCheckout.Order memory v = _victimOrder(bytes32("victim-order"));

        // Eve sends the victim's own order (payer = victim) with her signature: refused before any transfer.
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), DEPOSIT + FEE, 0, v.deadline);
        bytes memory eveSig = _sign(eveKey, address(checkout), p, v);
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSignature("NotPayer(address,address)", buyer, eve));
        checkout.pay(v, p, eveSig);

        // Eve pays her own 1-unit order reusing both ids: that is only her order, keyed to her.
        _pay(eveKey, eve, _eveCopy(v), 0);
        assertEq(depo.last().depositor, eve);

        // The victim's honest payment still goes through ...
        _pay(buyerKey, buyer, v, 0);
        assertEq(depo.last().depositor, buyer);
        assertEq(depo.last().amount, DEPOSIT);
        assertEq(usdg.balanceOf(feeSafe), FEE);

        // ... and so does a re-quote that keeps only the Relay request id, after eve burned it under her own key.
        KestrelCheckout.Order memory v2 = _victimOrder(bytes32("victim-order-requote"));
        v2.relayRequestId = keccak256("victim-relay-request-2");
        KestrelCheckout.Order memory e2 = _eveCopy(v2);
        e2.orderId = bytes32("eve-other");
        usdg.mint(eve, 1);
        _pay(eveKey, eve, e2, 1);
        _pay(buyerKey, buyer, v2, 1);
        assertEq(depo.count(), 4);
    }

    /// r1a-anchor-01: the anchorer cannot backfill before deploy or out of order, and the owner (only) can correct a
    /// wrong root, keeping the history.
    function test_reg_anchor01_noBackfillAndOwnerCorrects() public {
        address job = makeAddr("anchorJob");
        ReceiptAnchor anchor = new ReceiptAnchor(owner, job);
        uint64 deployHour = uint64(block.timestamp / 3600);
        vm.warp((uint256(deployHour) + 2) * 3600 + 1);

        vm.startPrank(job);
        vm.expectRevert(abi.encodeWithSignature("OutOfOrder(uint64,uint64)", deployHour, uint64(0)));
        anchor.anchor(0, keccak256("forged-1970"));
        vm.expectRevert(abi.encodeWithSignature("OutOfOrder(uint64,uint64)", deployHour, deployHour - 10_000));
        anchor.anchor(deployHour - 10_000, keccak256("forged-before-deploy"));
        vm.expectRevert(abi.encodeWithSignature("OutOfOrder(uint64,uint64)", deployHour, deployHour - 1));
        anchor.anchor(deployHour - 1, keccak256("before-deploy"));
        vm.expectRevert(abi.encodeWithSignature("OutOfOrder(uint64,uint64)", deployHour, deployHour + 1));
        anchor.anchor(deployHour + 1, keccak256("skips-an-hour"));
        anchor.anchor(deployHour, keccak256("wrong-root"));
        vm.stopPrank();
        assertEq(anchor.rootOf(0), bytes32(0));

        bytes memory fix =
            abi.encodeWithSignature("supersede(uint64,bytes32,string)", deployHour, keccak256("correct-root"), "fix");
        vm.prank(job); // the anchorer cannot correct
        (bool jobOk,) = address(anchor).call(fix);
        assertFalse(jobOk, "anchorer superseded a root");
        vm.prank(owner);
        (bool ownerOk,) = address(anchor).call(fix);
        assertTrue(ownerOk, "owner cannot correct a wrong root");
        assertEq(anchor.rootOf(deployHour), keccak256("correct-root"));
        (bool histOk, bytes memory hist) =
            address(anchor).staticcall(abi.encodeWithSignature("history(uint64)", deployHour));
        assertTrue(histOk);
        bytes32[] memory h = abi.decode(hist, (bytes32[]));
        assertEq(h.length, 1);
        assertEq(h[0], keccak256("wrong-root"));
    }
}

/// r1a-deploy-01 on real 4663 state: the deploy guards now refuse an EIP-7702 delegated EOA as owner, the USDG
/// token as the fee Safe, any non-Safe contract as owner and any depository but the pinned Relay one; real Safes made
/// by the official Safe 1.4.1 factory pass.
contract R1aDeployForkRegression is Permit2Signer, SafeKit {
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant RELAY_DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;

    function test_reg_deploy01_guardsRefuseNonSafesOnMainnet() public {
        string memory rpc = vm.envOr("ROBINHOOD_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 4663);
        Deploy script = new Deploy();
        address ownerSafe = _makeSafe("regOwner", 3, 2);
        address feeSafe = _makeSafe("regFee", 3, 2);
        Deploy.Config memory good = Deploy.Config({
            ownerSafe: ownerSafe,
            feeSafe: feeSafe,
            usdg: USDG,
            depository: RELAY_DEPOSITORY,
            permit2: PERMIT2_ADDR,
            anchorer: address(0)
        });

        // A plain test EOA with an EIP-7702 delegation designator as the owner.
        address eoaOwner = makeAddr("delegatedEoa");
        vm.etch(eoaOwner, abi.encodePacked(hex"ef0100", address(0xdead)));
        Deploy.Config memory c = _copy(good);
        c.ownerSafe = eoaOwner;
        vm.expectRevert(abi.encodeWithSignature("Delegated7702(string,address)", "ownerSafe", eoaOwner));
        script.deploy(c);

        // The USDG token contract as the fee Safe (the PoC sent a real fee into it).
        c = _copy(good);
        c.feeSafe = USDG;
        vm.expectRevert(abi.encodeWithSignature("SameAddress(string,string)", "feeSafe", "usdg"));
        script.deploy(c);

        // Any other contract as the depository.
        c = _copy(good);
        c.depository = PERMIT2_ADDR;
        vm.expectRevert(abi.encodeWithSignature("WrongAddress(string,address)", "depository", PERMIT2_ADDR));
        script.checkConfig(c);

        // A contract that is not a Safe as the owner, and a real Safe with threshold 1.
        c = _copy(good);
        c.ownerSafe = address(new MockDepository());
        vm.expectRevert(
            abi.encodeWithSignature("NotASafe(string,address,string)", "ownerSafe", c.ownerSafe, "proxy codehash")
        );
        script.checkConfig(c);
        c = _copy(good);
        c.feeSafe = _makeSafe("reg1of1", 1, 1);
        vm.expectRevert(abi.encodeWithSignature("NotASafe(string,address,string)", "feeSafe", c.feeSafe, "threshold"));
        script.checkConfig(c);

        // Real 2-of-3 Safes from the official factory pass.
        (KestrelCheckout k,) = script.deploy(good);
        assertEq(k.FEE_SAFE(), feeSafe);
    }

    function _copy(Deploy.Config memory c) internal pure returns (Deploy.Config memory) {
        return Deploy.Config(c.ownerSafe, c.feeSafe, c.usdg, c.depository, c.permit2, c.anchorer);
    }
}
