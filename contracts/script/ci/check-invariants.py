#!/usr/bin/env python3
"""Every invariant SECURITY.md names exists as an `invariant_` function in contracts/test, and the other way round.

    python3 script/ci/check-invariants.py    # exit 1 on any difference (CI, from the contracts folder)

SECURITY.md names the invariants between `<!-- invariants:start -->` and `<!-- invariants:end -->`, each as
`invariant_<name>` in backticks with the contract that holds it, for example:
  | `CheckoutInvariantTest` | `invariant_valueConserved` | Every payment is exactly deposit + fee ... |
The check fails when a named invariant has no `function invariant_<name>(` in that contract under test/, when a test
invariant is not named in SECURITY.md (an undocumented guarantee), or when the list is empty or the markers are missing
(so the check can never pass on nothing).

Options: --root DIR (the contracts folder, default: two levels up from this file), --security FILE (default
DIR/../SECURITY.md)."""
import pathlib
import re
import sys

START, END = "<!-- invariants:start -->", "<!-- invariants:end -->"


def arg(name, default):
    return pathlib.Path(sys.argv[sys.argv.index(name) + 1]).resolve() if name in sys.argv else default


def in_tests(test_dir):
    """{(contract, invariant function name)} for every invariant_ function under test/ (comments ignored)."""
    found = set()
    for sol in sorted(test_dir.rglob("*.sol")):
        text = re.sub(r"/\*.*?\*/", "", sol.read_text(), flags=re.S)
        text = re.sub(r"//[^\n]*", "", text)
        current = None
        for line in text.splitlines():
            c = re.match(r"^\s*(?:abstract\s+)?contract\s+(\w+)", line)
            if c:
                current = c.group(1)
            for f in re.finditer(r"\bfunction\s+(invariant_\w+)\s*\(", line):
                found.add((current, f.group(1)))
    return found


def in_doc(security):
    """{(contract, invariant function name)} from the SECURITY.md list."""
    text = security.read_text() if security.exists() else ""
    if START not in text or END not in text:
        sys.exit(f"check-invariants: {security.name} has no {START} ... {END} list")
    named = set()
    for line in text.split(START, 1)[1].split(END, 1)[0].splitlines():
        ticks = re.findall(r"`([^`]+)`", line)
        invs = [t for t in ticks if re.fullmatch(r"invariant_\w+", t)]
        contracts = [t for t in ticks if re.fullmatch(r"[A-Z]\w*", t)]
        for inv in invs:
            if not contracts:
                sys.exit(f"check-invariants: {inv} in SECURITY.md does not name its test contract")
            named.add((contracts[0], inv))
    return named


def compare(named, found):
    problems = []
    if not named:
        problems.append("SECURITY.md names no invariant")
    for c, inv in sorted(named - found):
        problems.append(f"{c}.{inv} is named in SECURITY.md but there is no such invariant in test/")
    for c, inv in sorted(found - named):
        problems.append(f"{c}.{inv} is an invariant in test/ but SECURITY.md does not name it")
    return problems


def main():
    root = arg("--root", pathlib.Path(__file__).resolve().parents[2])
    security = arg("--security", root.parent / "SECURITY.md")
    named, found = in_doc(security), in_tests(root / "test")
    problems = compare(named, found)
    for p in problems:
        print(f"FAIL {p}")
    if problems:
        sys.exit(f"{len(problems)} invariant problem(s)")
    print(f"invariants: all {len(named)} named in SECURITY.md exist in test/, and no test invariant is unnamed")


if __name__ == "__main__":
    main()
