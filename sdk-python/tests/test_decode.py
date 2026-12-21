"""Replays tests/vectors.json (produced by the TypeScript decode check) through the Python port."""

import json
import unittest
from pathlib import Path

from kestrel.decode import (
    Allowed,
    BulkExpect,
    BulkRow,
    Call,
    DecodeRefused,
    contract_from_wire,
    decode_bulk_batch,
    decode_checkout_batch,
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


class DecodeParity(unittest.TestCase):
    def test_there_are_vectors_for_both_units_and_both_outcomes(self) -> None:
        self.assertGreaterEqual(len(VECTORS), 30)
        self.assertEqual({v["unit"] for v in VECTORS}, {"USDG", "ETH"})
        self.assertTrue(any("ok" in v["expect"] for v in VECTORS))
        self.assertTrue(any("refused" in v["expect"] for v in VECTORS))

    def test_same_answer_as_typescript(self) -> None:
        for v in VECTORS:
            with self.subTest(v["name"]):
                calls = [Call(to=c["to"], data="".join(c["data"]), value=int(c["value"])) for c in v["calls"]]
                want = v["expect"]
                try:
                    if "bulk" in v:
                        got = decode_bulk_batch(calls, _allowed(v["allowed"]), int(v["shownTotal"]), _bulk(v["bulk"]))
                    else:
                        mode = contract_from_wire(_joined(v["contract"])) if "contract" in v else None
                        got = decode_checkout_batch(
                            calls, _allowed(v["allowed"]), int(v["shownTotal"]), v["unit"], mode
                        )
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
        calls = [Call(to=c["to"], data="".join(c["data"]), value=int(c["value"])) for c in v["calls"]]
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


if __name__ == "__main__":
    unittest.main()
