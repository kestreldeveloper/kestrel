"""A small typed client for the Kestrel REST API, mirroring sdk/src/index.ts.

Money is USD with 6 decimals, as strings. The API returns the calls the buyer signs; Kestrel never signs for anyone.
Run verify_order (or verify_topup) on them before asking anyone to sign.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Literal, Sequence, TypedDict

from .decode import (
    Allowed,
    DecodedBatch,
    DecodedTopup,
    DecodeRefused,
    amount_from_wire,
    calls_from_wire,
    decode_checkout_batch,
    decode_topup_batch,
    topup_source,
)

PayWith = Literal["USDG", "ETH"]


class _ProductRules(TypedDict, total=False):
    #: The part of feeFlatMicros every load pays. Absent for one-step cards and in answers of older API versions.
    loadFeeFlatMicros: str
    #: The Provider's rules and bank fees, to show before payment. Absent in answers of older API versions.
    rules: str


class Product(_ProductRules):
    id: str
    network: str
    region: str
    minUsdMicros: str
    maxUsdMicros: str
    feeBps: int
    feeFlatMicros: str
    applePay: bool
    expiryMonths: int


class TopupSource(TypedDict):
    chainId: int
    name: str
    token: str
    symbol: str
    decimals: int


class Catalog(TypedDict):
    products: list[Product]
    kestrelFeeBps: int
    payWith: list[PayWith]
    topupSources: list[TopupSource]


class WireCall(TypedDict, total=False):
    to: str
    data: str
    value: str
    chainId: int


class Fees(TypedDict):
    cardMicros: str
    providerFeeMicros: str
    relayFeeMicros: str
    kestrelFeeMicros: str
    totalMicros: str
    maxTotalMicros: str


class Pay(TypedDict):
    asset: PayWith
    amount: str
    decimals: int


class _OrderBase(TypedDict):
    orderId: str
    status: str
    lockedUntil: str
    fees: Fees
    pay: Pay
    relayRequestId: str
    calls: list[WireCall]


class Order(_OrderBase, total=False):
    #: The card product. Absent in answers of older API versions.
    productId: str
    #: GET only: the quote is no longer kept, or the order is one card of a bulk batch (paid as a whole). The answer
    #: then says where the order is and cannot be paid: ``calls`` is empty, ``contract``, ``depositId`` and
    #: ``batchHash`` are absent, and the verify functions refuse it.
    quoteExpired: bool
    #: The Relay deposit id (protocol order id) every deposit call carries: which Relay order the money pays. Always
    #: set on a quote; absent with ``quoteExpired``, as is ``batchHash``.
    depositId: str
    batchHash: str
    ethUsdPrice8: str
    #: Two-step card Provider: "card" is the order you quoted; with ``topupRequired`` it pays the issue invoice only
    #: (no Kestrel fee) and the face value is a second payment (``card_topup``) once the card is issued. "topup" is a
    #: payment onto the card (the first one, or any later one), ``parentOrderId`` = the card order.
    leg: str
    parentOrderId: str
    topupRequired: bool
    topupEstimate: dict
    #: Shown with a two-step card quote: the card is issued first and loaded by a second payment.
    topupNote: str
    #: GET only: where the order is now. For a two-step card, ``progress["topup"]`` has ``due`` (the first top-up is
    #: still to pay), ``available`` (a top-up can be built now), ``credited`` and ``latest``. There is no deadline.
    progress: dict


class Topup(TypedDict):
    topupId: str
    buyer: str
    originChainId: int
    token: str
    usdgMicros: str
    amountIn: str
    decimals: int
    relayRequestId: str
    #: The Relay deposit id the deposit call carries.
    depositId: str
    batchHash: str
    calls: list[WireCall]


class Submitted(TypedDict, total=False):
    orderId: str
    txHashes: list[str]
    duplicate: bool


class KestrelApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


#: Robinhood Chain addresses the decode check allows (USDG and the Relay depository).
ROBINHOOD = {
    "chainId": 4663,
    "usdg": "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
    "relayDepository": "0x4cd00e387622c35bddb9b4c962c136462338bc31",
}


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes


#: (method, url, headers, body) -> Response. The default uses urllib; tests pass their own.
Transport = Callable[[str, str, dict[str, str], "bytes | None"], Response]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: urllib would resend the Authorization header to whatever host it names."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _urllib_transport(method: str, url: str, headers: dict[str, str], body: bytes | None) -> Response:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with _OPENER.open(req, timeout=30) as res:  # the base URL is the caller's
            return Response(res.status, res.read())
    except urllib.error.HTTPError as e:
        # a 3xx lands here too (not followed) and is returned as an error status
        try:
            return Response(e.code, e.read())
        finally:
            e.close()


_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _check_base_url(base_url: str) -> str:
    """https only, except a local development host: the API key must not travel in clear text."""
    u = urllib.parse.urlsplit(base_url)
    if u.scheme == "https" and u.hostname:
        return base_url.rstrip("/")
    if u.scheme == "http" and u.hostname in _LOCAL_HOSTS:
        return base_url.rstrip("/")
    raise ValueError("base_url must be https:// (http:// only for localhost)")


class Kestrel:
    def __init__(self, base_url: str, api_key: str | None = None, transport: Transport | None = None) -> None:
        self._base = _check_base_url(base_url)
        self._key = api_key
        self._send = transport or _urllib_transport

    def _req(self, method: str, path: str, body: Any = None, idempotency_key: str | None = None) -> Any:
        headers: dict[str, str] = {"accept": "application/json"}
        data: bytes | None = None
        if body is not None:
            headers["content-type"] = "application/json"
            data = json.dumps(body).encode()
        if self._key:
            headers["authorization"] = f"Bearer {self._key}"
        if idempotency_key:
            headers["idempotency-key"] = idempotency_key
        res = self._send(method, f"{self._base}{path}", headers, data)
        try:
            parsed = json.loads(res.body) if res.body else None
        except ValueError:
            parsed = None
        if not 200 <= res.status < 300:
            err = (parsed or {}).get("error", {}) if isinstance(parsed, dict) else {}
            raise KestrelApiError(res.status, err.get("code", "HTTP"), err.get("message", f"HTTP {res.status}"))
        return parsed

    def catalog(self) -> Catalog:
        return self._req("GET", "/v1/catalog")

    def quote(
        self,
        *,
        buyer: str,
        product_id: str,
        amount_usd: str,
        recipient_email: str,
        cardholder_name: str | None = None,
        pay_with: PayWith | None = None,
        idempotency_key: str | None = None,
    ) -> Order:
        body: dict[str, Any] = {
            "buyer": buyer,
            "productId": product_id,
            "amountUsd": amount_usd,
            "recipientEmail": recipient_email,
        }
        if cardholder_name is not None:
            body["cardholderName"] = cardholder_name
        if pay_with is not None:
            body["payWith"] = pay_with
        return self._req("POST", "/v1/checkout/quote", body, idempotency_key)

    def order(self, order_id: str) -> Order:
        return self._req("GET", f"/v1/checkout/{urllib.parse.quote(order_id, safe='')}")

    def card_topup(
        self,
        order_id: str,
        *,
        buyer: str,
        pay_with: PayWith | None = None,
        amount_usd: str | None = None,
        idempotency_key: str | None = None,
    ) -> Order:
        """A top-up of a two-step card (``order(...)["progress"]["topup"]["available"]``). The first one puts the face
        value on the card (leave ``amount_usd`` out); after that the payer may top it up again with an ``amount_usd`` of
        their choice, within the daily caps. Only the card order's payer. Check it with verify_card_topup before signing
        (for a repeat top-up, ``card_micros`` is its amount)."""
        body: dict[str, Any] = {"buyer": buyer}
        if pay_with is not None:
            body["payWith"] = pay_with
        if amount_usd is not None:
            body["amountUsd"] = amount_usd
        path = f"/v1/checkout/{urllib.parse.quote(order_id, safe='')}/topup"
        return self._req("POST", path, body, idempotency_key)

    def topup(
        self, *, buyer: str, origin_chain_id: int, amount_usd: str, idempotency_key: str | None = None
    ) -> Topup:
        body = {"buyer": buyer, "originChainId": origin_chain_id, "amountUsd": amount_usd}
        return self._req("POST", "/v1/topup/quote", body, idempotency_key)

    def get_topup(self, topup_id: str) -> Topup:
        return self._req("GET", f"/v1/topup/{urllib.parse.quote(topup_id, safe='')}")

    def receipt_proof(self, order_id: str) -> dict:
        """The Merkle proof of a landed order's receipt; check it with receipts.verify_receipt_on_chain."""
        return self._req("GET", f"/v1/receipts/{urllib.parse.quote(order_id, safe='')}/proof")

    def submitted(
        self,
        order_id: str,
        tx_hashes: Sequence[str],
        user_op_hash: str | None = None,
        idempotency_key: str | None = None,
    ) -> Submitted:
        """Report the payment transaction(s): one hash for USDG, two (deposit and fee) for ETH."""
        body: dict[str, Any] = {"txHashes": list(tx_hashes)}
        if user_op_hash is not None:
            body["userOpHash"] = user_op_hash
        path = f"/v1/checkout/{urllib.parse.quote(order_id, safe='')}/submitted"
        return self._req("POST", path, body, idempotency_key) or {}


