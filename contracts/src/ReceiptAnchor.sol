// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title ReceiptAnchor
/// @notice Anchor of HOURLY Merkle roots over Kestrel CheckoutReceipt events. Each hour is keyed by
/// hourIndex = (unix time of the period) / 3600. Anchoring is contiguous: the first hour is FIRST_HOUR (the hour this
/// contract was deployed in) and every anchor must be for exactly the next hour (`nextHour`), only after that hour
/// has ended. An hour with no receipts is anchored with the zero root, so the sequence has no gaps and nothing before
/// deploy can ever be written. Writers: the owner (a Safe) or the anchorer the owner names.
/// A wrong root can be corrected only by the owner with `supersede`, which keeps every earlier root in `history` and
/// emits `Superseded`; the anchorer cannot supersede.
contract ReceiptAnchor is Ownable2Step {
    /// @notice The hour this contract was deployed in: the first and lowest hour that can ever be anchored.
    uint64 public immutable FIRST_HOUR;

    /// @notice The account allowed to append roots besides the owner (the hourly anchoring job). Zero = owner only.
    address public anchorer;

    /// @notice The only hour that can be anchored next (lastAnchored + 1). Starts at FIRST_HOUR.
    uint64 public nextHour;

    /// @notice Current root of an anchored hour (zero for an empty hour, or for an hour not yet anchored; use
    /// `isAnchored` to tell them apart).
    mapping(uint64 hourIndex => bytes32 root) public rootOf;
    /// @notice When the hour was first anchored (unchanged by `supersede`).
    mapping(uint64 hourIndex => uint256 timestamp) public anchoredAt;
    mapping(uint64 hourIndex => bytes32[] roots) internal _history;

    event Anchored(uint64 indexed hourIndex, bytes32 indexed root, address indexed by, uint256 timestamp);
    event Superseded(uint64 indexed hourIndex, bytes32 oldRoot, bytes32 newRoot, string reason);
    event AnchorerUpdated(address indexed previous, address indexed current);

    error NotAnchorer(address caller);
    error HourNotOver(uint64 hourIndex);
    error OutOfOrder(uint64 expected, uint64 got);
    error NotAnchored(uint64 hourIndex);
    error SameRoot();
    error NoReason();
    error RenounceDisabled();

    /// @param owner_ The owner (the owner Safe).
    /// @param anchorer_ The anchoring account (zero = owner only).
    constructor(address owner_, address anchorer_) Ownable(owner_) {
        uint64 first = uint64(block.timestamp / 3600);
        FIRST_HOUR = first;
        nextHour = first;
        _setAnchorer(anchorer_);
    }

    /// @notice Anchor the receipt root for the next finished hour (`hourIndex` must equal `nextHour`). Use the zero
    /// root for an hour with no receipts.
    /// @param hourIndex The hour (unix time / 3600); must equal nextHour and be over.
    /// @param root The Merkle root of the hour's receipts.
    function anchor(uint64 hourIndex, bytes32 root) external {
        address a = anchorer;
        if (msg.sender != owner() && (a == address(0) || msg.sender != a)) revert NotAnchorer(msg.sender);
        uint64 expected = nextHour;
        if (hourIndex != expected) revert OutOfOrder(expected, hourIndex);
        if (uint256(hourIndex) >= block.timestamp / 3600) revert HourNotOver(hourIndex);
        nextHour = expected + 1;
        rootOf[hourIndex] = root;
        anchoredAt[hourIndex] = block.timestamp;
        emit Anchored(hourIndex, root, msg.sender, block.timestamp);
    }

    /// @notice Owner only: replace the root of an already anchored hour. The old root is kept in `history(hourIndex)`
    /// and the change is logged with a reason. The anchorer cannot call this.
    /// @param hourIndex An anchored hour.
    /// @param newRoot The corrected root (must differ from the current one).
    /// @param reason Why (non-empty; emitted in Superseded).
    function supersede(uint64 hourIndex, bytes32 newRoot, string calldata reason) external onlyOwner {
        if (!isAnchored(hourIndex)) revert NotAnchored(hourIndex);
        if (bytes(reason).length == 0) revert NoReason();
        bytes32 oldRoot = rootOf[hourIndex];
        if (oldRoot == newRoot) revert SameRoot();
        _history[hourIndex].push(oldRoot);
        rootOf[hourIndex] = newRoot;
        emit Superseded(hourIndex, oldRoot, newRoot, reason);
    }

    /// @notice True once `hourIndex` has been anchored.
    /// @param hourIndex The hour.
    /// @return True if anchored.
    function isAnchored(uint64 hourIndex) public view returns (bool) {
        return hourIndex >= FIRST_HOUR && hourIndex < nextHour;
    }

    /// @notice Every root an hour had before its current one, oldest first (empty if never superseded).
    /// @param hourIndex The hour.
    /// @return The earlier roots.
    function history(uint64 hourIndex) external view returns (bytes32[] memory) {
        return _history[hourIndex];
    }

    /// @notice Name (or clear, with zero) the anchoring account. It can only append roots; it cannot edit them.
    /// @param anchorer_ The new anchorer (zero = owner only).
    function setAnchorer(address anchorer_) external onlyOwner {
        _setAnchorer(anchorer_);
    }

    /// @notice Always reverts: ownership cannot be renounced.
    /// @dev Renouncing would leave the anchorer unmanageable forever.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _setAnchorer(address anchorer_) internal {
        emit AnchorerUpdated(anchorer, anchorer_);
        anchorer = anchorer_;
    }
}
