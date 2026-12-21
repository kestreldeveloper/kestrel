// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {
    MockUSDG,
    MockDepository,
    ShortPullDepository,
    RefundingDepository,
    ReentrantDepository
} from "./utils/Mocks.sol";

/// @dev Adversarial, biased driver for KestrelCheckout. Every entry point is called (pay, payWithPermit,
/// recordReceipt, rescue, owner toggles), a stranger keeps trying to use up other buyers' ids, and three malicious
/// depositories (short pull, refund, reentrant) sit in the allowlist next to two honest ones. Ghost state is written
/// ONLY from calls that succeeded and is compared against contract storage by the invariants.
contract CheckoutHandler is Permit2Signer {
    KestrelCheckout public checkout;
    MockUSDG public usdg;
    MockDepository[2] public honest;
    address[3] public evil; // short pull, refund, reentrant
    address public owner;
    address public feeSafe;

    address[3] internal buyers;
    uint256[3] internal keys;
    address public eve;
    uint256 internal eveKey;
    mapping(address => uint256) public nextNonce;

    struct Issued {
        address payer;
        bytes32 orderId;
        bytes32 relayId;
    }

    /// Orders buyers created (paid or not); a stranger targets these.
    Issued[] public issued;
    /// Set only when `payer` itself paid this id successfully.
    mapping(address payer => mapping(bytes32 id => bool)) public ghostOrderPaidBy;
    mapping(address payer => mapping(bytes32 id => bool)) public ghostRelayUsedBy;
    Issued[] public paid;

    uint256 public ghostDeposits;
    uint256 public ghostFees;
    uint256 public ghostBuyerSpent;
    uint256 public ghostRejected;
    uint256 public ghostDonated;
    uint256 public ghostRescued;
    uint256 public ghostPermitPaid;
    uint256 public ghostReceipts;
    uint256 public ghostStrangerAttempts;
    uint256 public ghostStrangerWins; // a stranger used an order whose payer is someone else: must stay 0
    uint256 public ghostEvilWins; // a malicious depository took a payment: must stay 0
    uint256 internal counter;

    constructor(
        KestrelCheckout c,
        MockUSDG u,
        MockDepository d0,
        MockDepository d1,
        address[3] memory evil_,
        address owner_,
        address feeSafe_
    ) {
        checkout = c;
        usdg = u;
        honest = [d0, d1];
        evil = evil_;
        owner = owner_;
        feeSafe = feeSafe_;
        for (uint256 i; i < 3; ++i) {
            (buyers[i], keys[i]) = makeAddrAndKey(string.concat("buyer", vm.toString(i)));
            u.mint(buyers[i], 10_000_000e6);
            vm.prank(buyers[i]);
            u.approve(PERMIT2_ADDR, type(uint256).max);
        }
        (eve, eveKey) = makeAddrAndKey("eve");
        u.mint(eve, 10_000_000e6);
        vm.prank(eve);
        u.approve(PERMIT2_ADDR, type(uint256).max);
    }

    // ------------------------------------------------------------ helpers

    /// @dev 80% honest depositories, 20% malicious.
    function _depo(uint256 seed) internal view returns (address, bool isEvil) {
        uint256 r = seed % 10;
        if (r < 8) return (address(honest[r % 2]), false);
        return (evil[seed % 3], true);
    }

    function _newOrder(address payer, uint256 deposit, uint256 fee, address depo)
        internal
        returns (KestrelCheckout.Order memory o)
    {
        ++counter;
        o = KestrelCheckout.Order({
            orderId: keccak256(abi.encode("order", counter)),
            relayRequestId: keccak256(abi.encode("relay", counter)),
            payer: payer,
            depository: depo,
            depositAmount: deposit,
            feeAmount: fee,
            feeSafe: feeSafe,
            deadline: block.timestamp + 600
        });
    }

    function _armReentrant() internal {
        KestrelCheckout.Order memory o = _newOrder(address(this), 1, 0, address(honest[0]));
        ReentrantDepository(evil[2]).arm(checkout, o, _permit(address(usdg), 1, 0, 0), "", false);
    }

    struct Sig2612 {
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    function _sig2612(uint256 key, address b, uint256 total, uint256 deadline)
        internal
        view
        returns (Sig2612 memory sg)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                b,
                address(checkout),
                total,
                usdg.nonces(b),
                deadline
            )
        );
        (sg.v, sg.r, sg.s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", usdg.DOMAIN_SEPARATOR(), structHash)));
    }

    function _recordSuccess(KestrelCheckout.Order memory o, uint256 spent, bool viaPermit, bool isEvil) internal {
        if (isEvil) ghostEvilWins++;
        ghostDeposits += o.depositAmount;
        ghostFees += o.feeAmount;
        ghostBuyerSpent += spent;
        ghostOrderPaidBy[o.payer][o.orderId] = true;
        ghostRelayUsedBy[o.payer][o.relayRequestId] = true;
        paid.push(Issued(o.payer, o.orderId, o.relayRequestId));
        if (viaPermit) ghostPermitPaid++;
    }

    // ------------------------------------------------------------ buyer entry points

    function pay(uint256 who, uint256 deposit, uint256 fee, uint256 depoSeed, uint256 tamper) external {
        who = bound(who, 0, 2);
        deposit = bound(deposit, 0, 20_000e6);
        fee = bound(fee, 0, 1_000e6);
        tamper = bound(tamper, 0, 9); // 0..5 honest, 6 wrong amount, 7 wrong signer, 8 replay, 9 reuse own relay id
        address b = buyers[who];
        (address depo, bool isEvil) = _depo(depoSeed);
        if (isEvil) _armReentrant();
        KestrelCheckout.Order memory o = _newOrder(b, deposit, fee, depo);
        if (tamper == 8 && paid.length > 0) {
            Issued memory last = paid[paid.length - 1];
            if (last.payer == b) o.orderId = last.orderId;
        }
        if (tamper == 9 && paid.length > 0) {
            Issued memory last = paid[paid.length - 1];
            if (last.payer == b) o.relayRequestId = last.relayId;
        }
        issued.push(Issued(b, o.orderId, o.relayRequestId));
        uint256 nonce = nextNonce[b];
        ISignatureTransfer.PermitTransferFrom memory p =
            _permit(address(usdg), deposit + fee + (tamper == 6 ? 1 : 0), nonce, o.deadline);
        bytes memory sig = _sign(tamper == 7 ? keys[(who + 1) % 3] : keys[who], address(checkout), p, o);

        uint256 before = usdg.balanceOf(b);
        vm.prank(b);
        try checkout.pay(o, p, sig) {
            nextNonce[b] = nonce + 1;
            _recordSuccess(o, before - usdg.balanceOf(b), false, isEvil);
        } catch {
            ghostRejected++;
            require(usdg.balanceOf(b) == before, "failed pay moved funds");
        }
    }

    function payWithPermit(uint256 who, uint256 deposit, uint256 fee, uint256 depoSeed, uint256 mode) external {
        who = bound(who, 0, 2);
        deposit = bound(deposit, 0, 20_000e6);
        fee = bound(fee, 0, 1_000e6);
        mode = bound(mode, 0, 3); // 0,1 signed EIP-2612 permit; 2 standing approval; 3 bad permit, no allowance
        address b = buyers[who];
        (address depo, bool isEvil) = _depo(depoSeed);
        if (isEvil) _armReentrant();
        KestrelCheckout.Order memory o = _newOrder(b, deposit, fee, depo);
        issued.push(Issued(b, o.orderId, o.relayRequestId));
        uint256 total = deposit + fee;
        Sig2612 memory sg;
        if (mode <= 1) {
            sg = _sig2612(keys[who], b, total, o.deadline);
        } else if (mode == 2) {
            vm.prank(b);
            usdg.approve(address(checkout), total);
        }
        uint256 before = usdg.balanceOf(b);
        vm.prank(b);
        try checkout.payWithPermit(o, o.deadline, sg.v, sg.r, sg.s) {
            _recordSuccess(o, before - usdg.balanceOf(b), true, isEvil);
        } catch {
            ghostRejected++;
            require(usdg.balanceOf(b) == before, "failed payWithPermit moved funds");
        }
        vm.prank(b);
        usdg.approve(address(checkout), 0); // never leave a standing approval behind between calls
    }

    function recordReceipt(uint256 who, bytes32 orderHash, uint256 pick, uint256 amountIn, uint256 fee) external {
        address caller = who % 2 == 0 ? eve : buyers[who % 3];
        bytes32 relay = issued.length > 0 ? issued[pick % issued.length].relayId : keccak256(abi.encode(pick));
        uint256 bal = usdg.balanceOf(address(checkout));
        vm.prank(caller);
        checkout.recordReceipt(orderHash, relay, amountIn, fee);
        require(usdg.balanceOf(address(checkout)) == bal, "recordReceipt moved funds");
        ghostReceipts++;
    }

    /// @dev A stranger who learned a buyer's ids. (a) sends the buyer's order (payer = buyer) itself: must always
    /// fail. (b) pays its own order (payer = eve) reusing the buyer's ids: allowed, and keyed to eve only.
    function strangerReuse(uint256 pick, uint256 how, uint256 deposit) external {
        if (issued.length == 0) return;
        Issued memory victim = issued[pick % issued.length];
        deposit = bound(deposit, 1, 100e6);
        ghostStrangerAttempts++;
        KestrelCheckout.Order memory o = KestrelCheckout.Order({
            orderId: victim.orderId,
            relayRequestId: victim.relayId,
            payer: how % 2 == 0 ? victim.payer : eve,
            depository: address(honest[0]),
            depositAmount: deposit,
            feeAmount: 0,
            feeSafe: feeSafe,
            deadline: block.timestamp + 600
        });
        uint256 nonce = nextNonce[eve];
        ISignatureTransfer.PermitTransferFrom memory p = _permit(address(usdg), deposit, nonce, o.deadline);
        bytes memory sig = _sign(eveKey, address(checkout), p, o);
        uint256 before = usdg.balanceOf(eve);
        bool viaPermit = how % 4 >= 2;
        if (viaPermit) {
            vm.prank(eve);
            usdg.approve(address(checkout), deposit);
        }
        vm.prank(eve);
        bool ok;
        if (viaPermit) {
            try checkout.payWithPermit(o, 0, 0, 0, 0) {
                ok = true;
            } catch {}
        } else {
            try checkout.pay(o, p, sig) {
                ok = true;
            } catch {}
        }
        if (ok) {
            if (o.payer != eve) ghostStrangerWins++;
            if (!viaPermit) nextNonce[eve] = nonce + 1;
            _recordSuccess(o, before - usdg.balanceOf(eve), viaPermit, false);
        } else {
            ghostRejected++;
            require(usdg.balanceOf(eve) == before, "failed stranger call moved funds");
        }
        vm.prank(eve);
        usdg.approve(address(checkout), 0);
    }

    // ------------------------------------------------------------ owner and others

    /// @dev Never reverts: reads state first (a view call would consume a prank), and pauses only 1 time in 8.
    function togglePause(uint256 seed) external {
        bool isPaused = checkout.paused();
        bool wantPaused = seed % 8 == 0;
        if (wantPaused == isPaused) return;
        vm.prank(owner);
        if (wantPaused) checkout.pause();
        else checkout.unpause();
    }

    /// @dev Honest depository 0 always stays allowed; the others flip.
    function toggleDepository(uint256 idx, bool allowed) external {
        idx = bound(idx, 0, 3);
        address d = idx == 0 ? address(honest[1]) : evil[idx - 1];
        vm.prank(owner);
        checkout.setDepository(d, allowed);
    }

    function donate(uint256 amount) external {
        amount = bound(amount, 0, 1e6);
        usdg.mint(address(checkout), amount);
        ghostDonated += amount;
    }

    function rescue(uint256 amount) external {
        uint256 bal = usdg.balanceOf(address(checkout));
        amount = bound(amount, 0, bal);
        vm.prank(owner);
        checkout.rescue(IERC20(address(usdg)), amount);
        ghostRescued += amount;
    }

    function attackerCalls(uint256 sel) external {
        vm.startPrank(eve);
        sel = bound(sel, 0, 3);
        if (sel == 0) {
            try checkout.pause() {} catch {}
        }
        if (sel == 1) {
            try checkout.setDepository(eve, true) {} catch {}
        }
        if (sel == 2) {
            try checkout.rescue(IERC20(address(usdg)), 1) {} catch {}
        }
        if (sel == 3) {
            try checkout.transferOwnership(eve) {} catch {}
        }
        vm.stopPrank();
    }

    function paidCount() external view returns (uint256) {
        return paid.length;
    }

    function issuedCount() external view returns (uint256) {
        return issued.length;
    }

    function buyer(uint256 i) external view returns (address) {
        return buyers[i];
    }
}

