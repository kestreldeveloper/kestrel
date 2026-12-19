// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The one function KestrelCheckout calls on a Relay depository (Robinhood Chain 4663).
/// The depository pulls `amount` of `token` from the caller with transferFrom and credits the deposit to
/// `depositor` under request `id`. Refunds for a failed route go to the depositor, never to the caller.
interface IRelayDepository {
    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external;
}
