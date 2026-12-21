// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Deploy} from "./Deploy.s.sol";

/// @notice Read-only check of a REAL deployment against the LIVE chain (never the simulated state of the deploy
/// run). Reads app/deployments/<chainid>.json (or KESTREL_DEPLOYMENT_FILE) with the shape
///   {chainId, checkout, anchor, owner, feeSafe, usdg, permit2, depository, anchorer, firstHour, block}
/// and checks: chain id, code present, runtime codehash equals this build's artifact (immutable slots masked, so build
/// with the same foundry.toml: bytecode_hash = "none" makes this exact), owners and pending owners, every immutable,
/// the depository allowlist, unpaused, the anchorer and the anchor start hour; then reruns Deploy.checkConfig on live
/// state (on 4663: the pinned USDG and Relay depository, and the real-Safe checks on the owner and fee Safe).
/// Ownership: passes with owner == expected Safe and pendingOwner == 0, or (before the Safe accepts) with
/// pendingOwner == expected Safe, which is reported as PENDING. Anything else fails.
/// Run: forge script script/VerifyDeploy.s.sol --rpc-url robinhood   (no --broadcast; it sends nothing)
contract VerifyDeploy is Script {
    struct Deployment {
        uint256 chainId;
        address checkout;
        address anchor;
        address owner;
        address feeSafe;
        address usdg;
        address permit2;
        address depository;
        address anchorer;
        uint64 firstHour;
        uint256 deployBlock;
    }

    struct ImmutableRef {
        uint256 length;
        uint256 start;
    }

    error VerifyFailed(string what);

    function run() external returns (bool ownershipPending) {
        string memory path = vm.envOr(
            "KESTREL_DEPLOYMENT_FILE", string.concat("../app/deployments/", vm.toString(block.chainid), ".json")
        );
        Deployment memory d = read(path);
        ownershipPending = check(d);
        console.log(ownershipPending ? "VerifyDeploy: OK, ownership PENDING acceptance" : "VerifyDeploy: OK");
    }

    function read(string memory path) public view returns (Deployment memory d) {
        string memory j = vm.readFile(path);
        d.chainId = vm.parseJsonUint(j, ".chainId");
        d.checkout = vm.parseJsonAddress(j, ".checkout");
        d.anchor = vm.parseJsonAddress(j, ".anchor");
        d.owner = vm.parseJsonAddress(j, ".owner");
        d.feeSafe = vm.parseJsonAddress(j, ".feeSafe");
        d.usdg = vm.parseJsonAddress(j, ".usdg");
        d.permit2 = vm.parseJsonAddress(j, ".permit2");
        d.depository = vm.parseJsonAddress(j, ".depository");
        d.anchorer = vm.parseJsonAddress(j, ".anchorer");
        d.firstHour = uint64(vm.parseJsonUint(j, ".firstHour"));
        d.deployBlock = vm.parseJsonUint(j, ".block");
    }

    /// @return ownershipPending True when either contract still waits for the Safe to accept ownership.
    function check(Deployment memory d) public returns (bool ownershipPending) {
        if (block.chainid != d.chainId) revert VerifyFailed("chain id");
        if (d.deployBlock > block.number) revert VerifyFailed("deploy block in the future");
        if (d.checkout.code.length == 0) revert VerifyFailed("checkout has no code");
        if (d.anchor.code.length == 0) revert VerifyFailed("anchor has no code");
        if (_maskedCodehash(d.checkout, "KestrelCheckout") != _artifactCodehash("KestrelCheckout")) {
            revert VerifyFailed("checkout codehash");
        }
        if (_maskedCodehash(d.anchor, "ReceiptAnchor") != _artifactCodehash("ReceiptAnchor")) {
            revert VerifyFailed("anchor codehash");
        }

        KestrelCheckout k = KestrelCheckout(d.checkout);
        ReceiptAnchor a = ReceiptAnchor(d.anchor);
        bool kPending = _owner(k.owner(), k.pendingOwner(), d.owner, "checkout");
        bool aPending = _owner(a.owner(), a.pendingOwner(), d.owner, "anchor");
        ownershipPending = kPending || aPending;

        if (address(k.PERMIT2()) != d.permit2) revert VerifyFailed("permit2");
        if (address(k.USDG()) != d.usdg) revert VerifyFailed("usdg");
        if (k.FEE_SAFE() != d.feeSafe) revert VerifyFailed("fee safe");
        if (!k.isDepository(d.depository)) revert VerifyFailed("depository not allowlisted");
        if (k.paused()) revert VerifyFailed("paused");
        if (a.anchorer() != d.anchorer) revert VerifyFailed("anchorer");
        if (a.FIRST_HOUR() != d.firstHour) revert VerifyFailed("first hour");
        if (a.nextHour() < d.firstHour) revert VerifyFailed("next hour");

        // Same pre-deploy rules, now on live state (Safe facts can change after deploy: modules, guard, threshold).
        Deploy rules = new Deploy();
        rules.checkConfig(
            Deploy.Config({
                ownerSafe: d.owner,
                feeSafe: d.feeSafe,
                usdg: d.usdg,
                depository: d.depository,
                permit2: d.permit2,
                anchorer: d.anchorer
            })
        );
    }

    function _owner(address current, address pending, address expected, string memory which)
        internal
        pure
        returns (bool isPending)
    {
        if (current == expected) {
            if (pending != address(0)) revert VerifyFailed(string.concat(which, " pending owner"));
            return false;
        }
        if (pending == expected) return true;
        revert VerifyFailed(string.concat(which, " owner"));
    }

    /// @dev keccak of the build artifact's runtime code (immutables are zero there).
    function _artifactCodehash(string memory name) internal view returns (bytes32) {
        return keccak256(vm.getDeployedCode(string.concat(name, ".sol:", name)));
    }

    /// @dev keccak of the live runtime code with every immutable slot zeroed, using the artifact's immutable map.
    function _maskedCodehash(address target, string memory name) internal view returns (bytes32) {
        bytes memory code = target.code;
        string memory art = vm.readFile(string.concat("out/", name, ".sol/", name, ".json"));
        string memory base = ".deployedBytecode.immutableReferences";
        string[] memory ids = vm.parseJsonKeys(art, base);
        for (uint256 i; i < ids.length; ++i) {
            ImmutableRef[] memory refs =
                abi.decode(vm.parseJson(art, string.concat(base, ".", ids[i])), (ImmutableRef[]));
            for (uint256 r; r < refs.length; ++r) {
                if (refs[r].start + refs[r].length > code.length) return bytes32(0);
                for (uint256 b; b < refs[r].length; ++b) {
                    code[refs[r].start + b] = 0;
                }
            }
        }
        return keccak256(code);
    }
}
