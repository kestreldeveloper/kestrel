"""Replays tests/card_topup_vectors.json (made by the TypeScript SDK's verifyCardTopup) through the Python port."""

import json
import unittest
from pathlib import Path

from kestrel import DecodeRefused, Kestrel, Response, verify_card_topup, verify_order

VECTORS = json.loads((Path(__file__).parent / "card_topup_vectors.json").read_text())


def _join(h):
    return "".join(h) if isinstance(h, list) else h


def _unwire(v):
    o = dict(v["order"])
    for k in ("relayRequestId", "depositId", "batchHash"):
        o[k] = _join(o[k])
    o["calls"] = [{**c, "data": _join(c["data"])} for c in o["calls"]]
    check = dict(v["check"])
    if "depositId" in check:
        check["depositId"] = _join(check["depositId"])
    return o, check


def _run(v):
    order, c = _unwire(v)
    try:
        d = verify_card_topup(
            order,
            v["buyer"],
            v["feeSafe"],
            parent_order_id=c["parentOrderId"],
            card_micros=c["cardMicros"],
            card_payment_fee_micros=c.get("cardPaymentFeeMicros", 0),
            credited_topups=c.get("creditedTopups", 0),
            expect_deposit_id=c.get("depositId"),
            max_fee_bps=c.get("maxFeeBps"),
            asset=c.get("asset"),
        )
        return {"ok": {"lines": [{"kind": l.kind, "amount": str(l.amount)} for l in d.lines], "totalOut": str(d.total_out)}}
    except DecodeRefused as e:
        return {"refused": e.why}


class CardTopupParity(unittest.TestCase):
    def test_vectors_both_ways(self) -> None:
        self.assertGreaterEqual(sum(1 for v in VECTORS if "ok" in v["expect"]), 3)
        self.assertGreaterEqual(sum(1 for v in VECTORS if "refused" in v["expect"]), 8)

    def test_same_answer_as_typescript(self) -> None:
        for v in VECTORS:
            with self.subTest(v["name"]):
                self.assertEqual(_run(v), v["expect"])

    def test_an_order_without_its_quote_is_never_payable(self) -> None:
        v = next(v for v in VECTORS if "ok" in v["expect"])
        order, check = _unwire(v)
        gone = {k: x for k, x in order.items() if k not in ("depositId", "batchHash", "contract")}
        answer = {**gone, "quoteExpired": True, "calls": [], "progress": {"status": "issued"}}
        k = Kestrel("https://api.example.test", transport=lambda *_: Response(200, json.dumps(answer).encode()))
        read = k.order(order["orderId"])
        self.assertEqual(read["progress"]["status"], "issued")
        # refused by its mark, even when it carries the calls of a good payment
        for o in (read, {**order, "quoteExpired": True}):
            with self.assertRaisesRegex(DecodeRefused, "no quote to pay"):
                verify_order(o, v["buyer"], v["feeSafe"])
            with self.assertRaisesRegex(DecodeRefused, "no quote to pay"):
                verify_card_topup(
                    o,
                    v["buyer"],
                    v["feeSafe"],
                    parent_order_id=check["parentOrderId"],
                    card_micros=check["cardMicros"],
                )
        # and refused without the mark: there is nothing to sign
        for o in ({**order, "calls": []}, gone | {"calls": []}):
            with self.assertRaises(DecodeRefused):
                verify_order(o, v["buyer"], v["feeSafe"])

    def test_card_payment_with_no_fee_passes_verify_order(self) -> None:
        v = next(v for v in VECTORS if v["name"] == "not a top-up (the card payment)")
        order, _ = _unwire(v)
        d = verify_order(order, v["buyer"], v["feeSafe"], card_micros=50_000_000)
        self.assertFalse(any(l.kind == "fee" for l in d.lines))

    def test_client_posts_to_the_card_order(self) -> None:
        seen = []

        def transport(method, url, headers, body):
            seen.append((method, url, json.loads(body)))
            return Response(201, b'{"orderId":"ord_x","leg":"topup"}')

        k = Kestrel("https://api.example.test", transport=transport)
        self.assertEqual(k.card_topup("ord_1", buyer="0x" + "11" * 20)["leg"], "topup")
        self.assertEqual(seen[0][:2], ("POST", "https://api.example.test/v1/checkout/ord_1/topup"))
        self.assertEqual(seen[0][2], {"buyer": "0x" + "11" * 20})
        # a repeat top-up names its amount
        k.card_topup("ord_1", buyer="0x" + "11" * 20, amount_usd="25.50")
        self.assertEqual(seen[1][2], {"buyer": "0x" + "11" * 20, "amountUsd": "25.50"})


if __name__ == "__main__":
    unittest.main()
