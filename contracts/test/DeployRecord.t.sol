// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Deploy} from "../script/Deploy.s.sol";
import {VerifyDeploy} from "../script/VerifyDeploy.s.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Permit2Signer} from "./utils/CheckoutBase.sol";
import {MockUSDG, MockDepository} from "./utils/Mocks.sol";
import {LogFedVerifyDeploy} from "./utils/LogFedVerifyDeploy.sol";

/// @dev The deployment record Deploy writes on --broadcast: written with vm.writeJson to a temp file under
/// cache/deployments (fs_permissions in foundry.toml), then read back by VerifyDeploy. Nothing is broadcast here; the
/// broadcast path itself runs on a local anvil in app/scripts/verify-deploy.test.ts.
contract DeployRecordTest is Permit2Signer {
    string internal constant DIR = "cache/deployments";
    string internal constant FIXTURE = "test/fixtures/deployment.example.json";

    Deploy internal script;
    LogFedVerifyDeploy internal verifier;
    Deploy.Config internal cfg;
    KestrelCheckout internal k;
    ReceiptAnchor internal a;

    function setUp() public {
        vm.warp(1_766_160_000);
        vm.roll(100);
        _etchPermit2();
        script = new Deploy();
        verifier = new LogFedVerifyDeploy();
        cfg = Deploy.Config({
            ownerSafe: address(new MockDepository()),
            feeSafe: address(new MockDepository()),
            usdg: address(new MockUSDG()),
            depository: address(new MockDepository()),
            permit2: PERMIT2_ADDR,
            anchorer: makeAddr("anchorJob")
        });
        vm.recordLogs();
        (k, a) = script.deploy(cfg);
        verifier.feed(vm.getRecordedLogs());
        vm.createDir(DIR, true);
    }

    function _write(string memory name) internal returns (string memory path) {
        path = string.concat(DIR, "/", name, ".json");
        if (vm.exists(path)) vm.removeFile(path);
        script.writeDeployment(cfg, k, a, path);
    }

    function test_record_roundTripsThroughVerifyDeploy() public {
        string memory path = _write("record-roundtrip");
        VerifyDeploy.Deployment memory d = verifier.read(path);
        assertEq(d.chainId, block.chainid);
        assertEq(d.checkout, address(k));
        assertEq(d.anchor, address(a));
        assertEq(d.owner, cfg.ownerSafe);
        assertEq(d.feeSafe, cfg.feeSafe);
        assertEq(d.usdg, cfg.usdg);
        assertEq(d.permit2, cfg.permit2);
        assertEq(d.depository, cfg.depository);
        assertEq(d.anchorer, cfg.anchorer);
        assertEq(d.firstHour, a.FIRST_HOUR());
        assertEq(d.deployBlock, block.number);
        // The written record passes the full read-only verification against this (local) chain.
        assertFalse(verifier.check(d));
        vm.removeFile(path);
    }

    function test_record_hasExactlyTheFixtureKeys() public {
        string memory path = _write("record-shape");
        string memory written = vm.readFile(path);
        string memory fixture = vm.readFile(FIXTURE);
        string[] memory want = vm.parseJsonKeys(fixture, "$");
        string[] memory got = vm.parseJsonKeys(written, "$");
        assertEq(got.length, want.length, "key count differs from the fixture");
        for (uint256 i; i < want.length; ++i) {
            assertTrue(vm.keyExistsJson(written, string.concat(".", want[i])), want[i]);
        }
        vm.removeFile(path);
    }

    function test_record_anOverwrittenFieldIsCaught() public {
        // A record whose anchorer differs from the chain fails verification: the file is checked, not trusted.
        cfg.anchorer = makeAddr("someoneElse");
        string memory path = _write("record-wrong-anchorer");
        VerifyDeploy.Deployment memory d = verifier.read(path);
        vm.expectRevert(abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, "anchorer"));
        verifier.check(d);
        vm.removeFile(path);
    }

    function test_deploymentPath_defaultsToAppDeployments() public view {
        if (bytes(vm.envOr("KESTREL_DEPLOYMENT_FILE", string(""))).length != 0) return; // set by the caller's shell
        assertEq(script.deploymentPath(), string.concat("../app/deployments/", vm.toString(block.chainid), ".json"));
    }
}
