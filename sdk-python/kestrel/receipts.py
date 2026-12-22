"""Check a Kestrel receipt yourself (SECURITY.md "Receipt anchoring"). Standard library only.

GET /v1/receipts/{orderId}/proof returns the receipt fields, its leaf, the sibling path and the hour; ReceiptAnchor on
Robinhood Chain holds each hour's root. The leaf is rebuilt here from the fields (never taken from the API), the path is
folded with sorted pairs (OpenZeppelin MerkleProof), and the result must equal ReceiptAnchor.rootOf(hour) read from the
chain at the ReceiptAnchor address you hold (README deployments table), not the one in the response.

    leaf = keccak256(keccak256(abi.encode(bytes32 keccak256("kestrel.receipt.v1"), uint256 chainId,
           bytes16 orderId (32 hex after "ord_"), address payer, uint8 payWith (0 USDG, 1 ETH), uint256 amountIn,
           uint256 fee, bytes32 relayRequestId, bytes32 txHash (zero if none), uint64 landedAt)))

Python's hashlib has SHA3-256, not Ethereum's Keccak-256 (different padding), so Keccak-256 is implemented below and
pinned by tests/receipt_vectors.json (produced by the TypeScript SDK and the server).
"""

from __future__ import annotations

import json
import re
import urllib.request
from typing import Any, Callable, Mapping, Sequence

RECEIPT_LEAF_VERSION = "kestrel.receipt.v1"

# --- Keccak-256 (the original Keccak padding 0x01, as Ethereum uses) ---------------------------------------------

_RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]  # fmt: skip
_ROT = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
]
_M = (1 << 64) - 1


def _rol(x: int, n: int) -> int:
    return ((x << n) | (x >> (64 - n))) & _M if n else x


def _f(a: list[list[int]]) -> None:
    for rc in _RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        for x in range(5):
            for y in range(5):
                a[x][y] ^= d[x]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = _rol(a[x][y], _ROT[x][y])
        for x in range(5):
            for y in range(5):
                a[x][y] = b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y])
        a[0][0] ^= rc


