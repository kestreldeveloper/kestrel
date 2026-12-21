"""Outside-audit PoCs (project audit SDK-01..04; repo audit M-2, L-3, L-4, L-5) ported with the outcome flipped: each
test passes only when the weakness is gone."""

import http.server
import threading
import unittest

from kestrel.client import ROBINHOOD, Kestrel, KestrelApiError, verify_order, verify_topup
from kestrel.decode import TOPUP_SOURCES, Allowed, Call, DecodeRefused, decode_checkout_batch

BUYER = "0x1111111111111111111111111111111111111111"
SAFE = "0x3333333333333333333333333333333333333333"
QUOTED_ID = "ab" * 32
ATTACKER_ID = "ee" * 32
DEP = ROBINHOOD["relayDepository"]


def word_addr(a: str) -> str:
    return a[2:].lower().rjust(64, "0")


def word_uint(n: int) -> str:
    return format(n, "064x")


def deposit_native(id_hex: str = QUOTED_ID, buyer: str = BUYER) -> str:
    return "0x49290c1c" + word_addr(buyer) + id_hex


def deposit_erc20(token: str, amount: int, id_hex: str) -> str:
    return "0xe8017952" + word_addr(BUYER) + word_addr(token) + word_uint(amount) + id_hex


def approve(spender: str, amount: int) -> str:
    return "0x095ea7b3" + word_addr(spender) + word_uint(amount)


def eth_order(amount: int, calls: list[dict]) -> dict:
    return {"pay": {"asset": "ETH", "amount": str(amount), "decimals": 18}, "depositId": "0x" + QUOTED_ID, "calls": calls}


class NegativeValue(unittest.TestCase):
    """AUDIT-SDK-01 / M-2 (fixed): a negative value never lowers total_out."""

    def test_eth_order_negative_fee(self) -> None:
        shown, big = 10**16, 10 * 10**18
        order = eth_order(
            shown,
            [
                {"to": DEP, "data": deposit_native(), "value": str(big)},
                {"to": SAFE, "data": "0x", "value": str(shown - big)},
            ],
        )
        with self.assertRaises(DecodeRefused) as ctx:
            verify_order(order, BUYER, SAFE)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.why, "call value does not parse")

    def test_m2_shape_from_the_repo_audit(self) -> None:
        # neg_value_eth_py.py: deposit N+K, fee f, deposit -K against a shown total N+f
        n, f, k = 10**16, 10**14, 5 * 10**18
        calls = [
            {"to": DEP, "data": deposit_native(), "value": str(n + k)},
            {"to": "0x00000000000000000000000000000000000fee05", "data": "0x", "value": str(f)},
            {"to": DEP, "data": deposit_native(), "value": str(-k)},
        ]
        with self.assertRaises(DecodeRefused) as ctx:
            verify_order(eth_order(n + f, calls), BUYER, "0x00000000000000000000000000000000000fee05")  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.why, "call value does not parse")

    def test_negative_int_in_a_hand_built_call(self) -> None:
        allowed = Allowed(buyer=BUYER, usdg=ROBINHOOD["usdg"], depositories=[DEP], fee_safe=SAFE, deposit_id="0x" + QUOTED_ID)
        calls = [Call(DEP, deposit_native(), 10 * 10**18), Call(SAFE, "0x", -(10 * 10**18 - 1))]
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch(calls, allowed, 1, "ETH")
        self.assertEqual(ctx.exception.why, "call value out of range")

    def test_control_still_passes(self) -> None:
        order = eth_order(10**16 + 10**14, [
            {"to": DEP, "data": deposit_native(), "value": str(10**16)},
            {"to": SAFE, "data": "0x", "value": str(10**14)},
        ])
        self.assertEqual(verify_order(order, BUYER, SAFE).total_out, 10**16 + 10**14)  # type: ignore[arg-type]


