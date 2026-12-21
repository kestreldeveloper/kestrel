// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {VerifyDeploy} from "../script/VerifyDeploy.s.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {SafeKit} from "./utils/SafeKit.sol";
import {LogFedVerifyDeploy} from "./utils/LogFedVerifyDeploy.sol";
import {ChainBlock} from "../script/ChainBlock.sol";

/// @dev Runs against real Robinhood Chain 4663 state, forked at the latest block (the public RPC keeps only about
/// ten minutes of state, so never pin an old block). Set ROBINHOOD_RPC_URL to run; skipped otherwise.
/// Nothing is broadcast; the buyer is a test key from makeAddrAndKey and its USDG balance is dealt on the fork.
contract ForkTest is Permit2Signer, SafeKit {
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant RELAY_DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;

    bool internal live;
    KestrelCheckout internal checkout;
    ReceiptAnchor internal anchor;
    Deploy internal script;
    /// @dev The deploy is simulated on the fork, so its logs are not on the RPC: the verifier gets the recorded ones.
    LogFedVerifyDeploy internal fedVerifier;
    address internal ownerSafe;
    address internal feeSafe;
    address internal buyer;
    uint256 internal buyerKey;

    uint256 internal constant DEPOSIT = 50_040_000;
    uint256 internal constant FEE = 1_500_000;

    modifier onlyFork() {
        if (!live) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("ROBINHOOD_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        live = true;
        require(block.chainid == 4663, "not Robinhood Chain mainnet");
        // Two real 2-of-3 Safes made by the official Safe 1.4.1 factory on the fork (test owners only): the deploy
        // script requires real Safes on 4663.
        ownerSafe = _makeSafe("forkOwner", 3, 2);
        feeSafe = _makeSafe("forkFee", 3, 2);
        script = new Deploy();
        fedVerifier = new LogFedVerifyDeploy();
        vm.recordLogs();
        (checkout, anchor) = script.deploy(_cfg());
        fedVerifier.feed(vm.getRecordedLogs());
        (buyer, buyerKey) = makeAddrAndKey("forkBuyer");
        deal(USDG, buyer, 1_000e6);
        assertEq(IERC20(USDG).balanceOf(buyer), 1_000e6);
    }

    function _cfg() internal view returns (Deploy.Config memory) {
        return Deploy.Config({
            ownerSafe: ownerSafe,
            feeSafe: feeSafe,
            usdg: USDG,
            depository: RELAY_DEPOSITORY,
            permit2: PERMIT2_ADDR,
            anchorer: address(0)
        });
    }

    function _order(bytes32 id) internal view returns (KestrelCheckout.Order memory) {
        return KestrelCheckout.Order({
            orderId: id,
            relayRequestId: keccak256(abi.encode("kestrel-fork-relay", id, block.timestamp)),
            payer: buyer,
            depository: RELAY_DEPOSITORY,
            depositAmount: DEPOSIT,
            feeAmount: FEE,
            feeSafe: feeSafe,
            deadline: block.timestamp + 15 minutes
        });
    }

    function _countLogsFrom(Vm.Log[] memory logs, address emitter) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == emitter) n++;
        }
    }

    function test_fork_realAddresses() public onlyFork {
        assertGt(PERMIT2_ADDR.code.length, 0);
        assertGt(RELAY_DEPOSITORY.code.length, 0);
        assertEq(IERC20Metadata(USDG).decimals(), 6);
        assertEq(IERC20Metadata(USDG).symbol(), "USDG");
        assertEq(checkout.owner(), ownerSafe);
        assertTrue(checkout.isDepository(RELAY_DEPOSITORY));
    }

    function test_fork_pay_permit2_intoRealDepository() public onlyFork {
        IERC20 usdg = IERC20(USDG);
        vm.prank(buyer);
        usdg.approve(PERMIT2_ADDR, type(uint256).max);

        KestrelCheckout.Order memory o = _order(bytes32("fork-permit2"));
        ISignatureTransfer.PermitTransferFrom memory p = _permit(USDG, DEPOSIT + FEE, 0, o.deadline);
        bytes memory sig = _sign(buyerKey, address(checkout), p, o);

        uint256 depoBefore = usdg.balanceOf(RELAY_DEPOSITORY);
        vm.recordLogs();
        vm.prank(buyer);
        bytes32 h = checkout.pay(o, p, sig);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(h, _orderHash(o));
        assertEq(usdg.balanceOf(buyer), 1_000e6 - DEPOSIT - FEE);
        assertEq(usdg.balanceOf(RELAY_DEPOSITORY), depoBefore + DEPOSIT);
        assertEq(usdg.balanceOf(feeSafe), FEE);
        assertEq(usdg.balanceOf(address(checkout)), 0);
        assertEq(usdg.allowance(address(checkout), RELAY_DEPOSITORY), 0);
        assertGt(_countLogsFrom(logs, RELAY_DEPOSITORY), 0, "depository emitted no deposit event");
        assertEq(_countLogsFrom(logs, address(checkout)), 1);
        // The deposit event names the request id: it appears in the depository's log data or topics.
        bool found;
        bool depositorFound;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != RELAY_DEPOSITORY) continue;
            for (uint256 t; t < logs[i].topics.length; ++t) {
                if (logs[i].topics[t] == o.relayRequestId) found = true;
                if (logs[i].topics[t] == bytes32(uint256(uint160(buyer)))) depositorFound = true;
            }
            bytes memory d = logs[i].data;
            for (uint256 off; off + 32 <= d.length; off += 32) {
                bytes32 w;
                assembly {
                    w := mload(add(add(d, 32), off))
                }
                if (w == o.relayRequestId) found = true;
                if (w == bytes32(uint256(uint160(buyer)))) depositorFound = true;
            }
        }
        assertTrue(found, "relay request id not in the depository event");
        assertTrue(depositorFound, "buyer (depositor) not in the depository event");

        // Replay of the same signed payload is refused.
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(KestrelCheckout.OrderAlreadyPaid.selector, o.orderId));
        checkout.pay(o, p, sig);
    }

    function test_fork_payWithPermit_realUsdgPermit() public onlyFork {
        IERC20 usdg = IERC20(USDG);
        KestrelCheckout.Order memory o = _order(bytes32("fork-2612"));
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                buyer,
                address(checkout),
                DEPOSIT + FEE,
                IERC20Permit(USDG).nonces(buyer),
                o.deadline
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            buyerKey, keccak256(abi.encodePacked("\x19\x01", IERC20Permit(USDG).DOMAIN_SEPARATOR(), structHash))
        );
        uint256 depoBefore = usdg.balanceOf(RELAY_DEPOSITORY);
        vm.prank(buyer);
        checkout.payWithPermit(o, o.deadline, v, r, s);
        assertEq(IERC20Permit(USDG).nonces(buyer), 1, "USDG permit was not consumed");
        assertEq(usdg.balanceOf(RELAY_DEPOSITORY), depoBefore + DEPOSIT);
        assertEq(usdg.balanceOf(feeSafe), FEE);
        assertEq(usdg.balanceOf(address(checkout)), 0);
        assertEq(usdg.allowance(buyer, address(checkout)), 0);
        assertEq(usdg.allowance(address(checkout), RELAY_DEPOSITORY), 0);
    }

    function test_fork_deployScript_guards() public onlyFork {
        Deploy.Config memory c = _cfg();
        c.usdg = 0x7E955252E15c84f5768B83c41a71F9eba181802F; // the testnet USDG address is refused on 4663
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "usdg", c.usdg));
        script.deploy(c);
        c = _cfg();
        c.ownerSafe = makeAddr("eoaOwner");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "ownerSafe", c.ownerSafe));
        script.deploy(c);
    }

    /// VerifyDeploy on real 4663 state: pinned USDG and depository, real Safes, live codehash against the artifact.
    function test_fork_verifyDeploy() public onlyFork {
        VerifyDeploy v = fedVerifier;
        VerifyDeploy.Deployment memory d = VerifyDeploy.Deployment({
            chainId: 4663,
            checkout: address(checkout),
            anchor: address(anchor),
            owner: ownerSafe,
            feeSafe: feeSafe,
            usdg: USDG,
            permit2: PERMIT2_ADDR,
            depository: RELAY_DEPOSITORY,
            anchorer: address(0),
            firstHour: anchor.FIRST_HOUR(),
            deployBlock: ChainBlock.current()
        });
        assertFalse(v.check(d));
        // A module enabled on the owner Safe after deploy is caught on the next verification.
        _enableModule(ownerSafe, makeAddr("lateModule"));
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", ownerSafe, "module enabled"));
        v.check(d);
    }

    function test_fork_anchor() public onlyFork {
        uint64 h = anchor.FIRST_HOUR();
        assertEq(h, uint64(block.timestamp / 3600));
        vm.warp((uint256(h) + 1) * 3600);
        vm.prank(ownerSafe);
        anchor.anchor(h, keccak256("fork-root"));
        assertEq(anchor.rootOf(h), keccak256("fork-root"));
        assertEq(anchor.nextHour(), h + 1);
    }
}
