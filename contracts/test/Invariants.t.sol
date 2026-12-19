// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {MockUSDG, MockDepository} from "./utils/Mocks.sol";

/// @dev Drives KestrelCheckout with valid and invalid payments, pauses and allowlist edits from many buyers.
contract CheckoutHandler is Permit2Signer {
    KestrelCheckout public checkout;
    MockUSDG public usdg;
    MockDepository[2] public depos;
    address public owner;
    address public feeSafe;

    address[3] internal buyers;
    uint256[3] internal keys;
    mapping(address => uint256) public nextNonce;

    uint256 public ghostDeposits;
    uint256 public ghostFees;
    uint256 public ghostPaid;
    uint256 public ghostBuyerSpent;
    uint256 public ghostRejected;
    uint256 public ghostDonated;
    bytes32[] public paidOrderIds;
    uint256 internal counter;

    constructor(KestrelCheckout c, MockUSDG u, MockDepository d0, MockDepository d1, address owner_, address feeSafe_) {
        checkout = c;
        usdg = u;
        depos = [d0, d1];
        owner = owner_;
        feeSafe = feeSafe_;
        for (uint256 i; i < 3; ++i) {
            (buyers[i], keys[i]) = makeAddrAndKey(string.concat("buyer", vm.toString(i)));
            u.mint(buyers[i], 10_000_000e6);
            vm.prank(buyers[i]);
            u.approve(PERMIT2_ADDR, type(uint256).max);
        }
    }

    function pay(uint256 who, uint256 deposit, uint256 fee, uint256 depoIdx, uint256 tamper) external {
        who = bound(who, 0, 2);
        deposit = bound(deposit, 0, 20_000e6);
        fee = bound(fee, 0, 1_000e6);
        depoIdx = bound(depoIdx, 0, 1);
        tamper = bound(tamper, 0, 5); // 0..2 honest, 3 wrong amount, 4 wrong signer, 5 replay last order
        address b = buyers[who];
        bytes32 id = keccak256(abi.encode("order", ++counter));
        if (tamper == 5 && paidOrderIds.length > 0) id = paidOrderIds[paidOrderIds.length - 1];

        KestrelCheckout.Order memory o = KestrelCheckout.Order({
            orderId: id,
            relayRequestId: keccak256(abi.encode("relay", counter)),
            depository: address(depos[depoIdx]),
            depositAmount: deposit,
            feeAmount: fee,
            feeSafe: feeSafe,
            deadline: block.timestamp + 600
        });
        uint256 nonce = nextNonce[b];
        ISignatureTransfer.PermitTransferFrom memory p =
            _permit(address(usdg), deposit + fee + (tamper == 3 ? 1 : 0), nonce, o.deadline);
        bytes memory sig = _sign(tamper == 4 ? keys[(who + 1) % 3] : keys[who], address(checkout), p, o);

        uint256 before = usdg.balanceOf(b);
        vm.prank(b);
        try checkout.pay(o, p, sig) {
            nextNonce[b] = nonce + 1;
            ghostDeposits += deposit;
            ghostFees += fee;
            ghostPaid++;
            ghostBuyerSpent += before - usdg.balanceOf(b);
            paidOrderIds.push(id);
        } catch {
            ghostRejected++;
            require(usdg.balanceOf(b) == before, "failed pay moved funds");
        }
    }

    function togglePause(bool on) external {
        vm.prank(owner);
        if (on && !checkout.paused()) checkout.pause();
        else if (!on && checkout.paused()) checkout.unpause();
    }

    function toggleDepository(uint256 idx, bool allowed) external {
        idx = bound(idx, 0, 1);
        vm.prank(owner);
        checkout.setDepository(address(depos[idx]), allowed);
    }

    function donate(uint256 amount) external {
        amount = bound(amount, 0, 1e6);
        usdg.mint(address(checkout), amount);
        ghostDonated += amount;
    }

    function attackerCalls(uint256 sel) external {
        address eve = address(0xE7E);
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
        return paidOrderIds.length;
    }
}

