"""Tests for privileged-functions.py on a throwaway contracts folder (no forge needed).

Run from the repo root: python3 -m unittest contracts/script/ci/test_privileged_functions.py"""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "privileged-functions.py"

SOURCE = """// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
import {Ownable2Step} from "x.sol";
/// function commented(uint256 x) external onlyOwner {}
contract Vault is Ownable2Step {
    function deposit(uint256 amount) external {}
    function pause() external onlyOwner {}
    function renounceOwnership() public view override onlyOwner { revert(); }
    function balance() external view returns (uint256) { return 1; }
    function _internal() internal {}
}
abstract contract Base { function hook() external {} }
"""

ABI = [
    {"type": "function", "name": "deposit", "stateMutability": "nonpayable"},
    {"type": "function", "name": "pause", "stateMutability": "nonpayable"},
    {"type": "function", "name": "renounceOwnership", "stateMutability": "view"},
    {"type": "function", "name": "balance", "stateMutability": "view"},
    {"type": "function", "name": "transferOwnership", "stateMutability": "nonpayable"},
    {"type": "event", "name": "Paused"},
]

ROWS = {
    "deposit": "anyone",
    "pause": "owner",
    "renounceOwnership": "owner",
    "transferOwnership": "owner",
}


class PrivilegedFunctions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = pathlib.Path(self.tmp.name)
        self.root = self.repo / "contracts"
        (self.root / "src" / "interfaces").mkdir(parents=True)
        (self.root / "src" / "Vault.sol").write_text(SOURCE)
        (self.root / "src" / "interfaces" / "IVault.sol").write_text("interface IVault { function x() external; }\n")
        (self.root / "out" / "Vault.sol").mkdir(parents=True)
        self.write_abi(ABI)
        self.write_security(ROWS)

    def tearDown(self):
        self.tmp.cleanup()

    def write_abi(self, abi):
        (self.root / "out" / "Vault.sol" / "Vault.json").write_text(json.dumps({"abi": abi}))

    def write_security(self, rows, markers=True):
        lines = ["# Security", "", "## Privileged functions", ""]
        if markers:
            lines.append("<!-- privileged:start -->")
        lines += ["| Contract | Function | Who can call | What it does |", "| --- | --- | --- | --- |"]
        lines += [f"| Vault | `{fn}()` | {who} | something |" for fn, who in rows.items()]
        if markers:
            lines.append("<!-- privileged:end -->")
        (self.repo / "SECURITY.md").write_text("\n".join(lines) + "\n")

    def run_check(self):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), "--check", "--root", str(self.root)],
                              capture_output=True, text=True)

    def assertFails(self, needle):
        r = self.run_check()
        self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(needle, r.stdout + r.stderr)

    def test_complete_table_passes(self):
        r = self.run_check()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("all 4 listed", r.stdout)

    def test_new_state_changing_function_unlisted_fails(self):
        self.write_abi(ABI + [{"type": "function", "name": "sweep", "stateMutability": "nonpayable"}])
        self.assertFails("Vault.sweep is not listed")

    def test_payable_function_counts(self):
        self.write_abi(ABI + [{"type": "function", "name": "fund", "stateMutability": "payable"}])
        self.assertFails("Vault.fund is not listed")

    def test_inherited_function_must_be_listed(self):
        rows = dict(ROWS)
        del rows["transferOwnership"]
        self.write_security(rows)
        self.assertFails("Vault.transferOwnership is not listed")

    def test_view_onlyowner_function_must_be_listed(self):
        rows = dict(ROWS)
        del rows["renounceOwnership"]
        self.write_security(rows)
        self.assertFails("Vault.renounceOwnership is not listed")

    def test_stale_row_fails(self):
        self.write_security({**ROWS, "removedFn": "owner"})
        self.assertFails("Vault.removedFn is listed in SECURITY.md but is not")

    def test_plain_view_function_is_not_required(self):
        self.write_security({**ROWS, "balance": "anyone"})
        self.assertFails("Vault.balance is listed in SECURITY.md but is not")

    def test_onlyowner_listed_as_anyone_fails(self):
        self.write_security({**ROWS, "pause": "anyone"})
        self.assertFails("onlyOwner in the source but SECURITY.md says 'anyone'")

    def test_owner_row_without_modifier_fails(self):
        self.write_security({**ROWS, "deposit": "owner"})
        self.assertFails("SECURITY.md says 'owner' but the source has no onlyOwner")

    def test_modifier_removed_from_source_fails(self):
        (self.root / "src" / "Vault.sol").write_text(SOURCE.replace("function pause() external onlyOwner",
                                                                    "function pause() external"))
        self.assertFails("Vault.pause: SECURITY.md says 'owner' but the source has no onlyOwner")

    def test_missing_markers_fails(self):
        self.write_security(ROWS, markers=False)
        self.assertFails("no <!-- privileged:start -->")

    def test_missing_build_output_fails(self):
        (self.root / "out" / "Vault.sol" / "Vault.json").unlink()
        self.assertFails("run `forge build` first")

    def test_duplicate_row_fails(self):
        self.write_security(ROWS)
        sec = self.repo / "SECURITY.md"
        sec.write_text(sec.read_text().replace("<!-- privileged:end -->",
                                               "| Vault | `pause()` | owner | again |\n<!-- privileged:end -->"))
        self.assertFails("listed twice")


if __name__ == "__main__":
    unittest.main()
