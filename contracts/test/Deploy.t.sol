// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Deploy} from "../script/Deploy.s.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {SafeKit} from "./utils/SafeKit.sol";
import {MockUSDG, MockDepository} from "./utils/Mocks.sol";

/// @dev Exercises the deploy script's guards locally. Nothing is broadcast. Mainnet/testnet paths use real Safe 1.4.1
/// runtime code (fixtures read from 4663) so the Safe checks run against the real contracts.
contract DeployTest is Permit2Signer, SafeKit {
    Deploy internal script;
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal ownerSafe;
    address internal feeSafe;
    address internal job = makeAddr("anchorJob");

    address internal constant MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

    function setUp() public {
        _etchPermit2();
        script = new Deploy();
        usdg = new MockUSDG();
        depo = new MockDepository();
        // Local (31337) stand-ins: any address is accepted for the Safes there.
        ownerSafe = address(new MockDepository());
        feeSafe = address(new MockDepository());
    }

    function _cfg() internal view returns (Deploy.Config memory) {
        return Deploy.Config({
            ownerSafe: ownerSafe,
            feeSafe: feeSafe,
            usdg: address(usdg),
            depository: address(depo),
            permit2: PERMIT2_ADDR,
            anchorer: job
        });
    }

    /// @dev Local copy of the 4663 world: real USDG address (mock code), the real Relay depository runtime at its
    /// pinned address, and two real 2-of-3 Safes.
    function _mainnetCfg() internal returns (Deploy.Config memory c) {
        vm.chainId(4663);
        vm.etch(MAINNET_USDG, address(usdg).code);
        vm.etch(script.MAINNET_RELAY_DEPOSITORY(), _fixture("relay-depository.runtime.hex"));
        c = Deploy.Config({
            ownerSafe: _makeSafe("owner", 3, 2),
            feeSafe: _makeSafe("fee", 3, 2),
            usdg: MAINNET_USDG,
            depository: script.MAINNET_RELAY_DEPOSITORY(),
            permit2: PERMIT2_ADDR,
            anchorer: job
        });
    }

    function test_deploy_local() public {
        (KestrelCheckout c, ReceiptAnchor a) = script.deploy(_cfg());
        assertEq(c.owner(), ownerSafe);
        assertEq(a.owner(), ownerSafe);
        assertEq(a.anchorer(), job);
        assertEq(c.FEE_SAFE(), feeSafe);
        assertTrue(c.isDepository(address(depo)));
        assertEq(a.FIRST_HOUR(), block.timestamp / 3600);
    }

    function test_deploy_localAllowsEoaSafes() public {
        Deploy.Config memory c = _cfg();
        c.ownerSafe = makeAddr("eoaOwner");
        c.feeSafe = makeAddr("eoaFee");
        script.deploy(c);
    }

    function test_run_readsEnv() public {
        vm.setEnv("KESTREL_OWNER_SAFE", vm.toString(ownerSafe));
        vm.setEnv("KESTREL_FEE_SAFE", vm.toString(feeSafe));
        vm.setEnv("KESTREL_USDG", vm.toString(address(usdg)));
        vm.setEnv("KESTREL_RELAY_DEPOSITORY", vm.toString(address(depo)));
        Deploy.Config memory c = script.readConfig();
        assertEq(c.permit2, PERMIT2_ADDR); // default
        assertEq(c.anchorer, address(0)); // default
        (KestrelCheckout k, ReceiptAnchor a) = script.run();
        assertEq(k.owner(), ownerSafe);
        assertEq(a.owner(), ownerSafe);
    }

    function test_refusesOtherChains() public {
        uint256[4] memory ids = [uint256(1), 8453, 42161, 4664];
        for (uint256 i; i < ids.length; ++i) {
            vm.chainId(ids[i]);
            vm.expectRevert(abi.encodeWithSelector(Deploy.UnsupportedChain.selector, ids[i]));
            script.deploy(_cfg());
        }
    }

    function test_refusesZeroFields() public {
        string[5] memory names = ["ownerSafe", "feeSafe", "usdg", "depository", "permit2"];
        for (uint256 i; i < 5; ++i) {
            Deploy.Config memory c = _cfg();
            if (i == 0) c.ownerSafe = address(0);
            if (i == 1) c.feeSafe = address(0);
            if (i == 2) c.usdg = address(0);
            if (i == 3) c.depository = address(0);
            if (i == 4) c.permit2 = address(0);
            vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroConfig.selector, names[i]));
            script.deploy(c);
        }
    }

    function test_refusesNoCode() public {
        address eoa = makeAddr("eoa");
        Deploy.Config memory c = _cfg();
        c.usdg = eoa;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "usdg", eoa));
        script.deploy(c);
        c = _cfg();
        c.depository = eoa;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "depository", eoa));
        script.deploy(c);
        c = _cfg();
        c.permit2 = eoa;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "permit2", eoa));
        script.deploy(c);
    }

    /// 7702 delegated EOAs and fee/owner collisions are refused on every chain, local included.
    function test_refuses7702AndCollisions_everyChain() public {
        address delegated = makeAddr("delegatedEoa");
        vm.etch(delegated, abi.encodePacked(hex"ef0100", address(0xdead)));
        Deploy.Config memory c = _cfg();
        c.ownerSafe = delegated;
        vm.expectRevert(abi.encodeWithSelector(Deploy.Delegated7702.selector, "ownerSafe", delegated));
        script.deploy(c);
        c = _cfg();
        c.feeSafe = delegated;
        vm.expectRevert(abi.encodeWithSelector(Deploy.Delegated7702.selector, "feeSafe", delegated));
        script.deploy(c);
        c = _cfg();
        c.depository = delegated;
        vm.expectRevert(abi.encodeWithSelector(Deploy.Delegated7702.selector, "depository", delegated));
        script.deploy(c);

        string[3] memory others = ["usdg", "permit2", "depository"];
        for (uint256 i; i < 3; ++i) {
            address target = i == 0 ? address(usdg) : i == 1 ? PERMIT2_ADDR : address(depo);
            c = _cfg();
            c.feeSafe = target;
            vm.expectRevert(abi.encodeWithSelector(Deploy.SameAddress.selector, "feeSafe", others[i]));
            script.deploy(c);
            c = _cfg();
            c.ownerSafe = target;
            vm.expectRevert(abi.encodeWithSelector(Deploy.SameAddress.selector, "ownerSafe", others[i]));
            script.deploy(c);
        }
    }

    function test_testnet_requiresSafesAndCanonicalPermit2() public {
        vm.chainId(46630);
        Deploy.Config memory good = _cfg();
        good.ownerSafe = _makeSafe("tOwner", 1, 1); // testnet: 1-of-1 allowed
        good.feeSafe = _makeSafe("tFee", 1, 1);
        script.deploy(good);

        address eoa = makeAddr("eoa");
        Deploy.Config memory c = _cfg();
        c.ownerSafe = eoa;
        c.feeSafe = good.feeSafe;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "ownerSafe", eoa));
        script.deploy(c);
        c = _cfg();
        c.ownerSafe = good.ownerSafe;
        c.feeSafe = address(new MockDepository()); // code, but not a Safe
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "feeSafe", c.feeSafe, "proxy codehash"));
        script.deploy(c);
        c = _cfg();
        c.ownerSafe = good.ownerSafe;
        c.feeSafe = good.feeSafe;
        c.permit2 = address(new MockDepository());
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongAddress.selector, "permit2", c.permit2));
        script.deploy(c);
    }

    function test_mainnet_requiresRealUsdg() public {
        vm.chainId(4663);
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongAddress.selector, "usdg", address(usdg)));
        script.deploy(_cfg());
    }

    function test_mainnet_acceptsRealSafesAndPinnedDepository() public {
        Deploy.Config memory c = _mainnetCfg();
        (KestrelCheckout k, ReceiptAnchor a) = script.deploy(c);
        assertEq(k.owner(), c.ownerSafe);
        assertEq(a.owner(), c.ownerSafe);
        assertTrue(k.isDepository(script.MAINNET_RELAY_DEPOSITORY()));
    }

    function test_mainnet_pinsDepository() public {
        Deploy.Config memory c = _mainnetCfg();
        address pinned = c.depository;
        c.depository = address(depo); // any other contract
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongAddress.selector, "depository", address(depo)));
        script.checkConfig(c);
        c.depository = pinned;
        // right address, wrong code
        vm.etch(c.depository, address(depo).code);
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.WrongCodehash.selector, "depository", c.depository, c.depository.codehash)
        );
        script.checkConfig(c);
    }

    function test_mainnet_safeChecks() public {
        Deploy.Config memory c = _mainnetCfg();
        address o = c.ownerSafe;

        // threshold 1
        address weak = _makeSafe("weak", 3, 1);
        c.ownerSafe = weak;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", weak, "threshold"));
        script.checkConfig(c);

        // module enabled (bypasses the threshold)
        c.ownerSafe = o;
        _enableModule(o, makeAddr("module"));
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", o, "module enabled"));
        script.checkConfig(c);
        _enableModule(o, SENTINEL); // restore: SENTINEL -> SENTINEL is the empty list
        script.checkConfig(c);

        // guard set
        _setGuard(c.feeSafe, makeAddr("guard"));
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "feeSafe", c.feeSafe, "guard set"));
        script.checkConfig(c);
        _setGuard(c.feeSafe, address(0));

        // unofficial singleton behind an official proxy
        _setSingleton(o, address(depo));
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", o, "singleton"));
        script.checkConfig(c);
        _setSingleton(o, SAFE_L2_141);

        // official singleton address with different code
        bytes memory real = SAFE_L2_141.code;
        vm.etch(SAFE_L2_141, address(depo).code);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", o, "singleton codehash"));
        script.checkConfig(c);
        vm.etch(SAFE_L2_141, real);

        // a contract that is not a SafeProxy, and a plain EOA
        c.ownerSafe = address(new MockDepository());
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotASafe.selector, "ownerSafe", c.ownerSafe, "proxy codehash"));
        script.checkConfig(c);
        c.ownerSafe = makeAddr("plainEoa");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "ownerSafe", c.ownerSafe));
        script.checkConfig(c);

        c.ownerSafe = o;
        script.checkConfig(c);
    }

    function test_verify_catchesMismatch() public {
        (KestrelCheckout k, ReceiptAnchor a) = script.deploy(_cfg());
        string[11] memory what = [
            "checkout owner",
            "anchor owner",
            "checkout pending owner",
            "anchor pending owner",
            "permit2",
            "usdg",
            "fee safe",
            "depository",
            "paused",
            "anchorer",
            "anchor first hour"
        ];
        for (uint256 i; i < 11; ++i) {
            Deploy.Config memory bad = _cfg();
            KestrelCheckout kk = k;
            ReceiptAnchor aa = a;
            if (i == 0) kk = new KestrelCheckout(makeAddr("x"), k.PERMIT2(), k.USDG(), feeSafe, address(depo));
            if (i == 1) aa = new ReceiptAnchor(makeAddr("x"), job);
            if (i == 2) {
                kk = new KestrelCheckout(ownerSafe, k.PERMIT2(), k.USDG(), feeSafe, address(depo));
                vm.prank(ownerSafe);
                kk.transferOwnership(makeAddr("next"));
            }
            if (i == 3) {
                aa = new ReceiptAnchor(ownerSafe, job);
                vm.prank(ownerSafe);
                aa.transferOwnership(makeAddr("next"));
            }
            if (i == 4) bad.permit2 = address(0x1234);
            if (i == 5) bad.usdg = address(0x1234);
            if (i == 6) bad.feeSafe = address(0x1234);
            if (i == 7) bad.depository = address(0x1234);
            if (i == 8) {
                kk = new KestrelCheckout(ownerSafe, k.PERMIT2(), k.USDG(), feeSafe, address(depo));
                vm.prank(ownerSafe);
                kk.pause();
            }
            if (i == 9) bad.anchorer = address(0x1234);
            if (i == 10) {
                aa = new ReceiptAnchor(ownerSafe, job);
                vm.warp(block.timestamp + 3600);
                uint64 h = aa.FIRST_HOUR();
                vm.prank(ownerSafe);
                aa.anchor(h, bytes32(0)); // nextHour moved on: not a fresh anchor
            }
            vm.expectRevert(abi.encodeWithSelector(Deploy.PostDeployCheckFailed.selector, what[i]));
            script.verify(bad, kk, aa);
        }
    }
}
