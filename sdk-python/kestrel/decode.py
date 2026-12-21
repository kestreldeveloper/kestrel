"""Decode before sign (spec section 3), ported from app/src/shared/decode.ts.

Run this on the exact calls you are about to ask someone to sign. It refuses (raises DecodeRefused) unless every call
is one of the expected shapes and the money leaving the buyer is no more than the total shown. Behaviour, refusal
reasons included, matches the TypeScript check; tests/vectors.json holds cases produced by that check and
tests/test_decode.py replays them here.

Standard library only: every argument in these calls is a static 32-byte ABI word, and the function selectors below
were computed with viem (keccak-256 of the signature) and are pinned by the vectors.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, Sequence

Unit = Literal["USDG", "ETH"]
LineKind = Literal["approve", "deposit", "fee"]

# ERC-20 (viem's erc20Abi) and the Relay depository. Signature -> (name, number of static words).
_ERC20: dict[str, tuple[str, int]] = {
    "0xdd62ed3e": ("allowance", 2),
    "0x095ea7b3": ("approve", 2),
    "0x70a08231": ("balanceOf", 1),
    "0x313ce567": ("decimals", 0),
    "0x06fdde03": ("name", 0),
    "0x95d89b41": ("symbol", 0),
    "0x18160ddd": ("totalSupply", 0),
    "0xa9059cbb": ("transfer", 2),
    "0x23b872dd": ("transferFrom", 3),
}
_DEPOSITORY: dict[str, tuple[str, int]] = {
    "0xe8017952": ("depositErc20", 4),  # (address depositor, address token, uint256 amount, bytes32 id)
    "0x49290c1c": ("depositNative", 2),  # (address depositor, bytes32 id)
}


@dataclass(frozen=True)
class Call:
    to: str
    data: str
    value: int


@dataclass(frozen=True)
class Allowed:
    buyer: str
    usdg: str
    depositories: Sequence[str]
    fee_safe: str
    #: KestrelCheckout (wallet path); empty until deployed.
    checkout: str | None = None


@dataclass(frozen=True)
class Line:
    kind: LineKind
    amount: int


@dataclass(frozen=True)
class DecodedBatch:
    lines: list[Line] = field(default_factory=list)
    #: What leaves the buyer, in the batch's unit (USDG micros or wei): the deposit plus the fee.
    total_out: int = 0


class DecodeRefused(Exception):
    def __init__(self, why: str) -> None:
        super().__init__(f"Will not ask for a signature: {why}")
        self.why = why


class _BadData(Exception):
    pass


def _eq(a: str, b: str) -> bool:
    return a.lower() == b.lower()


def _decode(table: dict[str, tuple[str, int]], data: str) -> tuple[str, list[bytes]]:
    """Function name and its argument words. Raises _BadData like viem's decodeFunctionData would throw."""
    # viem compares the selector as written (lower-case hex), so upper-case data does not match either
    selector = data[:10]
    if selector not in table:
        raise _BadData()
    name, n = table[selector]
    try:
        raw = bytes.fromhex(data[10:])
    except ValueError as e:
        raise _BadData() from e
    if len(raw) < 32 * n:
        raise _BadData()
    return name, [raw[i * 32 : (i + 1) * 32] for i in range(n)]


def _address(word: bytes) -> str:
    # viem reads the last 20 bytes of the word and ignores the rest
    return "0x" + word[12:].hex()


def _uint(word: bytes) -> int:
    return int.from_bytes(word, "big")


def decode_checkout_batch(
    calls: Sequence[Call], allowed: Allowed, shown_total: int, unit: Unit = "USDG"
) -> DecodedBatch:
    """USDG: approve + depositErc20 + USDG fee transfer, no ETH anywhere.
    ETH: depositNative carrying the ETH + a plain ETH transfer of the fee to the fee Safe, no token calls."""

    def refuse(why: str) -> DecodeRefused:
        return DecodeRefused(why)

    if len(calls) == 0 or len(calls) > 4:
        raise refuse("unexpected number of calls")

    def is_depository(a: str) -> bool:
        return any(_eq(x, a) for x in allowed.depositories)

    lines: list[Line] = []
    approved = 0
    deposited = 0
    fee = 0
    for call in calls:
        if unit == "ETH":
            if _eq(call.to, allowed.fee_safe):
                if call.data != "0x" or call.value == 0:
                    raise refuse("unexpected call to the fee Safe")
                fee += call.value
                lines.append(Line("fee", call.value))
                continue
            if not is_depository(call.to):
                raise refuse("call to an unknown contract")
            try:
                name, words = _decode(_DEPOSITORY, call.data)
            except _BadData:
                raise refuse("unknown depository call") from None
            if name != "depositNative":
                raise refuse("not an ETH deposit")
            if not _eq(_address(words[0]), allowed.buyer):
                raise refuse("deposit for someone else")
            if call.value == 0:
                raise refuse("ETH deposit without ETH")
            deposited += call.value
            lines.append(Line("deposit", call.value))
            continue
        if call.value != 0:
            raise refuse("sends ETH")
        if _eq(call.to, allowed.usdg):
            try:
                name, words = _decode(_ERC20, call.data)
            except _BadData:
                raise refuse("unknown USDG call") from None
            if name == "approve":
                spender, amount = _address(words[0]), _uint(words[1])
                if not is_depository(spender) and not (allowed.checkout and _eq(allowed.checkout, spender)):
                    raise refuse("approval for an unknown spender")
                approved += amount
                lines.append(Line("approve", amount))
            elif name == "transfer":
                to, amount = _address(words[0]), _uint(words[1])
                if not _eq(to, allowed.fee_safe):
                    raise refuse("USDG sent to an unknown address")
                fee += amount
                lines.append(Line("fee", amount))
            else:
                raise refuse(f"USDG {name} is not allowed")
        elif is_depository(call.to):
            try:
                name, words = _decode(_DEPOSITORY, call.data)
            except _BadData:
                raise refuse("unknown depository call") from None
            if name != "depositErc20":
                raise refuse("not a USDG deposit")
            depositor, token, amount = _address(words[0]), _address(words[1]), _uint(words[2])
            if not _eq(depositor, allowed.buyer):
                raise refuse("deposit for someone else")
            if not _eq(token, allowed.usdg):
                raise refuse("deposit of another token")
            deposited += amount
            lines.append(Line("deposit", amount))
        else:
            raise refuse("call to an unknown contract")
    if deposited == 0:
        raise refuse("no deposit")
    if approved > deposited:
        raise refuse("approval above the deposit")
    total_out = deposited + fee
    if total_out > shown_total:
        raise refuse("more than the total shown")
    return DecodedBatch(lines=lines, total_out=total_out)