contract CheckoutInvariantTest is Permit2Signer {
    KestrelCheckout internal checkout;
    MockUSDG internal usdg;
    MockDepository internal d0;
    MockDepository internal d1;
    address[3] internal evil;
    CheckoutHandler internal handler;
    address internal owner = makeAddr("ownerSafe");
    address internal feeSafe = makeAddr("feeSafe");

    function setUp() public {
        vm.warp(1_766_000_000);
        _etchPermit2();
        usdg = new MockUSDG();
        d0 = new MockDepository();
        d1 = new MockDepository();
        evil = [
            address(new ShortPullDepository()), address(new RefundingDepository()), address(new ReentrantDepository())
        ];
        checkout =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(d0));
        vm.startPrank(owner);
        checkout.setDepository(address(d1), true);
        for (uint256 i; i < 3; ++i) {
            checkout.setDepository(evil[i], true);
        }
        vm.stopPrank();
        handler = new CheckoutHandler(checkout, usdg, d0, d1, evil, owner, feeSafe);
        targetContract(address(handler));
    }

    /// Every successful payment is exactly deposit + fee out of the payer, split exactly between the honest
    /// depositories and the fee Safe (plus what the owner rescued from donations).
    function invariant_valueConserved() public view {
        assertEq(usdg.balanceOf(address(d0)) + usdg.balanceOf(address(d1)), handler.ghostDeposits());
        assertEq(usdg.balanceOf(feeSafe), handler.ghostFees() + handler.ghostRescued());
        assertEq(handler.ghostBuyerSpent(), handler.ghostDeposits() + handler.ghostFees());
        for (uint256 i; i < 3; ++i) {
            assertEq(usdg.balanceOf(evil[i]), 0, "a malicious depository kept tokens");
        }
        assertEq(handler.ghostEvilWins(), 0, "a malicious depository took a payment");
    }

    /// The checkout never keeps buyer funds or leaves an allowance behind.
    function invariant_noBalanceNoAllowance() public view {
        assertEq(usdg.balanceOf(address(checkout)), handler.ghostDonated() - handler.ghostRescued());
        assertEq(usdg.allowance(address(checkout), address(d0)), 0);
        assertEq(usdg.allowance(address(checkout), address(d1)), 0);
        for (uint256 i; i < 3; ++i) {
            assertEq(usdg.allowance(address(checkout), evil[i]), 0);
        }
    }

    /// One deposit per successful payment (ghost from successes only vs the depositories' own records), and the
    /// contract's used-id storage matches the payments that actually succeeded (recent window each call; all in
    /// afterInvariant).
    function invariant_oneDepositPerOrder() public view {
        assertEq(d0.count() + d1.count(), handler.paidCount());
        _checkPaid(handler.paidCount() > 32 ? handler.paidCount() - 32 : 0);
    }

    /// No id can ever be used up by anyone but its payer: for every order a buyer issued, the contract marks it
    /// used for that payer exactly when that payer's own call succeeded; strangers never succeed with it.
    function invariant_onlyPayerUsesIds() public view {
        assertEq(handler.ghostStrangerWins(), 0, "a stranger used another payer's order");
        _checkIssued(handler.issuedCount() > 32 ? handler.issuedCount() - 32 : 0);
    }

    /// Ownership and immutables never change under attacker calls.
    function invariant_rolesFixed() public view {
        assertEq(checkout.owner(), owner);
        assertEq(checkout.pendingOwner(), address(0));
        assertEq(checkout.FEE_SAFE(), feeSafe);
        assertFalse(checkout.isDepository(handler.eve()));
        assertTrue(checkout.isDepository(address(d0)));
    }

    function _checkPaid(uint256 from) internal view {
        uint256 n = handler.paidCount();
        for (uint256 i = from; i < n; ++i) {
            (address payer, bytes32 id, bytes32 relay) = handler.paid(i);
            assertTrue(checkout.orderPaid(payer, id));
            assertTrue(checkout.relayIdUsed(payer, relay));
        }
    }

    function _checkIssued(uint256 from) internal view {
        uint256 n = handler.issuedCount();
        for (uint256 i = from; i < n; ++i) {
            (address payer, bytes32 id, bytes32 relay) = handler.issued(i);
            assertEq(checkout.orderPaid(payer, id), handler.ghostOrderPaidBy(payer, id));
            assertEq(checkout.relayIdUsed(payer, relay), handler.ghostRelayUsedBy(payer, relay));
        }
    }

    /// The run must exercise successes, rejections, the permit path and stranger attempts; then a full check.
    function afterInvariant() public view {
        assertGt(handler.paidCount(), 0, "no successful payment in this run");
        assertGt(handler.ghostRejected(), 0, "no rejected payment in this run");
        assertGt(handler.ghostPermitPaid(), 0, "no successful payWithPermit in this run");
        assertGt(handler.ghostStrangerAttempts(), 0, "no stranger attempt in this run");
        _checkPaid(0);
        _checkIssued(0);
    }
}

