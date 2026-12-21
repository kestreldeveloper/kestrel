"""Verifying Kestrel webhooks. Standard library only.

Each delivery carries ``kestrel-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, f"{t}.{raw_body}")>``, where
the key is the whole signing secret string (``whsec_...``). Verify against the RAW request body, before any JSON
parsing, and reject old timestamps so a captured delivery cannot be replayed later.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time
from typing import Optional, Union

DEFAULT_TOLERANCE_SEC = 300

_T = re.compile(r"^\d{1,12}$")
_V1 = re.compile(r"^[0-9a-f]{64}$")


def _bytes(body: Union[str, bytes, bytearray]) -> bytes:
    return body.encode("utf-8") if isinstance(body, str) else bytes(body)


def _hmac_hex(secret: str, t: int, body: Union[str, bytes, bytearray]) -> str:
    return hmac.new(secret.encode("utf-8"), f"{t}.".encode() + _bytes(body), hashlib.sha256).hexdigest()


def parse_signature_header(header: str) -> Optional[tuple[int, list[str]]]:
    """Returns (t, [v1 signatures]) or None when the header is malformed."""
    t: Optional[int] = None
    v1: list[str] = []
    for part in header.split(","):
        i = part.find("=")
        if i <= 0:
            return None
        k, v = part[:i].strip(), part[i + 1 :].strip()
        if k == "t":
            if not _T.match(v) or t is not None:
                return None
            t = int(v)
        elif k == "v1" and _V1.match(v):
            v1.append(v)
    if t is None or not v1:
        return None
    return t, v1


def sign_webhook(secret: str, t: int, body: Union[str, bytes, bytearray]) -> str:
    """The header value Kestrel sends (for tests and local tools)."""
    return f"t={t},v1={_hmac_hex(secret, t, body)}"


def verify_webhook(
    secret: str,
    header: Optional[str],
    body: Union[str, bytes, bytearray],
    tolerance: int = DEFAULT_TOLERANCE_SEC,
    now: Optional[int] = None,
) -> bool:
    """True when ``header`` is a valid signature of ``body`` with ``secret`` and its timestamp is within ``tolerance``
    seconds of ``now``. Never raises on bad input: a missing or malformed header is False."""
    if not secret or not header:
        return False
    parsed = parse_signature_header(header)
    if parsed is None:
        return False
    t, sigs = parsed
    if abs((int(time.time()) if now is None else now) - t) > tolerance:
        return False
    want = _hmac_hex(secret, t, body)
    ok = False
    for s in sigs:
        if hmac.compare_digest(s, want):
            ok = True
    return ok
