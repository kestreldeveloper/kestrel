"""Replays tests/receipt_vectors.json (leaves from the TypeScript SDK, trees from the server) through the Python port,
and checks verify_receipt_on_chain against a stand-in JSON-RPC."""

import copy
import hashlib
import json
import unittest
from pathlib import Path

from kestrel.receipts import (
    RECEIPT_LEAF_TAG,
    ReceiptInvalid,
    keccak256,
    process_receipt_proof,
    receipt_leaf,
    verify_receipt_on_chain,
    verify_receipt_proof,
)

def _joined(v):
    """receipt_vectors.json stores 32-byte values as two halves (see gen_receipt_vectors.ts); join them back."""
    if isinstance(v, dict):
        return {k: _joined(x) for k, x in v.items()}
    if isinstance(v, list):
        v = [_joined(x) for x in v]
        if (
            len(v) == 2
            and all(isinstance(x, str) for x in v)
            and len(v[0]) == 34
            and v[0].startswith("0x")
            and len(v[1]) == 32
            and not v[1].startswith("0x")
        ):
            return v[0] + v[1]
    return v


V = _joined(json.loads((Path(__file__).parent / "receipt_vectors.json").read_text()))
ANCHOR = "0x00000000000000000000000000000000000a4c01"
ZERO = "0x" + "0" * 64


def proof_of(i: int, tree: int = 4) -> dict:
    t = V["trees"][tree]
    l = V["leaves"][i]
    return {
        "orderId": l["fields"]["orderId"],
        "status": "anchored",
        "chainId": 4663,
        "anchor": ANCHOR,
        "version": "kestrel.receipt.v1",
        "hour": 490600,
        "receipt": l["fields"],
        "leaf": l["leaf"],
        "proof": t["proofs"][i],
        "root": t["root"],
        "leafCount": len(t["leaves"]),
        "anchored": True,
        "anchorTx": None,
    }


def stand_in(root: str | None, calls: list):
    def rpc(url, method, params):
        calls.append((method, params))
        data = params[0]["data"]
        if data.startswith("0x" + keccak256(b"isAnchored(uint64)").hex()[:8]):
            return "0x" + ("1" if root is not None else "0").rjust(64, "0")
        return root or ZERO

    return rpc


class Keccak(unittest.TestCase):
    def test_known_answers(self):
        self.assertEqual(
            keccak256(b"").hex(), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        )
        self.assertNotEqual(keccak256(b"abc").hex(), hashlib.sha3_256(b"abc").hexdigest())  # not SHA3
        # longer than one 136-byte block
        self.assertEqual(len(keccak256(b"x" * 300)), 32)


class Vectors(unittest.TestCase):
    def test_tag_and_leaves(self):
        self.assertEqual(RECEIPT_LEAF_TAG, V["tag"])
        for l in V["leaves"]:
            self.assertEqual(receipt_leaf(l["fields"]), l["leaf"])

    def test_invalid_fields_refused(self):
        for c in V["invalid"]:
            with self.assertRaises(ReceiptInvalid, msg=c["why"]):
                receipt_leaf(c["fields"])

    def test_every_proof_folds_to_its_root(self):
        for t in V["trees"]:
            for i, leaf in enumerate(t["leaves"]):
                self.assertEqual(process_receipt_proof(leaf, t["proofs"][i]), t["root"])


class Verify(unittest.TestCase):
    def test_good_proof_on_chain_at_the_safe_block(self):
        p = proof_of(3)
        self.assertEqual(verify_receipt_proof(p, order_id=p["orderId"], chain_id=4663), V["leaves"][3]["leaf"])
        calls: list = []
        self.assertTrue(verify_receipt_on_chain(p, "http://rpc.invalid", ANCHOR, 4663, rpc=stand_in(p["root"], calls)))
        self.assertEqual([c[1][1] for c in calls], ["safe", "safe"])
        self.assertEqual(calls[0][1][0]["to"], ANCHOR)

    def test_on_chain_check_of_a_named_order(self):
        p = proof_of(3)
        calls: list = []
        rpc = stand_in(p["root"], calls)
        with self.assertRaises(ReceiptInvalid):
            verify_receipt_on_chain(p, "x", ANCHOR, rpc=rpc, order_id=V["leaves"][2]["fields"]["orderId"])
        self.assertEqual(calls, [])
        self.assertTrue(verify_receipt_on_chain(p, "x", ANCHOR, rpc=rpc, order_id=p["orderId"]))

    def test_chain_without_the_root(self):
        p = proof_of(2)
        self.assertFalse(verify_receipt_on_chain(p, "x", ANCHOR, rpc=stand_in(V["trees"][3]["root"], [])))
        self.assertFalse(verify_receipt_on_chain(p, "x", ANCHOR, rpc=stand_in(None, [])))

    def test_tampered_responses_raise(self):
        p = proof_of(1)
        bad = []
        for k, v in [
            ("leaf", V["leaves"][2]["leaf"]),
            ("proof", V["trees"][4]["proofs"][2]),
            ("root", ZERO),
            ("version", "kestrel.receipt.v2"),
            ("orderId", V["leaves"][2]["fields"]["orderId"]),
            ("hour", None),
        ]:
            q = copy.deepcopy(p)
            q[k] = v
            bad.append(q)
        q = copy.deepcopy(p)
        q["receipt"]["amountIn"] = "1"
        bad.append(q)
        for q in bad:
            with self.assertRaises(ReceiptInvalid):
                verify_receipt_proof(q)
        with self.assertRaises(ReceiptInvalid):
            verify_receipt_proof(p, chain_id=46630)


if __name__ == "__main__":
    unittest.main()
