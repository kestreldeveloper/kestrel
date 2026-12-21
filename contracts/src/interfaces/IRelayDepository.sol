// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The one function KestrelCheckout calls on a Relay depository (Robinhood Chain 4663).
/// The depository pulls `amount` of `token` from the caller with transferFrom and credits the deposit to
/// `depositor` under request `id`. Refunds for a failed route go to the depositor, never to the caller.
interface IRelayDepository {
    /// @notice Pull `amount` of `token` from the caller and credit it to `depositor` under request `id`.
    /// @param depositor The account the deposit (and any refund) belongs to.
    /// @param token The ERC-20 token.
    /// @param amount The amount pulled from the caller.
    /// @param id The Relay request id.
    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external;
}
