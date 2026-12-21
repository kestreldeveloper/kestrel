"""Replays tests/vectors.json (produced by the TypeScript decode check) through the Python port."""

import json
import unittest
from pathlib import Path

from kestrel.decode import Allowed, Call, DecodeRefused, decode_checkout_batch

VECTORS = json.loads((Path(__file__).parent / "vectors.json").read_text())


def _allowed(a: dict) -> Allowed:
    return Allowed(
        buyer=a["buyer"],
        usdg=a["usdg"],
        depositories=a["depositories"],
        fee_safe=a["feeSafe"],
        checkout=a.get("checkout"),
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
                    got = decode_checkout_batch(calls, _allowed(v["allowed"]), int(v["shownTotal"]), v["unit"])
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

    def test_depositNative_in_a_usdg_batch_message(self) -> None:
        v = next(x for x in VECTORS if x["name"] == "usdg depositNative in a USDG batch")
        self.assertEqual(v["expect"], {"refused": "not a USDG deposit"})

    def test_refusal_message_is_plain(self) -> None:
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch([], _allowed(VECTORS[0]["allowed"]), 1)
        self.assertEqual(str(ctx.exception), "Will not ask for a signature: unexpected number of calls")


if __name__ == "__main__":
    unittest.main()
