"""Decode before sign (spec section 3), ported from app/src/shared/decode.ts.

Run this on the exact calls you are about to ask someone to sign. It refuses (raises DecodeRefused) unless every call
is one of the expected shapes and the money leaving the buyer is no more than the total shown. Behaviour, refusal
reasons included, matches the TypeScript check; tests/vectors.json holds cases produced by that check and
tests/test_decode.py replays them here.

Standard library only: every argument in these calls is a static 32-byte ABI word, and the function selectors below
were computed with viem (keccak-256 of the signature) and are pinned by the vectors.

Contract mode (KestrelCheckout): pass ``contract`` (see ``contract_from_wire``) and the one call is checked as
payWithPermit(order, deadline, v, r, s) carrying exactly that order, with a USDG permit for exactly deposit + fee.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Sequence

Unit = Literal["USDG", "ETH"]
LineKind = Literal["approve", "permit", "deposit", "fee"]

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
# KestrelCheckout.payWithPermit((bytes32,bytes32,address,address,uint256,uint256,address,uint256),uint256,uint8,
# bytes32,bytes32): the Order tuple is all static, so 8 words, then deadline, v, r, s.
_CHECKOUT: dict[str, tuple[str, int]] = {
    "0xcf406189": ("payWithPermit", 12),
}

#: Robinhood Chain mainnet: a permit for any other chain is refused.
PERMIT_CHAIN_ID = 4663
#: USDG's EIP-712 domain on 4663: any other name or version is a permit for some other token and is refused.
PERMIT_DOMAIN_NAME = "Global Dollar"
PERMIT_DOMAIN_VERSION = "1"
PERMIT_TYPES: dict[str, list[dict[str, str]]] = {
    "Permit": [
        {"name": "owner", "type": "address"},
        {"name": "spender", "type": "address"},
        {"name": "value", "type": "uint256"},
        {"name": "nonce", "type": "uint256"},
        {"name": "deadline", "type": "uint256"},
    ]
}
_EIP712_DOMAIN_TYPE = [
    {"name": "name", "type": "string"},
    {"name": "version", "type": "string"},
    {"name": "chainId", "type": "uint256"},
    {"name": "verifyingContract", "type": "address"},
]


@dataclass(frozen=True)
class Call:
    to: str
    data: str
    value: int
    #: The chain the call is for, as the API names it (top-ups only; decode_topup_batch checks it).
    chain_id: int | None = None


@dataclass(frozen=True)
class Allowed:
    buyer: str
    usdg: str
    depositories: Sequence[str]
    fee_safe: str
    #: KestrelCheckout (wallet path); empty until deployed.
    checkout: str | None = None
    #: The Relay deposit id (which Relay order the money pays) the caller expects: the one in the quote it asked for,
    #: or the one it already holds. decode_checkout_batch refuses without it; every deposit (and, in contract mode, the
    #: order's relayRequestId) must carry exactly it. Bulk mode checks each row's id instead.
    deposit_id: str | None = None


@dataclass(frozen=True)
class Line:
    kind: LineKind
    amount: int


@dataclass(frozen=True)
class DecodedBatch:
    lines: list[Line] = field(default_factory=list)
    #: What leaves the buyer, in the batch's unit (USDG micros or wei): the deposit plus the fee.
    total_out: int = 0


@dataclass(frozen=True)
class ContractOrder:
    """The order KestrelCheckout settles, as the server stored it (USDG micros; deadline in unix seconds)."""

    order_id: str
    relay_request_id: str
    payer: str
    depository: str
    deposit_amount: int
    fee_amount: int
    fee_safe: str
    deadline: int


@dataclass(frozen=True)
class Permit:
    """The USDG EIP-2612 permit typed data the buyer signs before the one transaction."""

    domain_name: str
    domain_version: str
    chain_id: Any
    verifying_contract: str
    types: Mapping[str, Sequence[Mapping[str, str]]]
    primary_type: str
    owner: str
    spender: str
    value: int
    nonce: int
    deadline: int


@dataclass(frozen=True)
class ContractMode:
    order: ContractOrder
    permit: Permit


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


#: 2^256 - 1: no EVM amount is larger.
MAX_UINT256 = (1 << 256) - 1
# Canonical forms only (SDK-01, SDK-04), ASCII only (re.ASCII; no int() leniency: sign, "_", whitespace, 0x, exponent).
_AMOUNT = re.compile(r"(0|[1-9][0-9]{0,77})", re.ASCII)
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}", re.ASCII)
_DATA = re.compile(r"0x(?:[0-9a-fA-F]{2})*", re.ASCII)
_ID = re.compile(r"0x[0-9a-fA-F]{64}", re.ASCII)


def amount_from_wire(x: Any, what: str = "amount") -> int:
    """A wire amount (decimal string) as an int in [0, 2^256). Anything else raises DecodeRefused."""
    if not isinstance(x, str) or not _AMOUNT.fullmatch(x):
        raise DecodeRefused(f"{what} does not parse")
    n = int(x)
    if n > MAX_UINT256:
        raise DecodeRefused(f"{what} does not parse")
    return n


def _is_int(x: Any) -> bool:
    return type(x) is int  # never a bool or a float


def calls_from_wire(wire: Any) -> list[Call]:
    """Wire calls (dicts with to, data, value as a decimal string, optional chainId) to the decode's form, strictly."""
    if not isinstance(wire, (list, tuple)):
        raise DecodeRefused("the calls do not parse")
    out: list[Call] = []
    for c in wire:
        if not isinstance(c, Mapping):
            raise DecodeRefused("the calls do not parse")
        to, data = c.get("to"), c.get("data")
        if not isinstance(to, str) or not _ADDRESS.fullmatch(to):
            raise DecodeRefused("call address does not parse")
        if not isinstance(data, str) or not _DATA.fullmatch(data):
            raise DecodeRefused("call data does not parse")
        value = amount_from_wire(c.get("value"), "call value")
        chain = c.get("chainId")
        if "chainId" in c and not (_is_int(chain) and 0 < chain <= 2**53 - 1):
            raise DecodeRefused("call chain does not parse")
        out.append(Call(to=to, data=data, value=value, chain_id=chain))
    return out