/// @dev Drives ReceiptAnchor: appends near `nextHour` (mostly exact), supersedes, rotates the anchorer and the owner
/// (two-step, sometimes left pending), and lets strangers and retired roles try everything.
contract AnchorHandler is Test {
    ReceiptAnchor public anchor;
    address public owner; // current owner
    address public job; // current anchorer (may be zero)
    address[4] internal pool; // owner and anchorer candidates
    address public stranger = address(0xBAD);

    uint64[] public hours_;
    mapping(uint64 => bytes32) public ghostRoot;
    mapping(uint64 => uint256) public ghostHistoryLen;
    uint256 public ghostUnauthorizedWins;
    uint256 public ghostSupersedes;
    uint256 public ghostRotations;

    constructor(ReceiptAnchor a, address o, address j) {
        anchor = a;
        owner = o;
        job = j;
        pool = [o, j, makeAddr("candidateA"), makeAddr("candidateB")];
    }

    function _caller(uint256 who) internal view returns (address) {
        who = who % 8;
        if (who < 3) return job == address(0) ? owner : job; // the job writes most often
        if (who < 5) return owner;
        if (who < 7) return stranger;
        return pool[who % 4]; // possibly a retired owner or anchorer
    }

    function write(uint256 skew, bytes32 root, uint256 who, bool empty) external {
        // 0..5 -> exactly nextHour; 6..9 -> nearby wrong hours (past, rewrite, ahead)
        skew = bound(skew, 0, 9);
        uint64 next = anchor.nextHour();
        uint64 h = skew <= 5 ? next : skew == 6 ? next - 1 : skew == 7 ? next + 1 : skew == 8 ? 0 : next + 3;
        if (empty) root = bytes32(0);
        address caller = _caller(who);
        bool allowed = caller == owner || (job != address(0) && caller == job);
        vm.prank(caller);
        try anchor.anchor(h, root) {
            if (!allowed) ghostUnauthorizedWins++;
            require(h == next, "non-contiguous anchor");
            require(h >= anchor.FIRST_HOUR(), "anchored before deploy");
            ghostRoot[h] = root;
            hours_.push(h);
        } catch {}
    }

    function supersede(uint256 pick, bytes32 root, uint256 who) external {
        if (hours_.length == 0) return;
        uint64 h = hours_[pick % hours_.length];
        address caller = _caller(who);
        vm.prank(caller);
        try anchor.supersede(h, root, "correction") {
            if (caller != owner) ghostUnauthorizedWins++;
            ghostRoot[h] = root;
            ghostHistoryLen[h]++;
            ghostSupersedes++;
        } catch {}
    }

    function rotateAnchorer(uint256 idx) external {
        address next = idx % 5 == 4 ? address(0) : pool[idx % 4];
        vm.prank(owner);
        anchor.setAnchorer(next);
        job = next;
        ghostRotations++;
    }

    /// @dev Offers ownership to a candidate; the candidate accepts 3 times in 4, else a stranger tries to accept.
    function rotateOwner(uint256 idx, uint256 accept) external {
        address next = pool[idx % 4];
        vm.prank(owner);
        anchor.transferOwnership(next);
        if (accept % 4 != 0) {
            vm.prank(next);
            anchor.acceptOwnership();
            owner = next;
        } else {
            vm.prank(stranger);
            try anchor.acceptOwnership() {
                ghostUnauthorizedWins++;
            } catch {}
        }
        ghostRotations++;
    }

    function passTime(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 2 hours));
    }

    function count() external view returns (uint256) {
        return hours_.length;
    }
}

