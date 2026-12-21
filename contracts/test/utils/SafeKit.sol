// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

interface ISafeSetup {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
}

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
}

/// @dev Builds real Safe 1.4.1 proxies for tests. On a 4663 fork it uses the official SafeProxyFactory and SafeL2
/// singleton already on chain; locally it etches the runtime code read from 4663 (test/fixtures, see VERSIONS.md) at
/// the same addresses and runs the real `setup`. Owners are test addresses from makeAddr only.
abstract contract SafeKit is Test {
    address internal constant SAFE_L2_141 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant SAFE_FACTORY_141 = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address internal constant SENTINEL = address(0x1);
    bytes32 internal constant GUARD_SLOT = keccak256("guard_manager.guard.address");
    uint256 internal saltCounter;

    function _fixture(string memory name) internal view returns (bytes memory) {
        return vm.parseBytes(string.concat("0x", vm.trim(vm.readFile(string.concat("test/fixtures/", name)))));
    }

    /// @dev A Safe with `n` test owners and `threshold`.
    function _makeSafe(string memory label, uint256 n, uint256 threshold) internal returns (address safe) {
        address[] memory owners = new address[](n);
        for (uint256 i; i < n; ++i) {
            owners[i] = makeAddr(string.concat(label, "-owner-", vm.toString(i)));
        }
        bytes memory init = abi.encodeCall(
            ISafeSetup.setup, (owners, threshold, address(0), "", address(0), address(0), 0, payable(address(0)))
        );
        if (SAFE_FACTORY_141.code.length != 0 && SAFE_L2_141.code.length != 0) {
            safe = ISafeProxyFactory(SAFE_FACTORY_141).createProxyWithNonce(SAFE_L2_141, init, ++saltCounter);
        } else {
            if (SAFE_L2_141.code.length == 0) vm.etch(SAFE_L2_141, _fixture("safe-l2-1.4.1.runtime.hex"));
            safe = makeAddr(label);
            vm.etch(safe, _fixture("safe-proxy-1.4.1.runtime.hex"));
            vm.store(safe, bytes32(0), bytes32(uint256(uint160(SAFE_L2_141))));
            (bool ok,) = safe.call(init);
            require(ok, "safe setup failed");
        }
    }

    /// @dev Writes the Safe's module linked list directly (SENTINEL -> module -> SENTINEL; modules mapping is slot 1).
    function _enableModule(address safe, address module) internal {
        vm.store(safe, keccak256(abi.encode(SENTINEL, uint256(1))), bytes32(uint256(uint160(module))));
        vm.store(safe, keccak256(abi.encode(module, uint256(1))), bytes32(uint256(uint160(SENTINEL))));
    }

    function _setGuard(address safe, address guard) internal {
        vm.store(safe, GUARD_SLOT, bytes32(uint256(uint160(guard))));
    }

    function _setSingleton(address safe, address singleton) internal {
        vm.store(safe, bytes32(0), bytes32(uint256(uint160(singleton))));
    }
}