def _check_shapes(calls: Sequence[Call]) -> None:
    """Every decode path checks each call's shape first, so a caller that builds calls itself gets the same rules."""
    for c in calls:
        if not isinstance(c.to, str) or not _ADDRESS.fullmatch(c.to):
            raise DecodeRefused("call address does not parse")
        if not isinstance(c.data, str) or not _DATA.fullmatch(c.data):
            raise DecodeRefused("call data does not parse")
        # SDK-01: a negative value would lower the total checked against the one shown
        if not _is_int(c.value) or c.value < 0 or c.value > MAX_UINT256:
            raise DecodeRefused("call value out of range")


def contract_from_wire(w: Mapping[str, Any]) -> ContractMode:
    """The ``contract`` section of an order response (amounts as decimal strings) in the decode's form."""

    def num(x: Any) -> int:
        try:
            return amount_from_wire(x)
        except DecodeRefused:
            raise ValueError("not an amount") from None

    try:
        o = w["order"]
        p = w["permitTypedData"]
        d = p["domain"]
        m = p["message"]
        return ContractMode(
            order=ContractOrder(
                order_id=o["orderId"],
                relay_request_id=o["relayRequestId"],
                payer=o["payer"],
                depository=o["depository"],
                deposit_amount=num(o["depositAmount"]),
                fee_amount=num(o["feeAmount"]),
                fee_safe=o["feeSafe"],
                deadline=num(o["deadline"]),
            ),
            permit=Permit(
                domain_name=d["name"],
                domain_version=d["version"],
                chain_id=d["chainId"],
                verifying_contract=d["verifyingContract"],
                types=p["types"],
                primary_type=p["primaryType"],
                owner=m["owner"],
                spender=m["spender"],
                value=num(m["value"]),
                nonce=num(m["nonce"]),
                deadline=num(m["deadline"]),
            ),
        )
    except (KeyError, TypeError, ValueError):
        raise DecodeRefused("the contract payment does not parse") from None


def _same_fields(a: Any, b: Sequence[Mapping[str, str]]) -> bool:
    if not isinstance(a, (list, tuple)) or len(a) != len(b):
        return False
    return all(
        isinstance(f, Mapping) and f.get("name") == g["name"] and f.get("type") == g["type"] for f, g in zip(a, b)
    )


def _bytes32(word: bytes) -> str:
    return "0x" + word.hex()