class DepositIdAndTopupToken(unittest.TestCase):
    """AUDIT-SDK-02 / SDK-03 / L-3 (fixed)."""

    def _usdg_order(self, id_hex: str) -> dict:
        amt = 52_290_000
        return {
            "pay": {"asset": "USDG", "amount": "53040000", "decimals": 6},
            "relayRequestId": "0x" + QUOTED_ID,
            "depositId": "0x" + QUOTED_ID,
            "calls": [
                {"to": ROBINHOOD["usdg"], "data": approve(DEP, amt), "value": "0"},
                {"to": DEP, "data": deposit_erc20(ROBINHOOD["usdg"], amt, id_hex), "value": "0"},
            ],
        }

    def test_order_with_another_deposit_id_is_refused(self) -> None:
        with self.assertRaises(DecodeRefused) as ctx:
            verify_order(self._usdg_order(ATTACKER_ID), BUYER, SAFE)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.why, "deposit is not for this order")
        self.assertEqual(verify_order(self._usdg_order(QUOTED_ID), BUYER, SAFE).total_out, 52_290_000)  # type: ignore[arg-type]

    def test_refetched_order_must_keep_the_id_the_client_holds(self) -> None:
        moved = {**self._usdg_order(ATTACKER_ID), "depositId": "0x" + ATTACKER_ID}
        with self.assertRaises(DecodeRefused) as ctx:
            verify_order(moved, BUYER, SAFE, expect_deposit_id="0x" + QUOTED_ID)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.why, "deposit is not for this order")

    def test_topup_any_token_is_refused(self) -> None:
        wbtc = "0x2222222222222222222222222222222222222222"
        amount_in = 50 * 10**8
        t = {
            "token": wbtc,
            "decimals": 8,
            "amountIn": str(amount_in),
            "originChainId": 1,
            "depositId": "0x" + QUOTED_ID,
            "calls": [
                {"to": wbtc, "data": approve(DEP, amount_in), "value": "0", "chainId": 999},
                {"to": DEP, "data": deposit_erc20(wbtc, amount_in, ATTACKER_ID), "value": "0", "chainId": 999},
            ],
        }
        with self.assertRaises(DecodeRefused) as ctx:
            verify_topup(t, BUYER, 1)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.why, "top-up of another token")

    def test_topup_pins_each_field(self) -> None:
        arb = 42161
        usdc = TOPUP_SOURCES[arb].token

        def t(decimals: int = 6, origin: int = arb, chain: int = arb, id_hex: str = QUOTED_ID) -> dict:
            amt = 50_000_000
            return {
                "token": usdc,
                "decimals": decimals,
                "amountIn": str(amt),
                "originChainId": origin,
                "depositId": "0x" + QUOTED_ID,
                "calls": [
                    {"to": usdc, "data": approve(DEP, amt), "value": "0", "chainId": chain},
                    {"to": DEP, "data": deposit_erc20(usdc, amt, id_hex), "value": "0", "chainId": chain},
                ],
            }

        self.assertEqual(verify_topup(t(), BUYER, arb).total_out, 50_000_000)  # type: ignore[arg-type]
        for topup, wallet, why in [
            (t(), 999, "top-up from a chain that is not supported"),
            (t(), 8453, "top-up for another chain"),
            (t(decimals=8), arb, "top-up token decimals differ"),
            (t(chain=1), arb, "call for another chain"),
            (t(id_hex=ATTACKER_ID), arb, "deposit is not for this order"),
        ]:
            with self.subTest(why), self.assertRaises(DecodeRefused) as ctx:
                verify_topup(topup, BUYER, wallet)  # type: ignore[arg-type]
            self.assertEqual(ctx.exception.why, why)


class WireParsing(unittest.TestCase):
    """AUDIT-SDK-04 / L-5 (fixed): input the TypeScript check refuses is refused here too, and the other way round."""

    allowed = Allowed(buyer=BUYER, usdg=ROBINHOOD["usdg"], depositories=[DEP], fee_safe=SAFE, deposit_id="0x" + QUOTED_ID)

    def _calls(self, approve_data: str) -> list[Call]:
        return [Call(ROBINHOOD["usdg"], approve_data, 0), Call(DEP, deposit_erc20(ROBINHOOD["usdg"], 5, QUOTED_ID), 0)]

    def test_whitespace_in_calldata_is_refused(self) -> None:
        a = approve(DEP, 5)
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch(self._calls(a[:10] + " " + a[10:]), self.allowed, 5)
        self.assertEqual(ctx.exception.why, "call data does not parse")

    def test_odd_length_calldata_is_refused(self) -> None:
        a = approve(DEP, 5)
        with self.assertRaises(DecodeRefused) as ctx:
            decode_checkout_batch(self._calls(a[:10] + a[11:]), self.allowed, 5)
        self.assertEqual(ctx.exception.why, "call data does not parse")

    def test_lenient_int_forms_are_refused(self) -> None:
        for v in ["1_0", "+5", " 0", "0x10", "", "00", "1e3", "\u0661"]:
            order = eth_order(10**18, [{"to": DEP, "data": deposit_native(), "value": v}])
            with self.subTest(v), self.assertRaises(DecodeRefused) as ctx:
                verify_order(order, BUYER, SAFE)  # type: ignore[arg-type]
            self.assertEqual(ctx.exception.why, "call value does not parse")


