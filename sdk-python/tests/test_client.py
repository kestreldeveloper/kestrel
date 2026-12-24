"""The client against a fake transport: paths, headers, bodies, errors and the verify helpers. No network."""

import json
import unittest
from pathlib import Path

from kestrel import DecodeRefused, Kestrel, KestrelApiError, Product, Response, verify_order, verify_topup

VECTORS = {v["name"]: v for v in json.loads((Path(__file__).parent / "vectors.json").read_text())}
BUYER = "0x1111111111111111111111111111111111111111"
SAFE = "0x00000000000000000000000000000000000fee05"


class Recorder:
    def __init__(self, status: int = 200, body: object = None) -> None:
        self.status = status
        self.body = body if body is not None else {}
        self.calls: list[tuple[str, str, dict[str, str], object]] = []

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url, headers, json.loads(body) if body else None))
        raw = self.body if isinstance(self.body, bytes) else json.dumps(self.body).encode()
        return Response(self.status, raw)


def order_from(vector: dict, total: str) -> dict:
    return {
        "orderId": "ord_1",
        "status": "built",
        "lockedUntil": "2026-12-19T12:00:00Z",
        "fees": {},
        "pay": {"asset": vector["unit"], "amount": total, "decimals": 6},
        "relayRequestId": "0x00",
        "depositId": "".join(vector["allowed"]["depositId"]),
        "batchHash": "0x00",
        "calls": [{**c, "data": "".join(c["data"])} for c in vector["calls"]],
    }


class ClientTests(unittest.TestCase):
    def test_get_catalog_with_key(self) -> None:
        t = Recorder(body={"products": [], "kestrelFeeBps": 150, "payWith": ["USDG"], "topupSources": []})
        k = Kestrel("https://api.example.test/", api_key="test-key", transport=t)
        self.assertEqual(k.catalog()["kestrelFeeBps"], 150)
        method, url, headers, body = t.calls[0]
        self.assertEqual((method, url, body), ("GET", "https://api.example.test/v1/catalog", None))
        self.assertEqual(headers["authorization"], "Bearer test-key")
        self.assertNotIn("content-type", headers)

    def test_product_rules_are_optional(self) -> None:
        self.assertIn("rules", Product.__optional_keys__)
        self.assertIn("expiryMonths", Product.__required_keys__)

    def test_quote_body_and_idempotency_key(self) -> None:
        t = Recorder(body={"orderId": "ord_1"})
        k = Kestrel("https://api.example.test", transport=t)
        k.quote(
            buyer=BUYER,
            product_id="visa-us-virtual",
            amount_usd="50",
            recipient_email="a@example.test",
            pay_with="USDG",
            idempotency_key="quote-0001",
        )
        method, url, headers, body = t.calls[0]
        self.assertEqual((method, url), ("POST", "https://api.example.test/v1/checkout/quote"))
        self.assertEqual(
            body,
            {
                "buyer": BUYER,
                "productId": "visa-us-virtual",
                "amountUsd": "50",
                "recipientEmail": "a@example.test",
                "payWith": "USDG",
            },
        )
        self.assertEqual(headers["idempotency-key"], "quote-0001")
        self.assertEqual(headers["content-type"], "application/json")
        self.assertNotIn("authorization", headers)

    def test_paths_are_escaped(self) -> None:
        t = Recorder(body={})
        k = Kestrel("https://api.example.test", transport=t)
        k.order("ord/../x")
        k.get_topup("top 1")
        self.assertEqual(t.calls[0][1], "https://api.example.test/v1/checkout/ord%2F..%2Fx")
        self.assertEqual(t.calls[1][1], "https://api.example.test/v1/topup/top%201")

    def test_topup_and_submitted(self) -> None:
        t = Recorder(status=202, body={"orderId": "ord_1", "txHashes": ["0xab"]})
        k = Kestrel("https://api.example.test", transport=t)
        k.topup(buyer=BUYER, origin_chain_id=8453, amount_usd="25")
        self.assertEqual(t.calls[0][3], {"buyer": BUYER, "originChainId": 8453, "amountUsd": "25"})
        out = k.submitted("ord_1", ["0xab"], user_op_hash="0xcd")
        self.assertEqual(out["txHashes"], ["0xab"])
        self.assertEqual(t.calls[1][1], "https://api.example.test/v1/checkout/ord_1/submitted")
        self.assertEqual(t.calls[1][3], {"txHashes": ["0xab"], "userOpHash": "0xcd"})

    def test_api_error_carries_code_and_message(self) -> None:
        t = Recorder(status=409, body={"error": {"code": "CONFLICT", "message": "Already submitted."}})
        k = Kestrel("https://api.example.test", transport=t)
        with self.assertRaises(KestrelApiError) as ctx:
            k.order("ord_1")
        self.assertEqual((ctx.exception.status, ctx.exception.code, str(ctx.exception)), (409, "CONFLICT", "Already submitted."))

    def test_non_json_error(self) -> None:
        k = Kestrel("https://api.example.test", transport=Recorder(status=502, body=b"<html>bad gateway</html>"))
        with self.assertRaises(KestrelApiError) as ctx:
            k.catalog()
        self.assertEqual((ctx.exception.status, ctx.exception.code), (502, "HTTP"))

    def test_verify_order_accepts_good_and_refuses_bad(self) -> None:
        good = VECTORS["usdg good"]
        lines = verify_order(order_from(good, good["shownTotal"]), BUYER, SAFE)
        self.assertEqual(lines.total_out, int(good["expect"]["ok"]["totalOut"]))
        with self.assertRaises(DecodeRefused):
            verify_order(order_from(good, str(int(good["shownTotal"]) - 1)), BUYER, SAFE)
        with self.assertRaises(DecodeRefused) as ctx:
            verify_order(order_from(VECTORS["usdg fee to someone else"], good["shownTotal"]), BUYER, SAFE)
        self.assertEqual(ctx.exception.why, "USDG sent to an unknown address")
        eth = VECTORS["eth good"]
        self.assertEqual(verify_order(order_from(eth, eth["shownTotal"]), BUYER, SAFE).total_out, int(eth["shownTotal"]))

    def test_verify_topup_uses_the_pinned_source_and_has_no_fee(self) -> None:
        good = VECTORS["topup: good"]
        t = {
            "originChainId": 42161,
            "token": "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
            "decimals": 6,
            "amountIn": good["shownTotal"],
            "depositId": "".join(good["allowed"]["depositId"]),
            "calls": [{**c, "data": "".join(c["data"])} for c in good["calls"]],
        }
        self.assertEqual(verify_topup(t, BUYER, 42161).total_out, 50_200_000)
        fee = VECTORS["topup: a fee transfer to the zero address"]
        t2 = {**t, "calls": [{**c, "data": "".join(c["data"])} for c in fee["calls"]]}
        with self.assertRaises(DecodeRefused) as ctx:  # a fee transfer has nowhere allowed to go on a top-up
            verify_topup(t2, BUYER, 42161)
        self.assertEqual(ctx.exception.why, "a top-up carries no fee")

    def test_base_url_must_be_https_except_localhost(self) -> None:
        with self.assertRaises(ValueError):
            Kestrel("http://api.example.test", transport=Recorder())
        Kestrel("http://127.0.0.1:8787", transport=Recorder())
        Kestrel("http://localhost:8787", transport=Recorder())


if __name__ == "__main__":
    unittest.main()