def _decode_contract(
    calls: Sequence[Call], allowed: Allowed, shown_total: int, unit: Unit, c: ContractMode
) -> DecodedBatch:
    """One payWithPermit call carrying exactly ``c.order``, and a USDG permit for exactly deposit + fee."""
    if unit != "USDG":
        raise DecodeRefused("the checkout contract takes USDG only")
    checkout = allowed.checkout
    if not checkout:
        raise DecodeRefused("no checkout contract is configured")
    if len(calls) != 1:
        raise DecodeRefused("unexpected number of calls")
    call = calls[0]
    if not _eq(call.to, checkout):
        raise DecodeRefused("call to an unknown contract")
    if call.value != 0:
        raise DecodeRefused("sends ETH")
    try:
        _, w = _decode(_CHECKOUT, call.data)
    except _BadData:
        raise DecodeRefused("unknown checkout call") from None
    order_id, relay_id = _bytes32(w[0]), _bytes32(w[1])
    payer, depository = _address(w[2]), _address(w[3])
    deposit, fee = _uint(w[4]), _uint(w[5])
    fee_safe, deadline = _address(w[6]), _uint(w[7])
    permit_deadline = _uint(w[8])
    want = c.order
    checks = [
        (_eq(order_id, want.order_id), "order id differs"),
        (_eq(relay_id, want.relay_request_id), "order Relay request id differs"),
        (allowed.deposit_id is None or _eq(relay_id, allowed.deposit_id), "deposit is not for this order"),
        (_eq(payer, want.payer), "order payer differs"),
        (_eq(depository, want.depository), "order depository differs"),
        (deposit == want.deposit_amount, "order deposit differs"),
        (fee == want.fee_amount, "order fee differs"),
        (_eq(fee_safe, want.fee_safe), "order fee Safe differs"),
        (deadline == want.deadline, "order deadline differs"),
        (_eq(payer, allowed.buyer), "order payer is not the buyer"),
        (any(_eq(x, depository) for x in allowed.depositories), "order depository unknown"),
        (_eq(fee_safe, allowed.fee_safe), "order fee Safe unknown"),
        (deposit != 0, "no deposit"),
    ]
    for ok, why in checks:
        if not ok:
            raise DecodeRefused(why)

    p = c.permit
    names = sorted(p.types.keys())
    types_ok = (
        p.primary_type == "Permit"
        and _same_fields(p.types.get("Permit"), PERMIT_TYPES["Permit"])
        and (
            len(names) == 1
            or (
                len(names) == 2
                and names[0] == "EIP712Domain"
                and _same_fields(p.types.get("EIP712Domain"), _EIP712_DOMAIN_TYPE)
            )
        )
    )
    if not types_ok:
        raise DecodeRefused("the signature asked for is not a USDG permit")
    # the TypeScript check compares with ===: a number 4663, never a string or a bool
    if type(p.chain_id) is not int or p.chain_id != PERMIT_CHAIN_ID:
        raise DecodeRefused("permit for another chain")
    if p.domain_name != PERMIT_DOMAIN_NAME or p.domain_version != PERMIT_DOMAIN_VERSION:
        raise DecodeRefused("permit domain is not USDG")
    if not _eq(p.verifying_contract, allowed.usdg):
        raise DecodeRefused("permit for another token")
    if not _eq(p.owner, allowed.buyer):
        raise DecodeRefused("permit owner is not the buyer")
    if not _eq(p.spender, checkout):
        raise DecodeRefused("permit spender is not the checkout")
    total = deposit + fee
    if p.value != total:
        raise DecodeRefused("permit amount is not deposit plus fee")
    if p.deadline > deadline:
        raise DecodeRefused("permit outlives the order")
    if permit_deadline != p.deadline:
        raise DecodeRefused("permit deadline differs from the call")
    if total > shown_total:
        raise DecodeRefused("more than the total shown")
    return DecodedBatch(
        lines=[Line("permit", p.value), Line("deposit", deposit), Line("fee", fee)], total_out=total
    )


