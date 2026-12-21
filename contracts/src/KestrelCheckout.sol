// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {IRelayDepository} from "./interfaces/IRelayDepository.sol";

/// @title KestrelCheckout
/// @notice Wallet-buyer checkout on Robinhood Chain. The buyer signs ONE Permit2 PermitWitnessTransferFrom whose
/// witness is the order hash (pay), or USDG's own EIP-2612 permit (payWithPermit). In one transaction this contract
/// pulls exactly deposit + fee in USDG from the buyer, approves an allowlisted Relay depository for exactly the
/// deposit, calls depositErc20 with depositor = buyer and id = the Relay request id, sends the fee to the immutable
/// fee Safe, and emits CheckoutReceipt. Passkey smart accounts pay with their own batch and end it with
/// recordReceipt, which only emits the same CheckoutReceipt event.
/// @dev Buyer funds never rest in this contract between transactions: every pay() ends with the contract's USDG
/// balance and every depository allowance exactly where they started. The owner (a Safe) can pause new checkouts and
/// edit the depository allowlist; no owner function can move a buyer's tokens or redirect the fee.
contract KestrelCheckout is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice What the buyer signs (as the Permit2 witness). `payer` must be msg.sender; `feeSafe` must equal
    /// FEE_SAFE. Field order is part of the signed type: off-chain order builders depend on it.
    struct Order {
        bytes32 orderId;
        bytes32 relayRequestId;
        address payer;
        address depository;
        uint256 depositAmount;
        uint256 feeAmount;
        address feeSafe;
        uint256 deadline;
    }

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(bytes32 orderId,bytes32 relayRequestId,address payer,address depository,uint256 depositAmount,uint256 feeAmount,address feeSafe,uint256 deadline)"
    );

    /// @notice Permit2 witness type string: everything after "...,uint256 deadline," in the full Permit2 type.
    /// Referenced struct types follow in alphabetical order (Order before TokenPermissions), as EIP-712 requires.
    string public constant WITNESS_TYPE_STRING =
        "Order witness)Order(bytes32 orderId,bytes32 relayRequestId,address payer,address depository,uint256 depositAmount,uint256 feeAmount,address feeSafe,uint256 deadline)TokenPermissions(address token,uint256 amount)";

    /// @notice The canonical Permit2 contract that pay() pulls USDG through.
    ISignatureTransfer public immutable PERMIT2;
    /// @notice The only token this checkout moves.
    IERC20 public immutable USDG;
    /// @notice The fee Safe: the only destination of the fee and of rescue(). Fixed at deploy.
    address public immutable FEE_SAFE;

    /// @notice Relay depositories a checkout may pay into (owner-managed allowlist; see setDepository).
    mapping(address depository => bool allowed) public isDepository;
    /// @dev Used ids are keyed by keccak256(abi.encode(payer, id)): an id is only ever used up by its own payer, so a
    /// stranger who learns a buyer's order id or Relay request id cannot spend it first.
    mapping(bytes32 payerOrderKey => bool used) internal _orderPaid;
    mapping(bytes32 payerRelayKey => bool used) internal _relayIdUsed;

    /// @notice One per checkout. From pay/payWithPermit `payer` is the buyer whose USDG moved; from recordReceipt it
    /// is whoever called (a self-reported receipt: match it against the USDG Transfer logs before trusting it).
    event CheckoutReceipt(
        bytes32 indexed orderHash, bytes32 indexed relayRequestId, address indexed payer, uint256 amountIn, uint256 fee
    );
    event DepositoryUpdated(address indexed depository, bool allowed);
    event Rescued(address indexed token, uint256 amount);

    error ZeroAddress();
    error NoCode(address target);
    error DeadlinePassed();
    error DepositoryNotAllowed(address depository);
    error ZeroAmount();
    error ZeroId();
    error WrongFeeSafe();
    error WrongToken();
    error WrongPermitAmount();
    error NotPayer(address payer, address caller);
    error OrderAlreadyPaid(bytes32 orderId);
    error RelayIdAlreadyUsed(bytes32 relayRequestId);
    error UnexpectedBalance();
    error AllowanceLeft();
    error RenounceDisabled();

    /// @param owner_ The owner (the owner Safe; Deploy.s.sol never uses an interim owner).
    /// @param permit2_ The canonical Permit2 (must have code).
    /// @param usdg_ USDG (must have code).
    /// @param feeSafe_ The fee Safe (non-zero, immutable).
    /// @param depository_ The first allowlisted Relay depository (zero for none).
    constructor(address owner_, ISignatureTransfer permit2_, IERC20 usdg_, address feeSafe_, address depository_)
        Ownable(owner_)
    {
        if (feeSafe_ == address(0)) revert ZeroAddress();
        if (address(permit2_).code.length == 0) revert NoCode(address(permit2_));
        if (address(usdg_).code.length == 0) revert NoCode(address(usdg_));
        PERMIT2 = permit2_;
        USDG = usdg_;
        FEE_SAFE = feeSafe_;
        if (depository_ != address(0)) _setDepository(depository_, true);
    }

    // ---------------------------------------------------------------- buyer

    /// @notice Pay an order with a Permit2 witness signature. msg.sender is the buyer and must equal order.payer: the
    /// Permit2 owner and the Relay depositor.
    /// @param order The signed order (witness).
    /// @param permit Permit2 permit for USDG, amount exactly depositAmount + feeAmount, spender = this contract.
    /// @param signature The buyer's Permit2 PermitWitnessTransferFrom signature.
    /// @return orderHash The EIP-712 struct hash of `order` (the Permit2 witness).
    function pay(Order calldata order, ISignatureTransfer.PermitTransferFrom calldata permit, bytes calldata signature)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 orderHash)
    {
        uint256 total = _checkAndMark(order);
        if (permit.permitted.token != address(USDG)) revert WrongToken();
        if (permit.permitted.amount != total) revert WrongPermitAmount();
        orderHash = hashOrder(order);

        uint256 balanceBefore = USDG.balanceOf(address(this));
        PERMIT2.permitWitnessTransferFrom(
            permit,
            ISignatureTransfer.SignatureTransferDetails({to: address(this), requestedAmount: total}),
            msg.sender,
            orderHash,
            WITNESS_TYPE_STRING,
            signature
        );
        _settle(order, orderHash, total, balanceBefore);
    }

    /// @notice Pay an order with USDG's own EIP-2612 permit (spender = this contract, value = deposit + fee).
    /// The order is not inside the permit signature; it is authorised by the buyer sending this transaction
    /// (order.payer must equal msg.sender, the only account whose funds can move). If the permit was already used (for
    /// example a third party submitted it first), an existing allowance of at least deposit + fee is used instead.
    /// @param order The order; order.payer must be msg.sender.
    /// @param permitDeadline Deadline of the USDG EIP-2612 permit.
    /// @param v Permit signature v.
    /// @param r Permit signature r.
    /// @param s Permit signature s.
    /// @return orderHash The EIP-712 struct hash of `order`.
    function payWithPermit(Order calldata order, uint256 permitDeadline, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 orderHash)
    {
        uint256 total = _checkAndMark(order);
        orderHash = hashOrder(order);
        try IERC20Permit(address(USDG)).permit(msg.sender, address(this), total, permitDeadline, v, r, s) {} catch {}

        uint256 balanceBefore = USDG.balanceOf(address(this));
        USDG.safeTransferFrom(msg.sender, address(this), total);
        _settle(order, orderHash, total, balanceBefore);
    }

    /// @notice Emit a CheckoutReceipt for a payment made outside this contract (the passkey smart-account batch).
    /// Permissionless: it stores nothing and moves nothing; `payer` is always msg.sender.
    /// @param orderHash The order's EIP-712 struct hash.
    /// @param relayRequestId The Relay request id the payment used.
    /// @param amountIn The deposit amount.
    /// @param fee The fee amount.
    function recordReceipt(bytes32 orderHash, bytes32 relayRequestId, uint256 amountIn, uint256 fee) external {
        emit CheckoutReceipt(orderHash, relayRequestId, msg.sender, amountIn, fee);
    }

    /// @notice EIP-712 struct hash of an order; this is the Permit2 witness the buyer signs.
    /// @param order The order.
    /// @return The struct hash.
    function hashOrder(Order calldata order) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                ORDER_TYPEHASH,
                order.orderId,
                order.relayRequestId,
                order.payer,
                order.depository,
                order.depositAmount,
                order.feeAmount,
                order.feeSafe,
                order.deadline
            )
        );
    }

    /// @notice True once `payer` has paid an order with this id (through either pay path).
    /// @param payer The buyer.
    /// @param orderId The order id.
    /// @return True if used.
    function orderPaid(address payer, bytes32 orderId) external view returns (bool) {
        return _orderPaid[_usedKey(payer, orderId)];
    }

    /// @notice True once `payer` has used this Relay request id (through either pay path).
    /// @param payer The buyer.
    /// @param relayRequestId The Relay request id.
    /// @return True if used.
    function relayIdUsed(address payer, bytes32 relayRequestId) external view returns (bool) {
        return _relayIdUsed[_usedKey(payer, relayRequestId)];
    }

    // ---------------------------------------------------------------- owner

    /// @notice Owner only: stop both pay paths (recordReceipt and the views stay open). Holds no funds, so nothing is
    /// locked by a pause.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Owner only: reopen both pay paths after a pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Add or remove a Relay depository from the allowlist. Only affects future checkouts.
    /// @param depository The depository (non-zero; must have code when allowed).
    /// @param allowed True to allow, false to remove.
    function setDepository(address depository, bool allowed) external onlyOwner {
        _setDepository(depository, allowed);
    }

    /// @notice Send tokens that reached this contract by mistake (never buyer funds: pay() leaves no balance)
    /// to the immutable fee Safe. The destination cannot be chosen.
    /// @param token The token to send.
    /// @param amount The amount to send.
    function rescue(IERC20 token, uint256 amount) external nonReentrant onlyOwner {
        token.safeTransfer(FEE_SAFE, amount);
        emit Rescued(address(token), amount);
    }

    /// @notice Always reverts: ownership cannot be renounced.
    /// @dev Renouncing would freeze the pause switch and the allowlist forever.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    /// @dev Order checks shared by both pay paths; marks the payer's order id and Relay request id used (before any
    /// call out).
    function _checkAndMark(Order calldata order) internal returns (uint256 total) {
        if (order.payer != msg.sender) revert NotPayer(order.payer, msg.sender);
        if (block.timestamp > order.deadline) revert DeadlinePassed();
        if (!isDepository[order.depository]) revert DepositoryNotAllowed(order.depository);
        if (order.depositAmount == 0) revert ZeroAmount();
        if (order.orderId == bytes32(0) || order.relayRequestId == bytes32(0)) revert ZeroId();
        if (order.feeSafe != FEE_SAFE) revert WrongFeeSafe();
        bytes32 orderKey = _usedKey(msg.sender, order.orderId);
        bytes32 relayKey = _usedKey(msg.sender, order.relayRequestId);
        if (_orderPaid[orderKey]) revert OrderAlreadyPaid(order.orderId);
        if (_relayIdUsed[relayKey]) revert RelayIdAlreadyUsed(order.relayRequestId);
        _orderPaid[orderKey] = true;
        _relayIdUsed[relayKey] = true;
        total = order.depositAmount + order.feeAmount;
    }

    /// @dev After the pull: exact amount arrived, Relay deposit for the buyer, fee to the Safe, nothing left behind.
    function _settle(Order calldata order, bytes32 orderHash, uint256 total, uint256 balanceBefore) internal {
        if (USDG.balanceOf(address(this)) != balanceBefore + total) revert UnexpectedBalance();

        USDG.forceApprove(order.depository, order.depositAmount);
        IRelayDepository(order.depository)
            .depositErc20(msg.sender, address(USDG), order.depositAmount, order.relayRequestId);
        if (USDG.allowance(address(this), order.depository) != 0) revert AllowanceLeft();

        if (order.feeAmount != 0) USDG.safeTransfer(FEE_SAFE, order.feeAmount);
        if (USDG.balanceOf(address(this)) != balanceBefore) revert UnexpectedBalance();

        emit CheckoutReceipt(orderHash, order.relayRequestId, msg.sender, order.depositAmount, order.feeAmount);
    }

    function _usedKey(address payer, bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(payer, id));
    }

    function _setDepository(address depository, bool allowed) internal {
        if (depository == address(0)) revert ZeroAddress();
        if (allowed && depository.code.length == 0) revert NoCode(depository);
        isDepository[depository] = allowed;
        emit DepositoryUpdated(depository, allowed);
    }
}