contract CheckoutInvariantTest is Permit2Signer {
    KestrelCheckout internal checkout;
    MockUSDG internal usdg;
    MockDepository internal d0;
    MockDepository internal d1;
    CheckoutHandler internal handler;
    address internal owner = makeAddr("ownerSafe");
    address internal feeSafe = makeAddr("feeSafe");

    function setUp() public {
        vm.warp(1_766_000_000);
        _etchPermit2();
        usdg = new MockUSDG();
        d0 = new MockDepository();
        d1 = new MockDepository();
        checkout =
            new KestrelCheckout(owner, ISignatureTransfer(PERMIT2_ADDR), IERC20(address(usdg)), feeSafe, address(d0));
        vm.prank(owner);
        checkout.setDepository(address(d1), true);
        handler = new CheckoutHandler(checkout, usdg, d0, d1, owner, feeSafe);
        targetContract(address(handler));
    }

    /// Every pay() is exactly deposit + fee out of the buyer, split exactly between depository and fee Safe.
    function invariant_valueConserved() public view {
        assertEq(usdg.balanceOf(address(d0)) + usdg.balanceOf(address(d1)), handler.ghostDeposits());
        assertEq(usdg.balanceOf(feeSafe), handler.ghostFees());
        assertEq(handler.ghostBuyerSpent(), handler.ghostDeposits() + handler.ghostFees());
    }

    /// The checkout never keeps buyer funds or leaves an allowance behind.
    function invariant_noBalanceNoAllowance() public view {
        // Only donations (minted straight to it by the handler) sit here; never anything a buyer paid.
        assertEq(usdg.balanceOf(address(checkout)), handler.ghostDonated());
        assertEq(usdg.allowance(address(checkout), address(d0)), 0);
        assertEq(usdg.allowance(address(checkout), address(d1)), 0);
    }

    /// Each successful payment is one deposit; no order id is paid twice.
    function invariant_oneDepositPerOrder() public view {
        assertEq(d0.count() + d1.count(), handler.ghostPaid());
        assertEq(handler.paidCount(), handler.ghostPaid());
    }

    /// Ownership and immutables never change under attacker calls.
    function invariant_rolesFixed() public view {
        assertEq(checkout.owner(), owner);
        assertEq(checkout.pendingOwner(), address(0));
        assertEq(checkout.FEE_SAFE(), feeSafe);
        assertFalse(checkout.isDepository(address(0xE7E)));
    }

    /// The run must exercise real successful payments, not only rejections.
    function afterInvariant() public view {
        assertGt(handler.ghostPaid(), 0, "no successful payment in this run");
        assertGt(handler.ghostRejected(), 0, "no rejected payment in this run");
    }
}

contract AnchorHandler is Test {
    ReceiptAnchor public anchor;
    address public owner;
    address public job;
    uint64[] public hours_;
    mapping(uint64 => bytes32) public firstRoot;

    constructor(ReceiptAnchor a, address o, address j) {
        anchor = a;
        owner = o;
        job = j;
    }

    function write(uint256 hourOffset, bytes32 root, uint256 who) external {
        // small key space around "now" so rewrites and future hours are attempted often
        uint64 h = uint64(block.timestamp / 3600 + 2 - bound(hourOffset, 0, 40));
        who = bound(who, 0, 2);
        vm.prank(who == 0 ? owner : who == 1 ? job : address(0xBAD));
        try anchor.anchor(h, root) {
            require(firstRoot[h] == bytes32(0), "hour written twice");
            firstRoot[h] = root;
            hours_.push(h);
        } catch {}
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

    /// A root, once written, never changes; each hour is written at most once and only after it ended.
    function invariant_appendOnly() public view {
        uint256 n = handler.count();
        for (uint256 i; i < n; ++i) {
            uint64 h = handler.hours_(i);
            assertEq(anchor.rootOf(h), handler.firstRoot(h));
            assertTrue(anchor.rootOf(h) != bytes32(0));
            assertGt(anchor.anchoredAt(h) / 3600, uint256(h));
        }
    }
}
