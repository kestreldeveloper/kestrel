"""Tests for check-invariants.py on a throwaway contracts folder.

Run from the repo root: python3 -m unittest contracts/script/ci/test_check_invariants.py"""
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "check-invariants.py"

TESTS = """// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
contract VaultInvariantTest {
    /// The vault never holds more than it owes.
    function invariant_solvent() public view {}
    function invariant_rolesFixed() public view {}
    // function invariant_commentedOut() public view {}
    /* function invariant_blockCommented() public view {} */
}
"""


class CheckInvariants(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = pathlib.Path(self.tmp.name)
        self.root = self.repo / "contracts"
        (self.root / "test").mkdir(parents=True)
        (self.root / "test" / "Invariants.t.sol").write_text(TESTS)
        self.write_security([("VaultInvariantTest", "invariant_solvent"), ("VaultInvariantTest", "invariant_rolesFixed")])

    def tearDown(self):
        self.tmp.cleanup()

    def write_security(self, named, markers=True):
        lines = ["# Security", "", "## Invariants", ""]
        if markers:
            lines.append("<!-- invariants:start -->")
        lines += ["| Test contract | Invariant | What it guarantees |", "| --- | --- | --- |"]
        lines += [f"| `{c}` | `{inv}` | something |" for c, inv in named]
        if markers:
            lines.append("<!-- invariants:end -->")
        (self.repo / "SECURITY.md").write_text("\n".join(lines) + "\n")

    def run_check(self):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), "--root", str(self.root)], capture_output=True, text=True)

    def assertFails(self, needle):
        r = self.run_check()
        self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(needle, r.stdout + r.stderr)

    def test_matching_list_passes(self):
        r = self.run_check()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("all 2 named", r.stdout)

    def test_named_invariant_missing_from_tests_fails(self):
        self.write_security([("VaultInvariantTest", "invariant_solvent"), ("VaultInvariantTest", "invariant_rolesFixed"), ("VaultInvariantTest", "invariant_neverPaused")])
        self.assertFails("VaultInvariantTest.invariant_neverPaused is named in SECURITY.md but there is no such")

    def test_named_in_the_wrong_contract_fails(self):
        self.write_security([("OtherTest", "invariant_solvent"), ("VaultInvariantTest", "invariant_rolesFixed")])
        self.assertFails("OtherTest.invariant_solvent is named in SECURITY.md")

    def test_unnamed_test_invariant_fails(self):
        self.write_security([("VaultInvariantTest", "invariant_solvent")])
        self.assertFails("VaultInvariantTest.invariant_rolesFixed is an invariant in test/ but SECURITY.md does not")

    def test_commented_out_function_does_not_count(self):
        self.write_security([("VaultInvariantTest", "invariant_solvent"), ("VaultInvariantTest", "invariant_rolesFixed"), ("VaultInvariantTest", "invariant_commentedOut")])
        self.assertFails("invariant_commentedOut is named in SECURITY.md but there is no such")

    def test_empty_list_fails(self):
        (self.root / "test" / "Invariants.t.sol").write_text("contract T {}\n")
        self.write_security([])
        self.assertFails("SECURITY.md names no invariant")

    def test_missing_markers_fails(self):
        self.write_security([("VaultInvariantTest", "invariant_solvent")], markers=False)
        self.assertFails("no <!-- invariants:start -->")

    def test_invariant_without_its_contract_fails(self):
        sec = self.repo / "SECURITY.md"
        sec.write_text(sec.read_text().replace("<!-- invariants:end -->",
                                               "| `invariant_solvent` | no contract |\n<!-- invariants:end -->"))
        self.assertFails("does not name its test contract")


if __name__ == "__main__":
    unittest.main()
