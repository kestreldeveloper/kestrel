// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../../src/KestrelCheckout.sol";

/// @dev 6-decimal stand-in for USDG with EIP-2612 permit (domain "Global Dollar", version "1", like USDG). `skim` > 0 makes every transfer deliver `skim` less (fee-on-transfer test).
contract MockUSDG is ERC20, ERC20Permit {
    uint256 public skim;

    constructor() ERC20("Global Dollar", "USDG") ERC20Permit("Global Dollar") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setSkim(uint256 s) external {
        skim = s;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (skim != 0 && from != address(0) && to != address(0) && value >= skim) {
            super._update(from, address(0xdead), skim);
            value -= skim;
        }
        super._update(from, to, value);
    }
}

/// @dev Behaves like the Relay depository: pulls exactly `amount` from the caller and records the deposit.
contract MockDepository {
    struct Deposit {
        address depositor;
        address token;
        uint256 amount;
        bytes32 id;
        address caller;
    }

    Deposit[] public deposits;
    mapping(address token => uint256 total) public totalIn;

    event Deposited(address depositor, address token, uint256 amount, bytes32 id);

    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external virtual {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        deposits.push(Deposit(depositor, token, amount, id, msg.sender));
        totalIn[token] += amount;
        emit Deposited(depositor, token, amount, id);
    }

    function count() external view returns (uint256) {
        return deposits.length;
    }

    function last() external view returns (Deposit memory) {
        return deposits[deposits.length - 1];
    }
}

/// @dev Pulls less than approved, leaving an allowance behind.
contract ShortPullDepository is MockDepository {
    function depositErc20(address, address token, uint256 amount, bytes32) external override {
        IERC20(token).transferFrom(msg.sender, address(this), amount - 1);
    }
}

/// @dev Pulls everything and then sends some of it back to the caller.
contract RefundingDepository is MockDepository {
    function depositErc20(address, address token, uint256 amount, bytes32) external override {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        IERC20(token).transfer(msg.sender, 1);
    }
}

/// @dev Always reverts.
contract RevertingDepository is MockDepository {
    function depositErc20(address, address, uint256, bytes32) external pure override {
        revert("relay down");
    }
}

/// @dev Tries to re-enter KestrelCheckout during the deposit.
contract ReentrantDepository is MockDepository {
    KestrelCheckout public target;
    KestrelCheckout.Order internal o;
    ISignatureTransfer.PermitTransferFrom internal p;
    bytes internal sig;
    bool public tryRescue;

    function arm(
        KestrelCheckout t,
        KestrelCheckout.Order memory o_,
        ISignatureTransfer.PermitTransferFrom memory p_,
        bytes memory s_,
        bool rescue_
    ) external {
        target = t;
        o = o_;
        p = p_;
        sig = s_;
        tryRescue = rescue_;
    }

    function depositErc20(address, address token, uint256 amount, bytes32) external override {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        if (tryRescue) target.rescue(IERC20(token), 1);
        else target.pay(o, p, sig);
    }
}
