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

from .decode import Allowed, Call, DecodedBatch, decode_checkout_batch

PayWith = Literal["USDG", "ETH"]


class Product(TypedDict):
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
    batchHash: str
    calls: list[WireCall]


class Order(_OrderBase, total=False):
    ethUsdPrice8: str


class Topup(TypedDict):
    topupId: str
    buyer: str
    originChainId: int
    token: str
    usdgMicros: str
    amountIn: str
    decimals: int
    relayRequestId: str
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


def _urllib_transport(method: str, url: str, headers: dict[str, str], body: bytes | None) -> Response:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:  # noqa: S310 (the base URL is the caller's)
            return Response(res.status, res.read())
    except urllib.error.HTTPError as e:
        return Response(e.code, e.read())


class Kestrel:
    def __init__(self, base_url: str, api_key: str | None = None, transport: Transport | None = None) -> None:
        self._base = base_url.rstrip("/")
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

    def topup(
        self, *, buyer: str, origin_chain_id: int, amount_usd: str, idempotency_key: str | None = None
    ) -> Topup:
        body = {"buyer": buyer, "originChainId": origin_chain_id, "amountUsd": amount_usd}
        return self._req("POST", "/v1/topup/quote", body, idempotency_key)

    def get_topup(self, topup_id: str) -> Topup:
        return self._req("GET", f"/v1/topup/{urllib.parse.quote(topup_id, safe='')}")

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


def _to_calls(calls: Sequence[WireCall]) -> list[Call]:
    return [Call(to=c["to"], data=c["data"], value=int(c["value"])) for c in calls]


def verify_order(order: Order, buyer: str, fee_safe: str) -> DecodedBatch:
    """Check an order's calls before asking anyone to sign: only USDG, the Relay depository and the fee Safe, for this
    buyer, and no more than the amount shown. Raises DecodeRefused otherwise. Returns the lines to show."""
    allowed = Allowed(
        buyer=buyer, usdg=ROBINHOOD["usdg"], depositories=[ROBINHOOD["relayDepository"]], fee_safe=fee_safe
    )
    return decode_checkout_batch(_to_calls(order["calls"]), allowed, int(order["pay"]["amount"]), order["pay"]["asset"])


def verify_topup(t: Topup, buyer: str) -> DecodedBatch:
    """The same check for a top-up signed on the source chain."""
    allowed = Allowed(
        buyer=buyer,
        usdg=t["token"],
        depositories=[ROBINHOOD["relayDepository"]],
        fee_safe="0x0000000000000000000000000000000000000000",
    )
    return decode_checkout_batch(_to_calls(t["calls"]), allowed, int(t["amountIn"]))