def _deposit_id_for(from_response: Any, expect_deposit_id: str | None) -> str:
    """The deposit id to bind the deposit to: the response's, which must equal ``expect_deposit_id`` when the caller
    already holds one. The first quote's id is still the API's word: see the SDK README, "What the check cannot see"."""
    if not isinstance(from_response, str):
        raise DecodeRefused("no deposit id to check the deposit against")
    if expect_deposit_id is not None and from_response.lower() != expect_deposit_id.lower():
        raise DecodeRefused("deposit is not for this order")
    return from_response


KESTREL_FEE_BPS = 150
"""The Kestrel fee rate the SDK holds the API to unless ``max_fee_bps`` is passed: 150 bps (1.5% of the card), the rate
the catalog publishes. Pinned here so a dishonest or compromised API cannot raise it (SDK-05)."""


def _check_fee(
    d: DecodedBatch, order: Order, asset: str, max_fee_bps: int | None, card_micros: Any, want_asset: str | None
) -> DecodedBatch:
    """SDK-05, as the TS SDK's checkFee: the fee is at most the pinned rate of the deposit (which is worth at least the
    card; 1% slack for the ETH price, plus one unit of rounding), and with ``card_micros`` on a USDG order at most
    ceil(card x bps / 10000) exactly, with the response's card amount equal to the one asked for."""
    bps = KESTREL_FEE_BPS if max_fee_bps is None else max_fee_bps
    if type(bps) is not int or not 0 <= bps <= 1000:
        raise DecodeRefused("fee rate to check against is not valid")
    if want_asset is not None and want_asset != asset:
        raise DecodeRefused("order is paid in another asset")
    deposited = sum(l.amount for l in d.lines if l.kind == "deposit")
    fee = sum(l.amount for l in d.lines if l.kind == "fee")
    if fee * 1_000_000 > deposited * bps * 101 + 1_000_000:
        raise DecodeRefused("fee above the Kestrel fee rate")
    if card_micros is not None:
        card = amount_from_wire(str(card_micros) if type(card_micros) is int else card_micros, "the card amount")
        fees = order.get("fees") if isinstance(order, dict) else None
        if amount_from_wire(fees.get("cardMicros") if isinstance(fees, dict) else None, "the card amount shown") != card:
            raise DecodeRefused("card amount differs from the one asked for")
        if asset == "USDG" and fee > (card * bps + 9_999) // 10_000:
            raise DecodeRefused("fee above the Kestrel fee rate")
    return d


