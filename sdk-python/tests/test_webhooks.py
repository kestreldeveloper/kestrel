"""Replays tests/webhook_vectors.json (made by the TypeScript SDK, the server's signer) through the Python port."""

import json
import unittest
from pathlib import Path

from kestrel.webhooks import parse_signature_header, sign_webhook, verify_webhook

DOC = json.loads((Path(__file__).parent / "webhook_vectors.json").read_text())


class WebhookParity(unittest.TestCase):
    def test_vectors_cover_both_outcomes(self) -> None:
        self.assertGreaterEqual(len(DOC["cases"]), 20)
        self.assertTrue(any(c["expect"] for c in DOC["cases"]))
        self.assertTrue(any(not c["expect"] for c in DOC["cases"]))

    def test_same_signature_as_typescript(self) -> None:
        self.assertEqual(sign_webhook(DOC["secret"], DOC["t"], DOC["body"]), DOC["header"])
        self.assertEqual(sign_webhook(DOC["secret"], DOC["t"], DOC["body"].encode()), DOC["header"])

    def test_same_verdict_as_typescript(self) -> None:
        for c in DOC["cases"]:
            with self.subTest(c["name"]):
                self.assertEqual(
                    verify_webhook(c["secret"], c["header"], c["body"], c["tolerance"], c["now"]), c["expect"]
                )
                self.assertEqual(
                    verify_webhook(c["secret"], c["header"], c["body"].encode("utf-8"), c["tolerance"], c["now"]),
                    c["expect"],
                )

    def test_default_now_refuses_an_old_delivery(self) -> None:
        self.assertFalse(verify_webhook(DOC["secret"], DOC["header"], DOC["body"]))

    def test_parse(self) -> None:
        self.assertIsNone(parse_signature_header("t=1"))
        self.assertEqual(parse_signature_header(f"t=5,v1={'a' * 64}"), (5, ["a" * 64]))


if __name__ == "__main__":
    unittest.main()