contract AnchorInvariantTest is Test {
    ReceiptAnchor internal anchor;
    AnchorHandler internal handler;
    address internal owner = makeAddr("ownerSafe");
    address internal job = makeAddr("anchorJob");

    function setUp() public {
        vm.warp(1_766_160_000);
        anchor = new ReceiptAnchor(owner, job);
        handler = new AnchorHandler(anchor, owner, job);
        targetContract(address(handler));
    }

    /// Contiguous from FIRST_HOUR: the anchored hours are exactly FIRST_HOUR .. nextHour - 1.
    function invariant_contiguous() public view {
        assertEq(uint256(anchor.nextHour()), uint256(anchor.FIRST_HOUR()) + handler.count());
        assertEq(anchor.owner(), handler.owner());
        assertEq(anchor.anchorer(), handler.job());
    }

    /// Only the right role ever succeeds: strangers, retired roles and the anchorer never supersede.
    function invariant_rolesRespected() public view {
        assertEq(handler.ghostUnauthorizedWins(), 0);
    }

    /// Every anchored hour holds the last root written by a successful anchor or supersede, its history length is
    /// the number of supersedes, and it was anchored only after it ended (recent window; all in afterInvariant).
    function invariant_rootsMatchGhost() public view {
        uint256 n = handler.count();
        _check(n > 32 ? n - 32 : 0);
    }

    function _check(uint256 from) internal view {
        uint256 n = handler.count();
        for (uint256 i = from; i < n; ++i) {
            uint64 h = handler.hours_(i);
            assertEq(h, anchor.FIRST_HOUR() + uint64(i));
            assertTrue(anchor.isAnchored(h));
            assertEq(anchor.rootOf(h), handler.ghostRoot(h));
            assertEq(anchor.history(h).length, handler.ghostHistoryLen(h));
            assertGt(anchor.anchoredAt(h) / 3600, uint256(h));
        }
        assertFalse(anchor.isAnchored(anchor.FIRST_HOUR() - 1));
        assertFalse(anchor.isAnchored(anchor.nextHour()));
    }

    function afterInvariant() public view {
        assertGt(handler.count(), 0, "no hour anchored in this run");
        _check(0);
    }
}