def decode_checkout_batch(
    calls: Sequence[Call],
    allowed: Allowed,
    shown_total: int,
    unit: Unit = "USDG",
    contract: ContractMode | None = None,
) -> DecodedBatch:
    """USDG: approve + depositErc20 + USDG fee transfer, no ETH anywhere.
    ETH: depositNative carrying the ETH + a plain ETH transfer of the fee to the fee Safe, no token calls.
    ``contract`` given: contract mode (one KestrelCheckout.payWithPermit call and its USDG permit)."""
    _check_shapes(calls)
    if contract is not None:
        return _decode_contract(calls, allowed, shown_total, unit, contract)

    def refuse(why: str) -> DecodeRefused:
        return DecodeRefused(why)

    # SDK-02: the deposit must pay the Relay order the caller expects, never one the response alone names
    deposit_id = allowed.deposit_id
    if not isinstance(deposit_id, str) or not _ID.fullmatch(deposit_id):
        raise refuse("no deposit id to check the deposit against")
    if len(calls) == 0 or len(calls) > 4:
        raise refuse("unexpected number of calls")

    def is_depository(a: str) -> bool:
        return any(_eq(x, a) for x in allowed.depositories)

    lines: list[Line] = []
    approved_to: dict[str, int] = {}
    deposited_to: dict[str, int] = {}

    def id_ok(word: bytes) -> bool:
        return _eq(_bytes32(word), deposit_id)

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
            if not id_ok(words[1]):
                raise refuse("deposit is not for this order")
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
                approved_to[spender.lower()] = approved_to.get(spender.lower(), 0) + amount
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
            if not id_ok(words[3]):
                raise refuse("deposit is not for this order")
            deposited += amount
            deposited_to[call.to.lower()] = deposited_to.get(call.to.lower(), 0) + amount
            lines.append(Line("deposit", amount))
        else:
            raise refuse("call to an unknown contract")
    if deposited == 0:
        raise refuse("no deposit")
    # per spender: an approval may only cover deposits into that same depository
    for k, amount in approved_to.items():
        if amount > deposited_to.get(k, 0):
            raise refuse("approval above the deposit")
    total_out = deposited + fee
    if total_out > shown_total:
        raise refuse("more than the total shown")
    return DecodedBatch(lines=lines, total_out=total_out)


#: The most rows one bulk payment may carry.
BULK_MAX_ROWS = 200


@dataclass(frozen=True)
class BulkRow:
    """One row of a bulk payment: the Relay deposit id its depositErc20 must carry and its exact USDG amount."""

    deposit_id: str
    amount: int


@dataclass(frozen=True)
class BulkExpect:
    """What the server stored for a bulk payment: the rows in order and the summed Kestrel fee."""

    rows: Sequence[BulkRow]
    fee: int


