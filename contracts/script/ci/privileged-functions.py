#!/usr/bin/env python3
"""Every state-changing or role-gated function of the contracts in src/ must be listed in SECURITY.md.

    python3 script/ci/privileged-functions.py           # print the functions found and whether SECURITY.md lists them
    python3 script/ci/privileged-functions.py --check   # CI: exit 1 on any difference (run after `forge build`)

What counts, per contract in src/ (interfaces, libraries and abstract contracts are skipped):
  - every function in the build ABI (out/<File>.sol/<Contract>.json) that is not view or pure, inherited ones included
    (Ownable2Step's transferOwnership and acceptOwnership are part of the attack surface too);
  - every function declared in src/ with an `only<Role>` modifier, even a view one (renounceOwnership is overridden as
    an onlyOwner view that always reverts).
The SECURITY.md table sits between `<!-- privileged:start -->` and `<!-- privileged:end -->`, one row per function:
  | Contract | Function | Who can call | What it does |
  | KestrelCheckout | `pause()` | owner | ... |
The check fails when a function is missing from the table, when the table lists a function the contract no longer
has, and when the "Who can call" column disagrees with the source for a function declared in src/: a function with
`onlyOwner` must say exactly `owner`, and a row that says exactly `owner` must have `onlyOwner` in the source.

Options: --root DIR (the contracts folder, default: two levels up from this file), --security FILE (default
DIR/../SECURITY.md), --out DIR (default DIR/out)."""
import json
import pathlib
import re
import sys

START, END = "<!-- privileged:start -->", "<!-- privileged:end -->"
MODIFIER = re.compile(r"\bonly([A-Z]\w*)\b")


def arg(name, default):
    return pathlib.Path(sys.argv[sys.argv.index(name) + 1]).resolve() if name in sys.argv else default


def strip_comments(text):
    text = re.sub(r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
    return re.sub(r"//[^\n]*", "", text)


def source_contracts(src):
    """{contract name: (file name, {function name: [modifier roles]})} for concrete contracts in src/."""
    out = {}
    for sol in sorted(src.rglob("*.sol")):
        if "interfaces" in sol.parts or "mocks" in sol.parts:
            continue
        text = strip_comments(sol.read_text())
        for m in re.finditer(r"^\s*contract\s+(\w+)[^{]*\{", text, re.M):
            body, depth, i = [], 1, m.end()
            while i < len(text) and depth:
                ch = text[i]
                depth += ch == "{"
                depth -= ch == "}"
                body.append(ch)
                i += 1
            fns = {}
            for f in re.finditer(r"\bfunction\s+(\w+)\s*\(([^)]*)\)([^{;]*)[{;]", "".join(body)):
                header = f.group(3)
                if not re.search(r"\b(external|public)\b", header):
                    continue
                roles = MODIFIER.findall(header)
                fns[f.group(1)] = {"roles": roles, "readonly": bool(re.search(r"\b(view|pure)\b", header))}
            out[m.group(1)] = (sol.name, fns)
    return out


def expected(root, out_dir):
    """{(contract, function): {"roles": [...] or None if inherited}} that SECURITY.md must list."""
    want = {}
    for name, (file, fns) in source_contracts(root / "src").items():
        art = out_dir / file / f"{name}.json"
        if not art.exists():
            sys.exit(f"privileged-functions: {art} is missing, run `forge build` first")
        for item in json.loads(art.read_text())["abi"]:
            if item.get("type") == "function" and item.get("stateMutability") not in ("view", "pure"):
                src_fn = fns.get(item["name"])
                want[(name, item["name"])] = {"roles": src_fn["roles"] if src_fn else None}
        for fname, info in fns.items():
            if info["roles"]:
                want[(name, fname)] = {"roles": info["roles"]}
    return want


def listed(security):
    """{(contract, function): who} from the SECURITY.md table."""
    text = security.read_text() if security.exists() else ""
    if START not in text or END not in text:
        sys.exit(f"privileged-functions: {security.name} has no {START} ... {END} table")
    rows = {}
    for line in text.split(START, 1)[1].split(END, 1)[0].splitlines():
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 3 or not line.strip().startswith("|") or set(cells[0]) <= set("-: ") or cells[0] == "Contract":
            continue
        fn = re.sub(r"\(.*$", "", cells[1].strip("` "))
        key = (cells[0].strip("` "), fn)
        if key in rows:
            sys.exit(f"privileged-functions: {key[0]}.{key[1]} is listed twice")
        rows[key] = cells[2].strip("` ").lower()
    return rows


def compare(want, rows):
    problems = []
    for key, info in sorted(want.items()):
        if key not in rows:
            problems.append(f"{key[0]}.{key[1]} is not listed in SECURITY.md (privileged functions table)")
            continue
        roles, who = info["roles"], rows[key]
        if roles is None:
            continue  # inherited: the source of the modifier is a library, not checked here
        if "Owner" in roles and who != "owner":
            problems.append(f"{key[0]}.{key[1]} is onlyOwner in the source but SECURITY.md says '{who}'")
        if who == "owner" and "Owner" not in roles:
            problems.append(f"{key[0]}.{key[1]}: SECURITY.md says 'owner' but the source has no onlyOwner")
    for key in sorted(set(rows) - set(want)):
        problems.append(f"{key[0]}.{key[1]} is listed in SECURITY.md but is not a state-changing or role-gated function")
    return problems


def main():
    root = arg("--root", pathlib.Path(__file__).resolve().parents[2])
    security = arg("--security", root.parent / "SECURITY.md")
    out_dir = arg("--out", root / "out")
    want, rows = expected(root, out_dir), listed(security)
    problems = compare(want, rows)
    if "--check" not in sys.argv:
        for key, info in sorted(want.items()):
            roles = "inherited" if info["roles"] is None else (", ".join(info["roles"]) or "no modifier")
            print(f"{'listed ' if key in rows else 'MISSING'} {key[0]}.{key[1]} ({roles})")
    for p in problems:
        print(f"FAIL {p}")
    if problems:
        sys.exit(f"{len(problems)} privileged-function problem(s)")
    print(f"privileged functions: all {len(want)} listed in SECURITY.md")


if __name__ == "__main__":
    main()
