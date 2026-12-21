// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {
    MockUSDG,
    MockDepository,
    ShortPullDepository,
    RefundingDepository,
    RevertingDepository,
    ReentrantDepository
} from "./utils/Mocks.sol";

contract KestrelCheckoutTest is Permit2Signer {
    KestrelCheckout internal checkout;
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal owner = makeAddr("ownerSafe");
    address internal feeSafe = makeAddr("feeSafe");
    address internal buyer;
    uint256 internal buyerKey;

    uint256 internal constant DEPOSIT = 50_040_000; // 50.04 USDG
    uint256 internal constant FEE = 1_500_000; // 1.50 USDG

    event CheckoutReceipt(
        bytes32 indexed orderHash, bytes32 indexed relayRequestId, address indexed payer, uint256 amountIn, uint256 fee
    );
    event DepositoryUpdated(address indexed depository, bool allowed);
    event Rescued(address indexed token, uint256 amount);

    function setUp() public {
        vm.warp(1_766_000_000);
        _etchPermit2();
        usdg = new MockUSDG();
        depo = new MockDepository();
        checkout =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(depo));
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        usdg.mint(buyer, 1_000_000e6);
        vm.prank(buyer);
        usdg.approve(PERMIT2_ADDR, type(uint256).max);
    }

    // ------------------------------------------------------------ helpers

    function _order(bytes32 id) internal view returns (KestrelCheckout.Order memory) {
        return KestrelCheckout.Order({
            orderId: id,
            relayRequestId: keccak256(abi.encode("relay", id)),
            payer: buyer,
            depository: address(depo),
            depositAmount: DEPOSIT,
            feeAmount: FEE,
            feeSafe: feeSafe,
            deadline: block.timestamp + 15 minutes
        });
    }

    function _signed(KestrelCheckout.Order memory o, uint256 nonce)
        internal
        view
        returns (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig)
    {
        p = _permit(address(usdg), o.depositAmount + o.feeAmount, nonce, o.deadline);
        sig = _sign(buyerKey, address(checkout), p, o);
    }

    function _pay(KestrelCheckout.Order memory o, uint256 nonce) internal returns (bytes32) {
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, nonce);
        vm.prank(buyer);
        return checkout.pay(o, p, sig);
    }

    function _expectPayRevert(KestrelCheckout.Order memory o, uint256 nonce, bytes memory err) internal {
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, nonce);
        vm.prank(buyer);
        vm.expectRevert(err);
        checkout.pay(o, p, sig);
    }

    // ------------------------------------------------------------ constructor

    function test_constructor_setsState() public view {
        assertEq(checkout.owner(), owner);
        assertEq(address(checkout.PERMIT2()), PERMIT2_ADDR);
        assertEq(address(checkout.USDG()), address(usdg));
        assertEq(checkout.FEE_SAFE(), feeSafe);
        assertTrue(checkout.isDepository(address(depo)));
        assertFalse(checkout.paused());
    }

    function test_constructor_noInitialDepository() public {
        KestrelCheckout c =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(0));
        assertFalse(c.isDepository(address(depo)));
    }

    function test_constructor_reverts() public {
        ISignatureTransfer p2 = ISignatureTransfer(PERMIT2_ADDR);
        IERC20 u = IERC20(address(usdg));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new KestrelCheckout(address(0), p2, u, feeSafe, address(depo));
        vm.expectRevert(KestrelCheckout.ZeroAddress.selector);
        new KestrelCheckout(owner, p2, u, address(0), address(depo));
        address noCode = makeAddr("noCode");
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.NoCode.selector, noCode));
        new KestrelCheckout(owner, ISignatureTransfer(noCode), u, feeSafe, address(depo));
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.NoCode.selector, noCode));
        new KestrelCheckout(owner, p2, IERC20(noCode), feeSafe, address(depo));
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.NoCode.selector, noCode));
        new KestrelCheckout(owner, p2, u, feeSafe, noCode);
    }

    function test_witnessTypeString_matchesTypehash() public view {
        // The witness type string must embed exactly the struct type ORDER_TYPEHASH hashes.
        bytes memory w = bytes(checkout.WITNESS_TYPE_STRING());
        bytes memory prefix = bytes("Order witness)");
        bytes memory suffix = bytes("TokenPermissions(address token,uint256 amount)");
        bytes memory orderType = new bytes(w.length - prefix.length - suffix.length);
        for (uint256 i; i < orderType.length; ++i) {
            orderType[i] = w[prefix.length + i];
        }
        assertEq(keccak256(orderType), checkout.ORDER_TYPEHASH());
    }

    // ------------------------------------------------------------ happy path

    function test_pay_movesExactAmounts() public {
        KestrelCheckout.Order memory o = _order(bytes32("order-1"));
        uint256 buyerBefore = usdg.balanceOf(buyer);

        vm.expectEmit(true, true, true, true, address(checkout));
        emit CheckoutReceipt(_orderHash(o), o.relayRequestId, buyer, DEPOSIT, FEE);
        bytes32 h = _pay(o, 0);

        assertEq(h, _orderHash(o));
        assertEq(checkout.hashOrder(o), h);
        assertEq(usdg.balanceOf(buyer), buyerBefore - DEPOSIT - FEE);
        assertEq(usdg.balanceOf(address(depo)), DEPOSIT);
        assertEq(usdg.balanceOf(feeSafe), FEE);
        assertEq(usdg.balanceOf(address(checkout)), 0);
        assertEq(usdg.allowance(address(checkout), address(depo)), 0);
        assertTrue(checkout.orderPaid(buyer, o.orderId));
        assertTrue(checkout.relayIdUsed(buyer, o.relayRequestId));

        MockDepository.Deposit memory d = depo.last();
        assertEq(d.depositor, buyer);
        assertEq(d.token, address(usdg));
        assertEq(d.amount, DEPOSIT);
        assertEq(d.id, o.relayRequestId);
        assertEq(d.caller, address(checkout));
    }

    function test_pay_zeroFee() public {
        KestrelCheckout.Order memory o = _order(bytes32("order-nofee"));
        o.feeAmount = 0;
        _pay(o, 0);
        assertEq(usdg.balanceOf(feeSafe), 0);
        assertEq(usdg.balanceOf(address(depo)), DEPOSIT);
    }

    function test_pay_atExactDeadline() public {
        KestrelCheckout.Order memory o = _order(bytes32("order-edge"));
        o.deadline = block.timestamp;
        _pay(o, 0);
        assertTrue(checkout.orderPaid(buyer, o.orderId));
    }

    function test_pay_strayBalanceDoesNotBlock() public {
        usdg.mint(address(checkout), 7);
        _pay(_order(bytes32("order-donated")), 0);
        assertEq(usdg.balanceOf(address(checkout)), 7);
        assertEq(usdg.balanceOf(feeSafe), FEE);
    }

    function test_pay_twoOrdersTwoNonces() public {
        _pay(_order(bytes32("a")), 0);
        _pay(_order(bytes32("b")), 1);
        assertEq(usdg.balanceOf(address(depo)), 2 * DEPOSIT);
        assertEq(depo.count(), 2);
    }

    // ------------------------------------------------------------ order checks

    function test_revert_paused() public {
        vm.prank(owner);
        checkout.pause();
        _expectPayRevert(_order(bytes32("p")), 0, abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    function test_revert_deadlinePassed() public {
        KestrelCheckout.Order memory o = _order(bytes32("late"));
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        vm.warp(o.deadline + 1);
        vm.prank(buyer);
        vm.expectRevert(KestrelCheckout.DeadlinePassed.selector);
        checkout.pay(o, p, sig);
    }

    function test_revert_depositoryNotAllowed() public {
        MockDepository other = new MockDepository();
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        o.depository = address(other);
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.DepositoryNotAllowed.selector, address(other)));
    }

    function test_revert_removedDepository() public {
        vm.prank(owner);
        checkout.setDepository(address(depo), false);
        _expectPayRevert(
            _order(bytes32("x")),
            0,
            abi.encodeWithSelector(KestrelCheckout.DepositoryNotAllowed.selector, address(depo))
        );
    }

    function test_revert_zeroDeposit() public {
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        o.depositAmount = 0;
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.ZeroAmount.selector));
    }

    function test_revert_zeroOrderId() public {
        KestrelCheckout.Order memory o = _order(bytes32(0));
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.ZeroId.selector));
    }

    function test_revert_zeroRelayId() public {
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        o.relayRequestId = bytes32(0);
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.ZeroId.selector));
    }

    function test_revert_wrongFeeSafe() public {
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        o.feeSafe = makeAddr("attacker");
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.WrongFeeSafe.selector));
    }

    function test_revert_wrongToken() public {
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        MockUSDG other = new MockUSDG();
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(other), DEPOSIT + FEE, 0, o.deadline);
        bytes memory sig = _sign(buyerKey, address(checkout), p, o);
        vm.prank(buyer);
        vm.expectRevert(KestrelCheckout.WrongToken.selector);
        checkout.pay(o, p, sig);
    }

    function test_revert_wrongPermitAmount_overAndUnder() public {
        KestrelCheckout.Order memory o = _order(bytes32("x"));
        for (uint256 i; i < 2; ++i) {
            uint256 amt = i == 0 ? DEPOSIT + FEE + 1 : DEPOSIT + FEE - 1;
            ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), amt, 0, o.deadline);
            bytes memory sig = _sign(buyerKey, address(checkout), p, o);
            vm.prank(buyer);
            vm.expectRevert(KestrelCheckout.WrongPermitAmount.selector);
            checkout.pay(o, p, sig);
        }
    }

    function test_revert_orderReplay() public {
        KestrelCheckout.Order memory o = _order(bytes32("once"));
        _pay(o, 0);
        _expectPayRevert(o, 1, abi.encodeWithSelector(KestrelCheckout.OrderAlreadyPaid.selector, o.orderId));
    }

    function test_revert_relayIdReuse() public {
        KestrelCheckout.Order memory o = _order(bytes32("one"));
        _pay(o, 0);
        KestrelCheckout.Order memory o2 = _order(bytes32("two"));
        o2.relayRequestId = o.relayRequestId;
        _expectPayRevert(o2, 1, abi.encodeWithSelector(KestrelCheckout.RelayIdAlreadyUsed.selector, o.relayRequestId));
    }

    function test_revert_notPayer_bothPaths() public {
        address eve = makeAddr("eve");
        usdg.mint(eve, 1_000e6);
        vm.prank(eve);
        usdg.approve(address(checkout), type(uint256).max);
        KestrelCheckout.Order memory o = _order(bytes32("mine")); // payer = buyer
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        bytes memory err = abi.encodeWithSelector(KestrelCheckout.NotPayer.selector, buyer, eve);
        vm.startPrank(eve);
        vm.expectRevert(err);
        checkout.pay(o, p, sig);
        vm.expectRevert(err);
        checkout.payWithPermit(o, 0, 0, 0, 0);
        vm.stopPrank();
        assertFalse(checkout.orderPaid(buyer, o.orderId));
        assertFalse(checkout.orderPaid(eve, o.orderId));
        _pay(o, 0); // the buyer still pays
    }

    function test_ids_arePerPayer() public {
        (address b2, uint256 k2) = makeAddrAndKey("buyer2");
        usdg.mint(b2, 1_000e6);
        vm.prank(b2);
        usdg.approve(PERMIT2_ADDR, type(uint256).max);
        KestrelCheckout.Order memory o = _order(bytes32("shared-id"));
        _pay(o, 0);
        // Another payer with the same ids is a different order (different orderHash); it does not touch the first.
        KestrelCheckout.Order memory o2 = _order(bytes32("shared-id")); // fresh copy (memory structs alias)
        o2.payer = b2;
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), DEPOSIT + FEE, 0, o2.deadline);
        bytes memory sig = _sign(k2, address(checkout), p, o2);
        vm.prank(b2);
        bytes32 h2 = checkout.pay(o2, p, sig);
        assertTrue(h2 != _orderHash(o));
        assertTrue(checkout.orderPaid(buyer, o.orderId) && checkout.orderPaid(b2, o.orderId));
        assertTrue(checkout.relayIdUsed(buyer, o.relayRequestId) && checkout.relayIdUsed(b2, o.relayRequestId));
        // Each payer still cannot reuse its own ids.
        _expectPayRevert(o, 1, abi.encodeWithSelector(KestrelCheckout.OrderAlreadyPaid.selector, o.orderId));
    }

    function test_hashOrder_coversPayer() public view {
        KestrelCheckout.Order memory o = _order(bytes32("h"));
        bytes32 h = checkout.hashOrder(o);
        o.payer = address(0xBEEF);
        assertTrue(checkout.hashOrder(o) != h);
    }

    // ------------------------------------------------------------ signature checks (real Permit2)

    function test_revert_permit2NonceReuse() public {
        _pay(_order(bytes32("n1")), 5);
        // A new order signed with the same Permit2 nonce is refused by Permit2.
        _expectPayRevert(_order(bytes32("n2")), 5, abi.encodeWithSignature("InvalidNonce()"));
    }

    function test_revert_tamperedOrder() public {
        KestrelCheckout.Order memory o = _order(bytes32("t"));
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        // Same total, different split: the witness no longer matches the signature.
        o.depositAmount -= 1;
        o.feeAmount += 1;
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSignature("InvalidSigner()"));
        checkout.pay(o, p, sig);
    }

    function test_revert_tamperedRelayId() public {
        KestrelCheckout.Order memory o = _order(bytes32("t"));
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        o.relayRequestId = keccak256("other request");
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSignature("InvalidSigner()"));
        checkout.pay(o, p, sig);
    }

    function test_revert_thirdPartyCannotSpendBuyerSignature() public {
        KestrelCheckout.Order memory o = _order(bytes32("steal"));
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.NotPayer.selector, buyer, attacker));
        checkout.pay(o, p, sig);
        // Rewriting the payer to the attacker breaks the buyer's signature (payer is part of the witness).
        o.payer = attacker;
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSignature("InvalidSigner()"));
        checkout.pay(o, p, sig);
        assertEq(usdg.balanceOf(address(depo)), 0);
    }

    function test_revert_signatureForOtherSpender() public {
        KestrelCheckout other =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(depo));
        KestrelCheckout.Order memory o = _order(bytes32("s"));
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), DEPOSIT + FEE, 0, o.deadline);
        bytes memory sig = _sign(buyerKey, address(other), p, o);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSignature("InvalidSigner()"));
        checkout.pay(o, p, sig);
    }

    function test_revert_permitExpired() public {
        KestrelCheckout.Order memory o = _order(bytes32("pe"));
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), DEPOSIT + FEE, 0, block.timestamp - 1);
        bytes memory sig = _sign(buyerKey, address(checkout), p, o);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSignature("SignatureExpired(uint256)", block.timestamp - 1));
        checkout.pay(o, p, sig);
    }

    // ------------------------------------------------------------ hostile token / depository

    function test_revert_feeOnTransferToken() public {
        usdg.setSkim(1);
        _expectPayRevert(_order(bytes32("skim")), 0, abi.encodeWithSelector(KestrelCheckout.UnexpectedBalance.selector));
    }

    function test_revert_depositoryLeavesAllowance() public {
        ShortPullDepository d = new ShortPullDepository();
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        KestrelCheckout.Order memory o = _order(bytes32("short"));
        o.depository = address(d);
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.AllowanceLeft.selector));
    }

    function test_revert_depositorySendsTokensBack() public {
        RefundingDepository d = new RefundingDepository();
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        KestrelCheckout.Order memory o = _order(bytes32("back"));
        o.depository = address(d);
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.UnexpectedBalance.selector));
    }

    function test_revert_depositoryReverts_nothingMoves() public {
        RevertingDepository d = new RevertingDepository();
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        KestrelCheckout.Order memory o = _order(bytes32("down"));
        o.depository = address(d);
        uint256 before = usdg.balanceOf(buyer);
        _expectPayRevert(o, 0, bytes("relay down"));
        assertEq(usdg.balanceOf(buyer), before);
        assertFalse(checkout.orderPaid(buyer, o.orderId));
    }

    function test_revert_reentrantPay() public {
        ReentrantDepository d = new ReentrantDepository();
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        KestrelCheckout.Order memory o = _order(bytes32("re"));
        o.depository = address(d);
        KestrelCheckout.Order memory inner = _order(bytes32("re-inner"));
        (ISignatureTransfer.PermitTransferFrom memory ip, bytes memory isig) = _signed(inner, 9);
        d.arm(checkout, inner, ip, isig, false);
        _expectPayRevert(o, 0, abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
    }

    function test_revert_reentrantRescue() public {
        ReentrantDepository d = new ReentrantDepository();
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        // Even if the owner were the depository, rescue cannot run in the middle of a pay().
        vm.prank(owner);
        checkout.transferOwnership(address(d));
        vm.prank(address(d));
        checkout.acceptOwnership();
        KestrelCheckout.Order memory o = _order(bytes32("re2"));
        o.depository = address(d);
        d.arm(checkout, o, _permit(address(usdg), 0, 0, 0), "", true);
        _expectPayRevert(o, 0, abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
    }

    // ------------------------------------------------------------ owner

    function test_owner_pauseUnpause() public {
        vm.startPrank(owner);
        checkout.pause();
        assertTrue(checkout.paused());
        checkout.unpause();
        vm.stopPrank();
        _pay(_order(bytes32("after-unpause")), 0);
    }

    function test_owner_onlyOwnerFunctions() public {
        address eve = makeAddr("eve");
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, eve);
        vm.startPrank(eve);
        vm.expectRevert(err);
        checkout.pause();
        vm.expectRevert(err);
        checkout.unpause();
        vm.expectRevert(err);
        checkout.setDepository(address(depo), false);
        vm.expectRevert(err);
        checkout.rescue(IERC20(address(usdg)), 1);
        vm.expectRevert(err);
        checkout.renounceOwnership();
        vm.stopPrank();
    }

    function test_owner_setDepository() public {
        MockDepository d = new MockDepository();
        vm.expectEmit(true, false, false, true, address(checkout));
        emit DepositoryUpdated(address(d), true);
        vm.prank(owner);
        checkout.setDepository(address(d), true);
        assertTrue(checkout.isDepository(address(d)));

        vm.startPrank(owner);
        vm.expectRevert(KestrelCheckout.ZeroAddress.selector);
        checkout.setDepository(address(0), true);
        address eoa = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.NoCode.selector, eoa));
        checkout.setDepository(eoa, true);
        // Removing an address with no code is allowed (cleanup).
        checkout.setDepository(eoa, false);
        vm.stopPrank();
    }

    function test_owner_rescueGoesToFeeSafeOnly() public {
        usdg.mint(address(checkout), 123);
        vm.expectEmit(true, false, false, true, address(checkout));
        emit Rescued(address(usdg), 123);
        vm.prank(owner);
        checkout.rescue(IERC20(address(usdg)), 123);
        assertEq(usdg.balanceOf(feeSafe), 123);
        assertEq(usdg.balanceOf(address(checkout)), 0);
    }

    function test_owner_cannotPullBuyerFunds() public {
        // The buyer's Permit2 approval is to Permit2, not to the checkout; the owner has no path to it.
        vm.prank(owner);
        vm.expectRevert();
        checkout.rescue(IERC20(address(usdg)), 1);
        assertEq(usdg.balanceOf(buyer), 1_000_000e6);
    }

    function test_owner_renounceDisabled() public {
        vm.prank(owner);
        vm.expectRevert(KestrelCheckout.RenounceDisabled.selector);
        checkout.renounceOwnership();
        assertEq(checkout.owner(), owner);
    }

    function test_owner_twoStepTransfer() public {
        address next = makeAddr("nextSafe");
        vm.prank(owner);
        checkout.transferOwnership(next);
        assertEq(checkout.owner(), owner);
        assertEq(checkout.pendingOwner(), next);
        vm.prank(next);
        checkout.acceptOwnership();
        assertEq(checkout.owner(), next);
    }

    // ------------------------------------------------------------ USDG EIP-2612 path

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function _sig2612(uint256 key, address owner_, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner_, address(checkout), value, usdg.nonces(owner_), deadline));
        (v, r, s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", usdg.DOMAIN_SEPARATOR(), structHash)));
    }

    function test_payWithPermit_movesExactAmounts() public {
        KestrelCheckout.Order memory o = _order(bytes32("eip2612"));
        uint256 buyerBefore = usdg.balanceOf(buyer);
        (uint8 v, bytes32 r, bytes32 s) = _sig2612(buyerKey, buyer, DEPOSIT + FEE, o.deadline);
        vm.expectEmit(true, true, true, true, address(checkout));
        emit CheckoutReceipt(_orderHash(o), o.relayRequestId, buyer, DEPOSIT, FEE);
        vm.prank(buyer);
        bytes32 h = checkout.payWithPermit(o, o.deadline, v, r, s);
        assertEq(h, _orderHash(o));
        assertEq(usdg.balanceOf(buyer), buyerBefore - DEPOSIT - FEE);
        assertEq(usdg.balanceOf(address(depo)), DEPOSIT);
        assertEq(usdg.balanceOf(feeSafe), FEE);
        assertEq(usdg.balanceOf(address(checkout)), 0);
        assertEq(usdg.allowance(buyer, address(checkout)), 0);
        assertEq(usdg.allowance(address(checkout), address(depo)), 0);
        assertEq(depo.last().depositor, buyer);
    }

    function test_payWithPermit_frontRunPermitStillPays() public {
        KestrelCheckout.Order memory o = _order(bytes32("frontrun"));
        (uint8 v, bytes32 r, bytes32 s) = _sig2612(buyerKey, buyer, DEPOSIT + FEE, o.deadline);
        // Someone submits the buyer's permit first: the checkout falls back to the allowance it created.
        vm.prank(makeAddr("griefer"));
        usdg.permit(buyer, address(checkout), DEPOSIT + FEE, o.deadline, v, r, s);
        vm.prank(buyer);
        checkout.payWithPermit(o, o.deadline, v, r, s);
        assertEq(usdg.balanceOf(address(depo)), DEPOSIT);
        assertEq(usdg.allowance(buyer, address(checkout)), 0);
    }

    function test_payWithPermit_badSignatureNoAllowanceReverts() public {
        KestrelCheckout.Order memory o = _order(bytes32("bad2612"));
        (, uint256 otherKey) = makeAddrAndKey("other");
        (uint8 v, bytes32 r, bytes32 s) = _sig2612(otherKey, buyer, DEPOSIT + FEE, o.deadline);
        vm.prank(buyer);
        vm.expectRevert(); // ERC20InsufficientAllowance from the transferFrom
        checkout.payWithPermit(o, o.deadline, v, r, s);
        assertFalse(checkout.orderPaid(buyer, o.orderId));
    }

    function test_payWithPermit_permitForLessReverts() public {
        KestrelCheckout.Order memory o = _order(bytes32("less2612"));
        (uint8 v, bytes32 r, bytes32 s) = _sig2612(buyerKey, buyer, DEPOSIT + FEE - 1, o.deadline);
        vm.prank(buyer);
        vm.expectRevert();
        checkout.payWithPermit(o, o.deadline, v, r, s);
    }

    function test_payWithPermit_thirdPartyCannotSpendBuyerPermit() public {
        KestrelCheckout.Order memory o = _order(bytes32("steal2612"));
        (uint8 v, bytes32 r, bytes32 s) = _sig2612(buyerKey, buyer, DEPOSIT + FEE, o.deadline);
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        vm.expectRevert(); // the permit names the buyer; the attacker has no allowance and no balance
        checkout.payWithPermit(o, o.deadline, v, r, s);
        assertEq(usdg.balanceOf(buyer), 1_000_000e6);
    }

    function test_payWithPermit_orderChecksApply() public {
        KestrelCheckout.Order memory o = _order(bytes32("chk"));
        o.feeSafe = makeAddr("attacker");
        vm.prank(buyer);
        vm.expectRevert(KestrelCheckout.WrongFeeSafe.selector);
        checkout.payWithPermit(o, o.deadline, 0, 0, 0);
        vm.prank(owner);
        checkout.pause();
        vm.prank(buyer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        checkout.payWithPermit(_order(bytes32("chk2")), 0, 0, 0, 0);
    }

    function test_payWithPermit_replayRefused() public {
        KestrelCheckout.Order memory o = _order(bytes32("once2612"));
        vm.prank(buyer);
        usdg.approve(address(checkout), type(uint256).max);
        vm.prank(buyer);
        checkout.payWithPermit(o, 0, 0, 0, 0); // invalid permit ignored, standing allowance used
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.OrderAlreadyPaid.selector, o.orderId));
        checkout.payWithPermit(o, 0, 0, 0, 0);
        // Crossing paths: the same order cannot then be paid through Permit2 either.
        _expectPayRevert(o, 0, abi.encodeWithSelector(KestrelCheckout.OrderAlreadyPaid.selector, o.orderId));
    }

    // ------------------------------------------------------------ recordReceipt (passkey path)

    function test_recordReceipt_emitsWithCaller() public {
        address account = makeAddr("passkeyAccount");
        vm.expectEmit(true, true, true, true, address(checkout));
        emit CheckoutReceipt(bytes32("oh"), bytes32("rid"), account, 50e6, 1e6);
        vm.prank(account);
        checkout.recordReceipt(bytes32("oh"), bytes32("rid"), 50e6, 1e6);
        assertFalse(checkout.relayIdUsed(account, bytes32("rid"))); // no state
    }

    function test_recordReceipt_worksWhilePaused() public {
        vm.prank(owner);
        checkout.pause();
        checkout.recordReceipt(bytes32("oh"), bytes32("rid"), 1, 0);
    }

    function testFuzz_recordReceipt_payerIsAlwaysCaller(address caller, bytes32 oh, bytes32 rid, uint256 a, uint256 f)
        public
    {
        vm.recordLogs();
        vm.prank(caller);
        checkout.recordReceipt(oh, rid, a, f);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[3], bytes32(uint256(uint160(caller))));
        assertEq(usdg.balanceOf(address(checkout)), 0);
    }

    // ------------------------------------------------------------ fuzz

    function testFuzz_pay_conservesValue(uint256 deposit, uint256 fee, bytes32 id, uint256 nonce) public {
        deposit = bound(deposit, 1, 500_000e6);
        fee = bound(fee, 0, 50_000e6);
        vm.assume(id != bytes32(0));
        KestrelCheckout.Order memory o = _order(id);
        o.depositAmount = deposit;
        o.feeAmount = fee;
        uint256 buyerBefore = usdg.balanceOf(buyer);
        _pay(o, nonce);
        assertEq(usdg.balanceOf(buyer), buyerBefore - deposit - fee);
        assertEq(usdg.balanceOf(address(depo)), deposit);
        assertEq(usdg.balanceOf(feeSafe), fee);
        assertEq(usdg.balanceOf(address(checkout)), 0);
        assertEq(usdg.allowance(address(checkout), address(depo)), 0);
    }

    function testFuzz_pay_wrongSignerAlwaysFails(uint256 key, bytes32 id) public {
        key = bound(key, 1, 115792089237316195423570985008687907852837564279074904382605163141518161494336);
        vm.assume(key != buyerKey);
        vm.assume(id != bytes32(0));
        KestrelCheckout.Order memory o = _order(id);
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), DEPOSIT + FEE, 0, o.deadline);
        bytes memory sig = _sign(key, address(checkout), p, o);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSignature("InvalidSigner()"));
        checkout.pay(o, p, sig);
    }

    function testFuzz_pay_deadline(uint256 deadline, uint256 nowTs) public {
        nowTs = bound(nowTs, 1, type(uint64).max);
        deadline = bound(deadline, 0, type(uint64).max);
        vm.warp(nowTs);
        KestrelCheckout.Order memory o = _order(bytes32("dl"));
        o.deadline = deadline;
        (ISignatureTransfer.PermitTransferFrom memory p, bytes memory sig) = _signed(o, 0);
        p.deadline = type(uint64).max; // isolate the order deadline from Permit2's own deadline
        sig = _sign(buyerKey, address(checkout), p, o);
        vm.prank(buyer);
        if (nowTs > deadline) vm.expectRevert(KestrelCheckout.DeadlinePassed.selector);
        checkout.pay(o, p, sig);
    }
}
