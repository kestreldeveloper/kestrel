// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title ReceiptAnchor
/// @notice Append-only anchor of HOURLY Merkle roots over Kestrel CheckoutReceipt events. Each hour is keyed by
/// hourIndex = (unix time of the period) / 3600 and can be written exactly once, only after that hour has ended,
/// by the owner (a Safe) or the anchorer the owner names. A written root can never be changed or removed.
contract ReceiptAnchor is Ownable2Step {
    /// @notice The account allowed to write roots besides the owner (the hourly anchoring job). Zero = owner only.
    address public anchorer;

    mapping(uint64 hourIndex => bytes32 root) public rootOf;
    mapping(uint64 hourIndex => uint256 timestamp) public anchoredAt;

    event Anchored(uint64 indexed hourIndex, bytes32 indexed root, address indexed by, uint256 timestamp);
    event AnchorerUpdated(address indexed previous, address indexed current);

    error NotAnchorer(address caller);
    error ZeroRoot();
    error HourNotOver(uint64 hourIndex);
    error AlreadyAnchored(uint64 hourIndex, bytes32 root);
    error RenounceDisabled();

    constructor(address owner_, address anchorer_) Ownable(owner_) {
        _setAnchorer(anchorer_);
    }

    /// @notice Anchor the receipt root for a finished hour. Reverts if that hour already has a root.
    function anchor(uint64 hourIndex, bytes32 root) external {
        address a = anchorer;
        if (msg.sender != owner() && (a == address(0) || msg.sender != a)) revert NotAnchorer(msg.sender);
        if (root == bytes32(0)) revert ZeroRoot();
        if (uint256(hourIndex) >= block.timestamp / 3600) revert HourNotOver(hourIndex);
        bytes32 existing = rootOf[hourIndex];
        if (existing != bytes32(0)) revert AlreadyAnchored(hourIndex, existing);
        rootOf[hourIndex] = root;
        anchoredAt[hourIndex] = block.timestamp;
        emit Anchored(hourIndex, root, msg.sender, block.timestamp);
    }

    /// @notice Name (or clear, with zero) the anchoring account. It can only append roots; it cannot edit them.
    function setAnchorer(address anchorer_) external onlyOwner {
        _setAnchorer(anchorer_);
    }

    /// @dev Renouncing would leave the anchorer unmanageable forever.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _setAnchorer(address anchorer_) internal {
        emit AnchorerUpdated(anchorer, anchorer_);
        anchorer = anchorer_;
    }
}