def keccak256(data: bytes) -> bytes:
    rate = 136
    msg = bytearray(data)
    msg.append(0x01)
    while len(msg) % rate:
        msg.append(0)
    msg[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(msg), rate):
        block = msg[off : off + rate]
        for i in range(rate // 8):
            a[i % 5][i // 5] ^= int.from_bytes(block[8 * i : 8 * i + 8], "little")
        _f(a)
    out = b"".join(a[i % 5][i // 5].to_bytes(8, "little") for i in range(4))
    return out


def _hex(b: bytes) -> str:
    return "0x" + b.hex()


RECEIPT_LEAF_TAG = _hex(keccak256(RECEIPT_LEAF_VERSION.encode()))

# --- leaf --------------------------------------------------------------------------------------------------------

_ORDER_ID = re.compile(r"^ord_[0-9a-f]{32}$")
_ADDRESS = re.compile(r"^0x[0-9a-f]{40}$")
_HEX32 = re.compile(r"^0x[0-9a-f]{64}$")
_UINT = re.compile(r"^(0|[1-9][0-9]{0,77})$")


class ReceiptInvalid(ValueError):
    """The receipt or its proof does not hold together."""


def _is_int(x: Any) -> bool:
    return isinstance(x, int) and not isinstance(x, bool)


def check_receipt_fields(f: Mapping[str, Any]) -> None:
    def bad(what: str) -> None:
        raise ReceiptInvalid(f"receipt: bad {what}")

    if not _is_int(f.get("chainId")) or f["chainId"] <= 0 or f["chainId"] >= 2**53:
        bad("chainId")
    if not isinstance(f.get("orderId"), str) or not _ORDER_ID.match(f["orderId"]):
        bad("orderId")
    if not isinstance(f.get("payer"), str) or not _ADDRESS.match(f["payer"]):
        bad("payer")
    if f.get("payWith") not in ("USDG", "ETH"):
        bad("payWith")
    for k in ("amountIn", "fee"):
        v = f.get(k)
        if not isinstance(v, str) or not _UINT.match(v) or int(v) >= 2**256:
            bad(k)
    for k in ("relayRequestId", "txHash"):
        v = f.get(k)
        if not isinstance(v, str) or not _HEX32.match(v):
            bad(k)
    t = f.get("landedAt")
    if not _is_int(t) or t < 0 or t >= 2**53:
        bad("landedAt")


def _word(n: int) -> bytes:
    return n.to_bytes(32, "big")


def receipt_leaf(f: Mapping[str, Any]) -> str:
    """The double-hashed leaf of a receipt (0x-prefixed lower-case hex)."""
    check_receipt_fields(f)
    enc = b"".join(
        [
            bytes.fromhex(RECEIPT_LEAF_TAG[2:]),
            _word(f["chainId"]),
            bytes.fromhex(f["orderId"][4:]).ljust(32, b"\0"),  # bytes16, left-aligned
            bytes.fromhex(f["payer"][2:]).rjust(32, b"\0"),
            _word(0 if f["payWith"] == "USDG" else 1),
            _word(int(f["amountIn"])),
            _word(int(f["fee"])),
            bytes.fromhex(f["relayRequestId"][2:]),
            bytes.fromhex(f["txHash"][2:]),
            _word(f["landedAt"]),
        ]
    )
    return _hex(keccak256(keccak256(enc)))


def process_receipt_proof(leaf: str, proof: Sequence[str]) -> str:
    """Folds the sibling path from the leaf up, hashing each pair sorted (OpenZeppelin MerkleProof.processProof)."""
    acc = bytes.fromhex(leaf[2:])
    for p in proof:
        if not isinstance(p, str) or not _HEX32.match(p.lower()):
            raise ReceiptInvalid("bad proof element")
        q = bytes.fromhex(p[2:])
        acc = keccak256(acc + q if acc <= q else q + acc)
    return _hex(acc)


def verify_receipt_proof(p: Mapping[str, Any], order_id: str | None = None, chain_id: int | None = None) -> str:
    """Checks a proof response on its own (the leaf is the hash of `receipt` and the path reaches `root`).
    Says nothing about the chain: use verify_receipt_on_chain. Returns the rebuilt leaf."""
    if p.get("hour") is None:
        raise ReceiptInvalid("receipt not sealed yet (status pending)")
    if p.get("version") != RECEIPT_LEAF_VERSION:
        raise ReceiptInvalid(f"unknown receipt version {p.get('version')}")
    r = p.get("receipt")
    if not isinstance(r, Mapping):
        raise ReceiptInvalid("no receipt")
    if r.get("orderId") != p.get("orderId") or (order_id is not None and r.get("orderId") != order_id):
        raise ReceiptInvalid("receipt is for another order")
    if chain_id is not None and r.get("chainId") != chain_id:
        raise ReceiptInvalid("receipt is for another chain")
    if not _is_int(p["hour"]) or p["hour"] < 0:
        raise ReceiptInvalid("bad hour")
    leaf = receipt_leaf(r)
    if not isinstance(p.get("leaf"), str) or leaf != p["leaf"].lower():
        raise ReceiptInvalid("leaf is not the hash of the receipt")
    root = p.get("root")
    if not isinstance(root, str) or not _HEX32.match(root.lower()) or int(root, 16) == 0:
        raise ReceiptInvalid("bad or zero root")
    if process_receipt_proof(leaf, p.get("proof") or []) != root.lower():
        raise ReceiptInvalid("proof does not reach the root")
    return leaf


# --- the chain -------------------------------------------------------------------------------------------------

_SEL_ROOT_OF = _hex(keccak256(b"rootOf(uint64)"))[:10]
_SEL_IS_ANCHORED = _hex(keccak256(b"isAnchored(uint64)"))[:10]

#: (rpc_url, method, params) -> result. The default posts JSON-RPC with urllib; tests pass their own.
RpcCall = Callable[[str, str, list], Any]


def _urllib_rpc(url: str, method: str, params: list) -> Any:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, method="POST", headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as res:  # noqa: S310 (the caller's own RPC URL)
        out = json.loads(res.read())
    if "error" in out:
        raise RuntimeError(f"{method}: {out['error'].get('message')}")
    return out["result"]


def verify_receipt_on_chain(
    p: Mapping[str, Any],
    rpc_url: str,
    anchor: str,
    chain_id: int | None = None,
    block_tag: str = "safe",
    rpc: RpcCall | None = None,
    order_id: str | None = None,
) -> bool:
    """True when the receipt is in the root ReceiptAnchor (at `anchor`, the address you hold) has for its hour,
    read at `block_tag` (default "safe": the server counts an hour anchored only once the safe block holds it).
    Pass `order_id`, the order you asked about: without it a valid receipt of another order also passes.
    Raises ReceiptInvalid on a malformed response or a receipt of another order; False when the chain does not (yet) hold this root."""
    verify_receipt_proof(p, order_id=order_id, chain_id=chain_id)
    if not _ADDRESS.match(anchor.lower()):
        raise ReceiptInvalid("bad ReceiptAnchor address")
    call = rpc or _urllib_rpc
    arg = _word(p["hour"]).hex()

    def read(selector: str) -> str:
        return call(rpc_url, "eth_call", [{"to": anchor, "data": selector + arg}, block_tag])

    anchored = read(_SEL_IS_ANCHORED)
    if not isinstance(anchored, str) or int(anchored or "0x0", 16) != 1:
        return False
    root = read(_SEL_ROOT_OF)
    return isinstance(root, str) and root.lower() == p["root"].lower()