def verify_order(
    order: Order,
    buyer: str,
    fee_safe: str,
    expect_deposit_id: str | None = None,
    *,
    max_fee_bps: int | None = None,
    card_micros: int | str | None = None,
    asset: Literal["USDG", "ETH"] | None = None,
) -> DecodedBatch:
    """Check an order's calls before asking anyone to sign: only USDG, the Relay depository and the fee Safe, for this
    buyer, every deposit paying the Relay order ``order["depositId"]`` (and ``expect_deposit_id`` when given), no more
    than the amount shown, and a fee no higher than KESTREL_FEE_BPS (or ``max_fee_bps``) of the order (SDK-05). Pass
    ``card_micros`` (the amount you asked for) so the fee is checked against the card itself, and ``asset`` so the unit
    is yours too. Values must be canonical decimal strings. Raises DecodeRefused otherwise."""
    if isinstance(order, dict) and order.get("quoteExpired"):
        raise DecodeRefused("this order has no quote to pay")
    want_asset = asset
    pay = order.get("pay") if isinstance(order, dict) else None
    asset = pay.get("asset") if isinstance(pay, dict) else None
    if asset not in ("USDG", "ETH"):
        raise DecodeRefused("unknown payment asset")
    allowed = Allowed(
        buyer=buyer,
        usdg=ROBINHOOD["usdg"],
        depositories=[ROBINHOOD["relayDepository"]],
        fee_safe=fee_safe,
        deposit_id=_deposit_id_for(order.get("depositId"), expect_deposit_id),
    )
    d = decode_checkout_batch(
        calls_from_wire(order.get("calls")), allowed, amount_from_wire(pay.get("amount"), "the total shown"), asset
    )
    return _check_fee(d, order, asset, max_fee_bps, card_micros, want_asset)


