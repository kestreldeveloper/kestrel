// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {ChainBlock} from "./ChainBlock.sol";

/// @dev The Safe 1.4.1 views the deploy checks read.
interface ISafeView {
    function getThreshold() external view returns (uint256);
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory array, address next);
}

/// @notice Deploys KestrelCheckout and ReceiptAnchor.
/// Env: KESTREL_OWNER_SAFE, KESTREL_FEE_SAFE, KESTREL_USDG, KESTREL_RELAY_DEPOSITORY,
///      KESTREL_ANCHORER (optional, zero = owner-only anchoring),
///      KESTREL_PERMIT2 (optional, defaults to the canonical Permit2).
/// Refuses any chain other than 4663 (Robinhood Chain), 46630 (its testnet) and 31337 (local anvil).
/// Dry run: forge script script/Deploy.s.sol --rpc-url robinhood   (add --broadcast only with the owner's go)
/// With --broadcast it writes the deployment record that VerifyDeploy reads and the README is generated from:
/// app/deployments/<chainid>.json (or KESTREL_DEPLOYMENT_FILE), shape of test/fixtures/deployment.example.json.
/// `block` is the block the run was simulated on (the transactions land at or after it), in the chain's own numbering
/// (ChainBlock.current(): ArbSys.arbBlockNumber() on 4663 and 46630, where `block.number` is the parent chain's), so
/// VerifyDeploy can replay eth_getLogs from it and the README shows the block the explorer shows. FIRST_HOUR comes from the
/// simulation too: if the transactions land in the next hour, VerifyDeploy fails on "first hour" and the record must
/// be corrected from the chain before it is committed.
///
/// Checks by chain (every fact pinned here was read live with cast; see docs/research/chain-facts.md):
/// - all chains: no zero field; USDG, depository and Permit2 have code; no EIP-7702 delegated EOA (code 0xef0100...)
///   as owner, fee Safe or depository; the owner and fee Safe differ from USDG, Permit2 and the depository.
/// - 4663: USDG and the Relay depository are pinned (address and runtime codehash); Permit2 is canonical; the owner
///   and the fee Safe are each a real Safe: SafeProxy 1.4.1 runtime codehash, singleton (slot 0) is the official
///   Safe 1.4.1 or SafeL2 1.4.1 with its codehash, threshold >= 2, no modules, no guard.
/// - 46630: the same Safe checks with threshold >= 1 (test Safes may be 1-of-1); Permit2 canonical; the depository
///   is not pinned (Relay has no depository at the 4663 address on testnet).
/// - 31337: the Safe checks are skipped (plain test EOAs allowed); every all-chain check still runs.
contract Deploy is Script {
    uint256 internal constant MAINNET = 4663;
    uint256 internal constant TESTNET = 46630;
    uint256 internal constant LOCAL = 31337;
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

    /// @notice Relay depository on 4663 (not a proxy) and its runtime codehash, read with `cast codehash`.
    address public constant MAINNET_RELAY_DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;
    bytes32 public constant MAINNET_RELAY_DEPOSITORY_CODEHASH =
        0xc8b9128d5bc2534ff2b2d7a45fd35a657ec345f5b9ad1d7a05b47b73d1ef4b07; // not-a-key

    /// @notice Official Safe 1.4.1 deployments (identical on 4663 and 46630, listed canonical for both chains in the
    /// safe-deployments registry; codehashes read live with `cast codehash` and equal to the registry's).
    address public constant SAFE_SINGLETON_141 = 0x41675C099F32341bf84BFc5382aF534df5C7461a;
    bytes32 public constant SAFE_SINGLETON_141_CODEHASH =
        0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4; // not-a-key
    address public constant SAFE_L2_SINGLETON_141 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    bytes32 public constant SAFE_L2_SINGLETON_141_CODEHASH =
        0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff; // not-a-key
    address public constant SAFE_PROXY_FACTORY_141 = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    /// @notice Runtime codehash of a SafeProxy made by the 1.4.1 factory (its proxyCreationCode run with eth_call,
    /// and equal to live Safes on 4663).
    bytes32 public constant SAFE_PROXY_141_CODEHASH =
        0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c; // not-a-key
    /// @notice keccak256("guard_manager.guard.address"): Safe 1.4.1 transaction guard slot.
    bytes32 public constant SAFE_GUARD_SLOT = 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8; // not-a-key
    address internal constant SAFE_SENTINEL = address(0x1);

    struct Config {
        address ownerSafe;
        address feeSafe;
        address usdg;
        address depository;
        address permit2;
        address anchorer;
    }

    error UnsupportedChain(uint256 chainId);
    error ZeroConfig(string field);
    error NoCodeAt(string field, address target);
    error WrongAddress(string field, address got);
    error WrongCodehash(string field, address target, bytes32 got);
    error Delegated7702(string field, address target);
    error SameAddress(string field, string other);
    error NotASafe(string field, address target, string why);
    error PostDeployCheckFailed(string what);

    function run() external returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        Config memory c = readConfig();
        checkConfig(c);
        vm.startBroadcast();
        (checkout, anchor) = _deploy(c);
        vm.stopBroadcast();
        verify(c, checkout, anchor);
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) writeDeployment(c, checkout, anchor, deploymentPath());
    }

    /// @notice Where the deployment record goes: KESTREL_DEPLOYMENT_FILE, else ../app/deployments/<chainid>.json
    /// (the same variable and default VerifyDeploy reads).
    function deploymentPath() public view returns (string memory) {
        return
            vm.envOr(
                "KESTREL_DEPLOYMENT_FILE", string.concat("../app/deployments/", vm.toString(block.chainid), ".json")
            );
    }

    /// @notice Write the deployment record {chainId, checkout, anchor, owner, feeSafe, usdg, permit2, depository,
    /// anchorer, firstHour, block} to `path` (needs a read-write fs_permissions entry for its folder).
    function writeDeployment(Config memory c, KestrelCheckout checkout, ReceiptAnchor anchor, string memory path)
        public
    {
        string memory o = "deployment";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "checkout", address(checkout));
        vm.serializeAddress(o, "anchor", address(anchor));
        vm.serializeAddress(o, "owner", c.ownerSafe);
        vm.serializeAddress(o, "feeSafe", c.feeSafe);
        vm.serializeAddress(o, "usdg", c.usdg);
        vm.serializeAddress(o, "permit2", c.permit2);
        vm.serializeAddress(o, "depository", c.depository);
        vm.serializeAddress(o, "anchorer", c.anchorer);
        vm.serializeUint(o, "firstHour", anchor.FIRST_HOUR());
        string memory json = vm.serializeUint(o, "block", ChainBlock.current());
        vm.writeJson(json, path);
    }

    function readConfig() public view returns (Config memory c) {
        c.ownerSafe = vm.envAddress("KESTREL_OWNER_SAFE");
        c.feeSafe = vm.envAddress("KESTREL_FEE_SAFE");
        c.usdg = vm.envAddress("KESTREL_USDG");
        c.depository = vm.envAddress("KESTREL_RELAY_DEPOSITORY");
        c.permit2 = vm.envOr("KESTREL_PERMIT2", CANONICAL_PERMIT2);
        c.anchorer = vm.envOr("KESTREL_ANCHORER", address(0));
    }

    /// @notice All checks that run before anything is deployed (also reused by VerifyDeploy against live state).
    function checkConfig(Config memory c) public view {
        uint256 id = block.chainid;
        if (id != MAINNET && id != TESTNET && id != LOCAL) revert UnsupportedChain(id);
        if (c.ownerSafe == address(0)) revert ZeroConfig("ownerSafe");
        if (c.feeSafe == address(0)) revert ZeroConfig("feeSafe");
        if (c.usdg == address(0)) revert ZeroConfig("usdg");
        if (c.depository == address(0)) revert ZeroConfig("depository");
        if (c.permit2 == address(0)) revert ZeroConfig("permit2");
        _needCode("usdg", c.usdg);
        _needCode("depository", c.depository);
        _needCode("permit2", c.permit2);
        _refuse7702("ownerSafe", c.ownerSafe);
        _refuse7702("feeSafe", c.feeSafe);
        _refuse7702("depository", c.depository);
        _distinct("feeSafe", c.feeSafe, c);
        _distinct("ownerSafe", c.ownerSafe, c);

        if (id == MAINNET) {
            if (c.usdg != MAINNET_USDG) revert WrongAddress("usdg", c.usdg);
            if (c.depository != MAINNET_RELAY_DEPOSITORY) revert WrongAddress("depository", c.depository);
            if (c.depository.codehash != MAINNET_RELAY_DEPOSITORY_CODEHASH) {
                revert WrongCodehash("depository", c.depository, c.depository.codehash);
            }
        }
        if (id != LOCAL) {
            if (c.permit2 != CANONICAL_PERMIT2) revert WrongAddress("permit2", c.permit2);
            uint256 minThreshold = id == MAINNET ? 2 : 1;
            checkSafe("ownerSafe", c.ownerSafe, minThreshold);
            checkSafe("feeSafe", c.feeSafe, minThreshold);
        }
    }

    /// @notice A real Safe 1.4.1, not merely an address with code: official proxy runtime, official singleton,
    /// threshold, no modules (a module bypasses the threshold), no transaction guard.
    function checkSafe(string memory field, address safe, uint256 minThreshold) public view {
        if (safe.code.length == 0) revert NoCodeAt(field, safe);
        if (safe.codehash != SAFE_PROXY_141_CODEHASH) revert NotASafe(field, safe, "proxy codehash");
        address singleton = address(uint160(uint256(vm.load(safe, bytes32(0)))));
        bytes32 want;
        if (singleton == SAFE_SINGLETON_141) want = SAFE_SINGLETON_141_CODEHASH;
        else if (singleton == SAFE_L2_SINGLETON_141) want = SAFE_L2_SINGLETON_141_CODEHASH;
        else revert NotASafe(field, safe, "singleton");
        if (singleton.codehash != want) revert NotASafe(field, safe, "singleton codehash");
        if (ISafeView(safe).getThreshold() < minThreshold) revert NotASafe(field, safe, "threshold");
        (address[] memory modules,) = ISafeView(safe).getModulesPaginated(SAFE_SENTINEL, 1);
        if (modules.length != 0) revert NotASafe(field, safe, "module enabled");
        if (vm.load(safe, SAFE_GUARD_SLOT) != bytes32(0)) revert NotASafe(field, safe, "guard set");
    }

    /// @notice Deploy without broadcasting (tests and fork dry runs).
    function deploy(Config memory c) public returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        checkConfig(c);
        (checkout, anchor) = _deploy(c);
        verify(c, checkout, anchor);
    }

    /// @notice Post-deploy asserts on the (simulated) result: owners, no pending owner, immutables, allowlist,
    /// anchorer, anchor start hour, unpaused. VerifyDeploy repeats these against the live chain.
    function verify(Config memory c, KestrelCheckout checkout, ReceiptAnchor anchor) public view {
        if (checkout.owner() != c.ownerSafe) revert PostDeployCheckFailed("checkout owner");
        if (anchor.owner() != c.ownerSafe) revert PostDeployCheckFailed("anchor owner");
        if (checkout.pendingOwner() != address(0)) revert PostDeployCheckFailed("checkout pending owner");
        if (anchor.pendingOwner() != address(0)) revert PostDeployCheckFailed("anchor pending owner");
        if (address(checkout.PERMIT2()) != c.permit2) revert PostDeployCheckFailed("permit2");
        if (address(checkout.USDG()) != c.usdg) revert PostDeployCheckFailed("usdg");
        if (checkout.FEE_SAFE() != c.feeSafe) revert PostDeployCheckFailed("fee safe");
        if (!checkout.isDepository(c.depository)) revert PostDeployCheckFailed("depository");
        if (checkout.paused()) revert PostDeployCheckFailed("paused");
        if (anchor.anchorer() != c.anchorer) revert PostDeployCheckFailed("anchorer");
        if (anchor.FIRST_HOUR() > block.timestamp / 3600 || anchor.nextHour() != anchor.FIRST_HOUR()) {
            revert PostDeployCheckFailed("anchor first hour");
        }
    }

    function _deploy(Config memory c) internal returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        checkout =
            new KestrelCheckout(c.ownerSafe, ISignatureTransfer(c.permit2), IERC20(c.usdg), c.feeSafe, c.depository);
        anchor = new ReceiptAnchor(c.ownerSafe, c.anchorer);
    }

    function _needCode(string memory field, address a) internal view {
        if (a.code.length == 0) revert NoCodeAt(field, a);
    }

    /// @dev An EIP-7702 delegated EOA has code 0xef0100 || target: it passes a code-size check but is not a contract.
    function _refuse7702(string memory field, address a) internal view {
        bytes memory code = a.code;
        if (code.length >= 3 && code[0] == 0xef && code[1] == 0x01 && code[2] == 0x00) revert Delegated7702(field, a);
    }

    function _distinct(string memory field, address a, Config memory c) internal pure {
        if (a == c.usdg) revert SameAddress(field, "usdg");
        if (a == c.permit2) revert SameAddress(field, "permit2");
        if (a == c.depository) revert SameAddress(field, "depository");
    }
}
