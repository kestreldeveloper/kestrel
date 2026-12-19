// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";

/// @notice Deploys KestrelCheckout and ReceiptAnchor.
/// Env: KESTREL_OWNER_SAFE, KESTREL_FEE_SAFE, KESTREL_USDG, KESTREL_RELAY_DEPOSITORY,
///      KESTREL_ANCHORER (optional, zero = owner-only anchoring),
///      KESTREL_PERMIT2 (optional, defaults to the canonical Permit2).
/// Refuses any chain other than 4663 (Robinhood Chain), 46630 (its testnet) and 31337 (local anvil).
/// Dry run: forge script script/Deploy.s.sol --rpc-url robinhood   (add --broadcast only with the owner's go)
contract Deploy is Script {
    uint256 internal constant MAINNET = 4663;
    uint256 internal constant TESTNET = 46630;
    uint256 internal constant LOCAL = 31337;
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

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
    error PostDeployCheckFailed(string what);

    function run() external returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        Config memory c = readConfig();
        checkConfig(c);
        vm.startBroadcast();
        (checkout, anchor) = _deploy(c);
        vm.stopBroadcast();
        verify(c, checkout, anchor);
    }

    function readConfig() public view returns (Config memory c) {
        c.ownerSafe = vm.envAddress("KESTREL_OWNER_SAFE");
        c.feeSafe = vm.envAddress("KESTREL_FEE_SAFE");
        c.usdg = vm.envAddress("KESTREL_USDG");
        c.depository = vm.envAddress("KESTREL_RELAY_DEPOSITORY");
        c.permit2 = vm.envOr("KESTREL_PERMIT2", CANONICAL_PERMIT2);
        c.anchorer = vm.envOr("KESTREL_ANCHORER", address(0));
    }

    /// @notice All checks that run before anything is deployed.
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
        if (id != LOCAL) {
            // On a real chain the owner and the fee treasury must be deployed contracts (Safes), never EOAs.
            _needCode("ownerSafe", c.ownerSafe);
            _needCode("feeSafe", c.feeSafe);
            if (c.permit2 != CANONICAL_PERMIT2) revert WrongAddress("permit2", c.permit2);
        }
        if (id == MAINNET && c.usdg != MAINNET_USDG) revert WrongAddress("usdg", c.usdg);
    }

    /// @notice Deploy without broadcasting (tests and fork dry runs).
    function deploy(Config memory c) public returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        checkConfig(c);
        (checkout, anchor) = _deploy(c);
        verify(c, checkout, anchor);
    }

    /// @notice Post-deploy asserts: owners, immutables, allowlist, anchorer, unpaused.
    function verify(Config memory c, KestrelCheckout checkout, ReceiptAnchor anchor) public view {
        if (checkout.owner() != c.ownerSafe) revert PostDeployCheckFailed("checkout owner");
        if (anchor.owner() != c.ownerSafe) revert PostDeployCheckFailed("anchor owner");
        if (address(checkout.PERMIT2()) != c.permit2) revert PostDeployCheckFailed("permit2");
        if (address(checkout.USDG()) != c.usdg) revert PostDeployCheckFailed("usdg");
        if (checkout.FEE_SAFE() != c.feeSafe) revert PostDeployCheckFailed("fee safe");
        if (!checkout.isDepository(c.depository)) revert PostDeployCheckFailed("depository");
        if (checkout.paused()) revert PostDeployCheckFailed("paused");
        if (anchor.anchorer() != c.anchorer) revert PostDeployCheckFailed("anchorer");
    }

    function _deploy(Config memory c) internal returns (KestrelCheckout checkout, ReceiptAnchor anchor) {
        checkout =
            new KestrelCheckout(c.ownerSafe, ISignatureTransfer(c.permit2), IERC20(c.usdg), c.feeSafe, c.depository);
        anchor = new ReceiptAnchor(c.ownerSafe, c.anchorer);
    }

    function _needCode(string memory field, address a) internal view {
        if (a.code.length == 0) revert NoCodeAt(field, a);
    }
}