def decode_bulk_batch(
    calls: Sequence[Call],
    allowed: Allowed,
    shown_total: int,
    expect: BulkExpect,
) -> DecodedBatch:
    """Bulk mode (one atomic wallet batch for many cards, USDG only): USDG approvals to allowed depositories first,
    then exactly one depositErc20 per row in row order (depositor = buyer, token = USDG, amount and deposit id = the
    row's), then at most one USDG fee transfer to the fee Safe of exactly the summed fee. Per depository the approvals
    must equal the deposits into it, and deposits plus fee must not exceed the total shown. One line per call."""

    def refuse(why: str) -> DecodeRefused:
        return DecodeRefused(why)

    _check_shapes(calls)
    rows = list(expect.rows)
    if len(rows) == 0 or len(rows) > BULK_MAX_ROWS:
        raise refuse("unexpected number of rows")
    if len(calls) < len(rows) + 1 or len(calls) > len(rows) * 2 + 1:
        raise refuse("unexpected number of calls")

    def is_depository(a: str) -> bool:
        return any(_eq(x, a) for x in allowed.depositories)

    lines: list[Line] = []
    approved_to: dict[str, int] = {}
    deposited_to: dict[str, int] = {}
    row = 0
    deposited = 0
    fee = 0
    fees = 0
    for call in calls:
        if call.value != 0:
            raise refuse("sends ETH")
        if _eq(call.to, allowed.usdg):
            try:
                name, words = _decode(_ERC20, call.data)
            except _BadData:
                raise refuse("unknown USDG call") from None
            if name == "approve":
                spender, amount = _address(words[0]), _uint(words[1])
                if not is_depository(spender):
                    raise refuse("approval for an unknown spender")
                if row > 0:
                    raise refuse("approval after a deposit")
                k = spender.lower()
                approved_to[k] = approved_to.get(k, 0) + amount
                lines.append(Line("approve", amount))
            elif name == "transfer":
                to, amount = _address(words[0]), _uint(words[1])
                if not _eq(to, allowed.fee_safe):
                    raise refuse("USDG sent to an unknown address")
                if row != len(rows):
                    raise refuse("fee before the last deposit")
                fees += 1
                if fees > 1:
                    raise refuse("more than one fee transfer")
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
            depositor, token = _address(words[0]), _address(words[1])
            amount, deposit_id = _uint(words[2]), _bytes32(words[3])
            if row >= len(rows):
                raise refuse("more deposits than rows")
            want = rows[row]
            if not _eq(depositor, allowed.buyer):
                raise refuse("deposit for someone else")
            if not _eq(token, allowed.usdg):
                raise refuse("deposit of another token")
            if not _eq(deposit_id, want.deposit_id):
                raise refuse(f"deposit {row + 1} is not for its row")
            if amount != want.amount:
                raise refuse(f"deposit {row + 1} amount differs from its row")
            if amount == 0:
                raise refuse("no deposit")
            k = call.to.lower()
            deposited_to[k] = deposited_to.get(k, 0) + amount
            deposited += amount
            row += 1
            lines.append(Line("deposit", amount))
        else:
            raise refuse("call to an unknown contract")
    if row != len(rows):
        raise refuse("fewer deposits than rows")
    for k, amount in approved_to.items():
        if amount != deposited_to.get(k, 0):
            raise refuse("approval differs from the deposits")
    for k, amount in deposited_to.items():
        if amount != approved_to.get(k, 0):
            raise refuse("approval differs from the deposits")
    if fee != expect.fee:
        raise refuse("fee differs from the summed fee")
    total_out = deposited + fee
    if total_out > shown_total:
        raise refuse("more than the total shown")
    return DecodedBatch(lines=lines, total_out=total_out)


@dataclass(frozen=True)
class TopupSource:
    name: str
    token: str
    symbol: str
    decimals: int


#: The chains a top-up may come from, with the token and decimals pinned here (SDK-03): never read from the response
#: being checked. Same table as TOPUP_SOURCES in the TypeScript decode (the vectors pin both).
TOPUP_SOURCES: Mapping[int, TopupSource] = {
    8453: TopupSource("Base", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "USDC", 6),
    42161: TopupSource("Arbitrum", "0xaf88d065e77c8cc2239327c5edb3a432268e5831", "USDC", 6),
    1: TopupSource("Ethereum", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "USDC", 6),
    56: TopupSource("BNB Chain", "0x55d398326f99059ff775485246999027b3197955", "USDT", 18),
}


def topup_source(chain_id: Any) -> TopupSource | None:
    return TOPUP_SOURCES.get(chain_id) if _is_int(chain_id) else None


@dataclass(frozen=True)
class DecodedTopup(DecodedBatch):
    source: TopupSource | None = None


def decode_topup_batch(
    calls: Sequence[Call],
    buyer: str,
    depositories: Sequence[str],
    deposit_id: str | None,
    shown_amount_in: int,
    wallet_chain_id: int,
) -> DecodedTopup:
    """Top-up mode (signed on the source chain): approve + depositErc20 of the PINNED token for ``wallet_chain_id`` (the
    chain the wallet itself is on, not the one the response names), every call for that chain, no fee, the deposit
    carrying ``deposit_id``, and no more than ``shown_amount_in`` (in the pinned token's base units)."""
    _check_shapes(calls)
    source = topup_source(wallet_chain_id)
    if source is None:
        raise DecodeRefused("top-up from a chain that is not supported")
    for c in calls:
        if not (_is_int(c.chain_id) and c.chain_id == wallet_chain_id):
            raise DecodeRefused("call for another chain")
    allowed = Allowed(
        buyer=buyer,
        usdg=source.token,
        depositories=depositories,
        fee_safe="0x0000000000000000000000000000000000000000",
        deposit_id=deposit_id,
    )
    d = decode_checkout_batch(calls, allowed, shown_amount_in, "USDG")
    if any(line.kind == "fee" for line in d.lines):
        raise DecodeRefused("a top-up carries no fee")
    return DecodedTopup(lines=d.lines, total_out=d.total_out, source=source)
