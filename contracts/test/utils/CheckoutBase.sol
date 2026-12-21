// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {KestrelCheckout} from "../../src/KestrelCheckout.sol";

interface IPermit2Domain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @dev Shared Permit2 signing helpers. Keys come only from makeAddrAndKey (test keys, never real).
abstract contract Permit2Signer is Test {
    address internal constant PERMIT2_ADDR = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes32 internal constant TOKEN_PERMISSIONS_TYPEHASH = keccak256("TokenPermissions(address token,uint256 amount)");

    /// @dev Puts the real Permit2 runtime code (read from Robinhood Chain 4663, test/fixtures) at its canonical address.
    function _etchPermit2() internal {
        string memory hexCode = vm.readFile("test/fixtures/permit2.runtime.hex");
        vm.etch(PERMIT2_ADDR, vm.parseBytes(string.concat("0x", vm.trim(hexCode))));
    }

    function _permit(address token, uint256 amount, uint256 nonce, uint256 deadline)
        internal
        pure
        returns (ISignatureTransfer.PermitTransferFrom memory)
    {
        return ISignatureTransfer.PermitTransferFrom({
            permitted: ISignatureTransfer.TokenPermissions({token: token, amount: amount}),
            nonce: nonce,
            deadline: deadline
        });
    }

    function _orderHash(KestrelCheckout.Order memory o) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256(
                    "Order(bytes32 orderId,bytes32 relayRequestId,address payer,address depository,uint256 depositAmount,uint256 feeAmount,address feeSafe,uint256 deadline)"
                ),
                o.orderId,
                o.relayRequestId,
                o.payer,
                o.depository,
                o.depositAmount,
                o.feeAmount,
                o.feeSafe,
                o.deadline
            )
        );
    }

    function _sign(
        uint256 key,
        address spender,
        ISignatureTransfer.PermitTransferFrom memory p,
        KestrelCheckout.Order memory o
    ) internal view returns (bytes memory) {
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                KestrelCheckout(spender).WITNESS_TYPE_STRING()
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                keccak256(abi.encode(TOKEN_PERMISSIONS_TYPEHASH, p.permitted.token, p.permitted.amount)),
                spender,
                p.nonce,
                p.deadline,
                _orderHash(o)
            )
        );
        bytes32 digest =
            keccak256(abi.encodePacked("\x19\x01", IPermit2Domain(PERMIT2_ADDR).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