def _pinned(x: Any, what: str) -> int:
    """SDK-06, as the TS pinnedAmount: an int in [0, 2^256) or a canonical decimal string."""
    if type(x) is int:
        if x < 0 or x >= 2**256:
            raise DecodeRefused(f"{what} does not parse")
        return x
    return amount_from_wire(x, what)


def verify_card_topup(
    order: Order,
    buyer: str,
    fee_safe: str,
    *,
    parent_order_id: str,
    card_micros: int | str,
    card_payment_fee_micros: int | str = 0,
    credited_topups: int = 0,
    expect_deposit_id: str | None = None,
    max_fee_bps: int | None = None,
    asset: Literal["USDG", "ETH"] | None = None,
) -> DecodedBatch:
    """The check for a two-step card's second payment (from ``card_topup``), as the TS verifyCardTopup: everything
    verify_order checks, plus that it is a top-up of ``parent_order_id`` for the card amount you asked for, and that its
    fee is at most ``max_fee_bps`` (default KESTREL_FEE_BPS) of that amount (USDG; an ETH fee is bounded by its
    deposit). On the first top-up the first payment's fee (``card_payment_fee_micros``) counts toward the same limit;
    ``credited_topups`` is how many top-ups the card was credited with before this one
    (``progress["topup"]["credited"]`` of the card order), 0 (the stricter reading) when left out. A top-up with no
    fee line passes whatever was paid before. Raises DecodeRefused otherwise."""
    if not isinstance(order, dict) or order.get("leg") != "topup":
        raise DecodeRefused("not a top-up payment")
    parent = order.get("parentOrderId")
    if not isinstance(parent, str) or parent != parent_order_id:
        raise DecodeRefused("top-up of another card")
    d = verify_order(
        order,
        buyer,
        fee_safe,
        expect_deposit_id,
        max_fee_bps=max_fee_bps,
        card_micros=card_micros,
        asset=asset,
    )
    if type(credited_topups) is not int or credited_topups < 0:
        raise DecodeRefused("bad number of earlier top-ups")
    card_fee = _pinned(card_payment_fee_micros, "the fee already paid")
    paid = card_fee if credited_topups == 0 else 0
    card = _pinned(card_micros, "the card amount")
    fee = sum(l.amount for l in d.lines if l.kind == "fee")
    bps = KESTREL_FEE_BPS if max_fee_bps is None else max_fee_bps
    if order["pay"]["asset"] == "USDG" and fee > 0 and fee + paid > (card * bps + 9_999) // 10_000:
        raise DecodeRefused("fee above the Kestrel fee rate")
    return d


def verify_topup(t: Topup, buyer: str, wallet_chain_id: int, expect_deposit_id: str | None = None) -> DecodedTopup:
    """The same check for a top-up signed on the source chain. ``wallet_chain_id`` is the chain the buyer's wallet is
    on (from the wallet, not the response): token and decimals come from the pinned TOPUP_SOURCES for that chain, every
    call must be for it, and the response's own chain, token and decimals must agree with the pin."""
    source = topup_source(wallet_chain_id)
    if source is None:
        raise DecodeRefused("top-up from a chain that is not supported")
    origin = t.get("originChainId")
    if type(origin) is not int or origin != wallet_chain_id:
        raise DecodeRefused("top-up for another chain")
    token = t.get("token")
    if not isinstance(token, str) or token.lower() != source.token.lower():
        raise DecodeRefused("top-up of another token")
    decimals = t.get("decimals")
    if type(decimals) is not int or decimals != source.decimals:
        raise DecodeRefused("top-up token decimals differ")
    return decode_topup_batch(
        calls_from_wire(t.get("calls")),
        buyer,
        [ROBINHOOD["relayDepository"]],
        _deposit_id_for(t.get("depositId"), expect_deposit_id),
        amount_from_wire(t.get("amountIn"), "the amount shown"),
        wallet_chain_id,
    )