class RedirectKeepsTheKey(unittest.TestCase):
    """Repo audit L-4 (fixed): a redirect from the API host is not followed, so the API key never reaches another host."""

    def test_redirect_to_another_host_does_not_carry_the_key(self) -> None:
        seen: dict[str, object] = {}

        class B(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                seen["auth"] = self.headers.get("authorization")
                seen["hit"] = True
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *a: object) -> None:
                pass

        b = http.server.HTTPServer(("127.0.0.1", 0), B)

        class A(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self.send_response(302)
                self.send_header("location", f"http://localhost:{b.server_port}/x")
                self.end_headers()

            def log_message(self, *a: object) -> None:
                pass

        a = http.server.HTTPServer(("127.0.0.1", 0), A)
        for s in (a, b):
            threading.Thread(target=s.serve_forever, daemon=True).start()
        try:
            with self.assertRaises(KestrelApiError) as ctx:
                Kestrel(f"http://127.0.0.1:{a.server_port}", api_key="kst_TESTONLY").catalog()
            self.assertEqual(ctx.exception.status, 302)
            self.assertNotIn("hit", seen)
            self.assertIsNone(seen.get("auth"))
        finally:
            a.shutdown()
            b.shutdown()
            a.server_close()
            b.server_close()


def transfer(to: str, amount: int) -> str:
    return "0xa9059cbb" + word_addr(to) + word_uint(amount)


class FeeRate(unittest.TestCase):
    """AUDIT-SDK-05 (fixed): the fee is held to the pinned Kestrel rate; the card amount and the unit can be pinned."""

    DEPOSIT = 52_290_000

    def usdg(self, fee: int, card: str = "50000000") -> dict:
        d = self.DEPOSIT
        return {
            "fees": {"cardMicros": card},
            "pay": {"asset": "USDG", "amount": str(d + fee), "decimals": 6},
            "depositId": "0x" + QUOTED_ID,
            "calls": [
                {"to": ROBINHOOD["usdg"], "data": approve(DEP, d), "value": "0"},
                {"to": DEP, "data": deposit_erc20(ROBINHOOD["usdg"], d, QUOTED_ID), "value": "0"},
                {"to": ROBINHOOD["usdg"], "data": transfer(SAFE, fee), "value": "0"},
            ],
        }

    def eth(self, deposit: int, fee: int) -> dict:
        return eth_order(
            deposit + fee,
            [{"to": DEP, "data": deposit_native(), "value": str(deposit)}, {"to": SAFE, "data": "0x", "value": str(fee)}],
        )

    def why(self, f) -> str:  # type: ignore[no-untyped-def]
        try:
            f()
        except DecodeRefused as e:
            return e.why
        return "accepted"

    def test_usdg_fee_of_three_percent_is_refused(self) -> None:
        self.assertEqual(self.why(lambda: verify_order(self.usdg(1_500_000), BUYER, SAFE)), "fee above the Kestrel fee rate")  # type: ignore[arg-type]

    def test_eth_fee_of_five_percent_is_refused(self) -> None:
        self.assertEqual(self.why(lambda: verify_order(self.eth(10**16, 5 * 10**14), BUYER, SAFE)), "fee above the Kestrel fee rate")  # type: ignore[arg-type]

    def test_pinned_card_amount_and_unit(self) -> None:
        pin = {"card_micros": 50_000_000, "asset": "USDG"}
        self.assertEqual(verify_order(self.usdg(784_000), BUYER, SAFE).total_out, self.DEPOSIT + 784_000)  # type: ignore[arg-type]
        self.assertEqual(self.why(lambda: verify_order(self.usdg(784_000), BUYER, SAFE, **pin)), "fee above the Kestrel fee rate")  # type: ignore[arg-type]
        self.assertEqual(
            self.why(lambda: verify_order(self.usdg(760_000, "66666667"), BUYER, SAFE, **pin)),  # type: ignore[arg-type]
            "card amount differs from the one asked for",
        )
        self.assertEqual(self.why(lambda: verify_order(self.eth(10**16, 10**14), BUYER, SAFE, asset="USDG")), "order is paid in another asset")  # type: ignore[arg-type]

    def test_caller_rate_and_controls(self) -> None:
        self.assertEqual(verify_order(self.usdg(1_500_000), BUYER, SAFE, max_fee_bps=300).total_out, self.DEPOSIT + 1_500_000)  # type: ignore[arg-type]
        self.assertEqual(self.why(lambda: verify_order(self.usdg(750_000), BUYER, SAFE, max_fee_bps=True)), "fee rate to check against is not valid")  # type: ignore[arg-type]
        ok = verify_order(self.usdg(750_000), BUYER, SAFE, "0x" + QUOTED_ID, card_micros="50000000", asset="USDG")  # type: ignore[arg-type]
        self.assertEqual(ok.total_out, self.DEPOSIT + 750_000)
        self.assertEqual(verify_order(self.eth(10**16, 10**14), BUYER, SAFE, asset="ETH").total_out, 10**16 + 10**14)  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
