// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Deploy} from "../script/Deploy.s.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {MockUSDG, MockDepository} from "./utils/Mocks.sol";

/// @dev Exercises the deploy script's guards locally. Nothing is broadcast.
contract DeployTest is Permit2Signer {
    Deploy internal script;
    MockUSDG internal usdg;
    MockDepository internal depo;
    address internal ownerSafe;
    address internal feeSafe;
    address internal job = makeAddr("anchorJob");

    function setUp() public {
        _etchPermit2();
        script = new Deploy();
        usdg = new MockUSDG();
        depo = new MockDepository();
        // Stand-in "Safes": any contract with code.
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

    function test_deploy_local() public {
        (KestrelCheckout c, ReceiptAnchor a) = script.deploy(_cfg());
        assertEq(c.owner(), ownerSafe);
        assertEq(a.owner(), ownerSafe);
        assertEq(a.anchorer(), job);
        assertEq(c.FEE_SAFE(), feeSafe);
        assertTrue(c.isDepository(address(depo)));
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

    function test_testnet_requiresSafesAndCanonicalPermit2() public {
        vm.chainId(46630);
        script.deploy(_cfg());
        address eoa = makeAddr("eoa");
        Deploy.Config memory c = _cfg();
        c.ownerSafe = eoa;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "ownerSafe", eoa));
        script.deploy(c);
        c = _cfg();
        c.feeSafe = eoa;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCodeAt.selector, "feeSafe", eoa));
        script.deploy(c);
        c = _cfg();
        c.permit2 = address(usdg);
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongAddress.selector, "permit2", address(usdg)));
        script.deploy(c);
    }

    function test_mainnet_requiresRealUsdg() public {
        vm.chainId(4663);
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongAddress.selector, "usdg", address(usdg)));
        script.deploy(_cfg());
    }

    function test_verify_catchesMismatch() public {
        (KestrelCheckout k, ReceiptAnchor a) = script.deploy(_cfg());
        string[8] memory what =
            ["checkout owner", "anchor owner", "permit2", "usdg", "fee safe", "depository", "paused", "anchorer"];
        for (uint256 i; i < 8; ++i) {
            Deploy.Config memory bad = _cfg();
            KestrelCheckout kk = k;
            ReceiptAnchor aa = a;
            if (i == 0) kk = new KestrelCheckout(makeAddr("x"), k.PERMIT2(), k.USDG(), feeSafe, address(depo));
            if (i == 1) aa = new ReceiptAnchor(makeAddr("x"), job);
            if (i == 2) bad.permit2 = address(0x1234);
            if (i == 3) bad.usdg = address(0x1234);
            if (i == 4) bad.feeSafe = address(0x1234);
            if (i == 5) bad.depository = address(0x1234);
            if (i == 6) {
                kk = new KestrelCheckout(ownerSafe, k.PERMIT2(), k.USDG(), feeSafe, address(depo));
                vm.prank(ownerSafe);
                kk.pause();
            }
            if (i == 7) bad.anchorer = address(0x1234);
            vm.expectRevert(abi.encodeWithSelector(Deploy.PostDeployCheckFailed.selector, what[i]));
            script.verify(bad, kk, aa);
        }
    }
}
