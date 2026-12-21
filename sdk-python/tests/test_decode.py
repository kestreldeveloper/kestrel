"""Replays tests/vectors.json (produced by the TypeScript decode check) through the Python port.

Every case is in wire form: the calls and the shown total go through calls_from_wire / amount_from_wire first, as the
TypeScript side ran callsFromWire / amountFromWire. app/src/shared/decode.test.ts replays the same file through the
server's TypeScript copy, so the two ports agree on every case, malformed input included (audit SDK-04, L-5)."""

import json
import unittest
from pathlib import Path

from kestrel.decode import (
    Allowed,
    BulkExpect,
    BulkRow,
    Call,
    DecodeRefused,
    amount_from_wire,
    calls_from_wire,
    contract_from_wire,
    decode_bulk_batch,
    decode_checkout_batch,
    decode_topup_batch,
)

VECTORS = json.loads((Path(__file__).parent / "vectors.json").read_text())


def _allowed(a: dict) -> Allowed:
    return Allowed(
        buyer=a["buyer"],
        usdg=a["usdg"],
        depositories=a["depositories"],
        fee_safe=a["feeSafe"],
        checkout=a.get("checkout"),
        deposit_id="".join(a["depositId"]) if a.get("depositId") else None,
    )


def _joined(w: dict) -> dict:
    """vectors.json stores bytes32 order fields as two halves (see gen_vectors.ts)."""
    o = dict(w["order"])
    o["orderId"] = "".join(o["orderId"])
    o["relayRequestId"] = "".join(o["relayRequestId"])
    return {**w, "order": o}


def _bulk(b: dict) -> BulkExpect:
    """Bulk deposit ids are stored as two halves too."""
    return BulkExpect(
        rows=[BulkRow(deposit_id="".join(r["depositId"]), amount=int(r["amount"])) for r in b["rows"]],
        fee=int(b["fee"]),
    )


def _wire_calls(v: dict) -> list[dict]:
    """Calldata is stored as [selector, word, ...] (see gen_vectors.ts); join it back, keep everything else as sent."""
    return [{**c, "data": "".join(c["data"])} if isinstance(c.get("data"), list) else c for c in v["calls"]]


def _calls(v: dict) -> list[Call]:
    return calls_from_wire(_wire_calls(v))


class DecodeParity(unittest.TestCase):
    def test_there_are_vectors_for_both_units_and_both_outcomes(self) -> None:
        self.assertGreaterEqual(len(VECTORS), 30)
        self.assertEqual({v["unit"] for v in VECTORS}, {"USDG", "ETH"})
        self.assertTrue(any("ok" in v["expect"] for v in VECTORS))
        self.assertTrue(any("refused" in v["expect"] for v in VECTORS))

    def test_same_answer_as_typescript(self) -> None:
        for v in VECTORS:
            with self.subTest(v["name"]):
                want = v["expect"]
                try:
                    calls = calls_from_wire(_wire_calls(v))
                    shown = amount_from_wire(v["shownTotal"], "the total shown")
                    a = _allowed(v["allowed"])
                    if "topup" in v:
                        got = decode_topup_batch(
                            calls, a.buyer, a.depositories, a.deposit_id, shown, v["topup"]["walletChainId"]
                        )
                    elif "bulk" in v:
                        got = decode_bulk_batch(calls, a, shown, _bulk(v["bulk"]))
                    else:
                        mode = contract_from_wire(_joined(v["contract"])) if "contract" in v else None
                        got = decode_checkout_batch(calls, a, shown, v["unit"], mode)
                except DecodeRefused as e:
                    self.assertIn("refused", want, f"refused ({e.why}) but TypeScript accepted")
                    self.assertEqual(e.why, want["refused"])
                    continue
                self.assertIn("ok", want, "accepted but TypeScript refused")
                self.assertEqual(got.total_out, int(want["ok"]["totalOut"]))
                self.assertEqual(
                    [(line.kind, line.amount) for line in got.lines],
                    [(line["kind"], int(line["amount"])) for line in want["ok"]["lines"]],
                )

    def test_there_are_contract_mode_vectors_both_ways(self) -> None:
        c = [v for v in VECTORS if "contract" in v]
        self.assertGreaterEqual(len(c), 40)
        self.assertTrue(any("ok" in v["expect"] for v in c))
        self.assertTrue(any("refused" in v["expect"] for v in c))
        good = next(v for v in c if v["name"] == "contract: good")
        self.assertEqual([x["kind"] for x in good["expect"]["ok"]["lines"]], ["permit", "deposit", "fee"])

    def test_there_are_bulk_vectors_both_ways(self) -> None:
        b = [v for v in VECTORS if "bulk" in v]
        self.assertGreaterEqual(len(b), 20)
        self.assertTrue(any("ok" in v["expect"] for v in b))
        self.assertTrue(any("refused" in v["expect"] for v in b))
        good = next(v for v in b if v["name"] == "bulk: good")
        self.assertEqual(
            [x["kind"] for x in good["expect"]["ok"]["lines"]], ["approve", "deposit", "deposit", "deposit", "fee"]
        )

    def test_chain_id_must_be_the_number(self) -> None:
        v = next(x for x in VECTORS if x["name"] == "contract: good")
        w = _joined(v["contract"])
        w["permitTypedData"] = {**w["permitTypedData"], "domain": {**w["permitTypedData"]["domain"], "chainId": "4663"}}
        calls = _calls(v)
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch(calls, _allowed(v["allowed"]), int(v["shownTotal"]), "USDG", contract_from_wire(w))
        self.assertEqual(ctx.exception.why, "permit for another chain")

    def test_depositNative_in_a_usdg_batch_message(self) -> None:
        v = next(x for x in VECTORS if x["name"] == "usdg depositNative in a USDG batch")
        self.assertEqual(v["expect"], {"refused": "not a USDG deposit"})

    def test_refusal_message_is_plain(self) -> None:
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch([], _allowed(VECTORS[0]["allowed"]), 1)
        self.assertEqual(str(ctx.exception), "Will not ask for a signature: unexpected number of calls")


    def test_there_are_malformed_negative_topup_and_fuzz_vectors(self) -> None:
        names = {v["name"] for v in VECTORS}
        for n in ("eth M-2 shape (N+K, fee, -K)", "wire value underscore", "wire data odd length", "no deposit id given"):
            self.assertIn(n, names)
        self.assertGreaterEqual(sum(1 for v in VECTORS if "topup" in v), 8)
        self.assertGreaterEqual(sum(1 for v in VECTORS if v["name"].startswith("fuzz ")), 500)

    def test_a_negative_int_built_by_hand_is_refused_by_the_decode_itself(self) -> None:
        v = next(x for x in VECTORS if x["name"] == "eth good")
        calls = _calls(v)
        bad = [calls[0], Call(to=calls[1].to, data=calls[1].data, value=-1)]
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch(bad, _allowed(v["allowed"]), 10**30, "ETH")
        self.assertEqual(ctx.exception.why, "call value out of range")
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch([Call(calls[0].to, calls[0].data, True)], _allowed(v["allowed"]), 10**30, "ETH")
        self.assertEqual(ctx.exception.why, "call value out of range")


if __name__ == "__main__":
    unittest.main()
