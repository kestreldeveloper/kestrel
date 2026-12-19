#!/usr/bin/env python3
"""Keep the README's "## Deployment" section equal to app/deployments/<chain>.json (the files the services read).

    python3 .github/scripts/readme-deployments.py           # rewrite the section body in README.md
    python3 .github/scripts/readme-deployments.py --check   # CI: exit 1 if README.md differs from the files

The records have the shape written by contracts/script/DeployPhase1.s.sol and DeployPhase2.s.sol (todo 08):
{chainId, deployBlock, commit, phase1: {addresses, args}, phase2: {addresses, args} | null, wiring}. The same text is
rendered by app/scripts/gen-deployment-copies.ts (which also writes app/src/shared/contracts/deployment.ts); its tests
run this script's --check on the generator's output, so the two cannot drift.

The section is the text between the `## Deployment` heading and the next heading (or the end of the file). Only chain
files count (<chainId>.json, or mainnet.json / testnet.json); `*-fork.json` and anvil (31337) records are local and never
published. A chain is listed once its file names at least one contract address. With none, the section reads
"Not deployed yet." After a deploy, run it without --check and commit README.md together with the deployment file.
"""
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("KESTREL_ROOT") or pathlib.Path(__file__).resolve().parents[2])
DEPLOY = ROOT / "app" / "deployments"
README = ROOT / "README.md"
HEADING = "## Deployment\n"
NOT_DEPLOYED = "Not deployed yet."
FILE_CHAIN = {"mainnet": 4663, "testnet": 46630}
NAMES = {4663: "Robinhood Chain", 46630: "Robinhood Chain testnet"}
ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
LOCAL_CHAINS = {31337}


def contracts(d):
    """Phase 1 then phase 2 addresses, in record order."""
    out = dict((d.get("phase1") or {}).get("addresses") or {})
    out.update((d.get("phase2") or {}).get("addresses") or {})
    return {k: v for k, v in out.items() if v}


def chains():
    out = []
    if not DEPLOY.is_dir():
        return out
    for path in sorted(DEPLOY.glob("*.json")):
        stem = str(FILE_CHAIN.get(path.stem, path.stem))
        if not re.fullmatch(r"\d+", stem) or int(stem) in LOCAL_CHAINS:
            continue  # <chain>-fork.json, 31337.json and other local records
        d = json.loads(path.read_text())
        if int(d.get("chainId", -1)) != int(stem):
            sys.exit(f"{path.relative_to(ROOT)}: chainId {d.get('chainId')} does not match the file name")
        if any(isinstance(a, str) and a for a in contracts(d).values()):
            out.append((int(stem), path, d))
    return out


def section(chain, path, d):
    rel = path.relative_to(ROOT).as_posix()
    name = NAMES.get(chain, f"chain {chain}")
    rows = [
        f"**{name} (`{chain}`)**, deployed at block {int(d['deployBlock']):,} from commit `{d['commit']}`. "
        f"Every address is in [`{rel}`]({rel}).",
        "",
        "| Contract | Address |",
        "| --- | --- |",
    ]
    for cname, addr in contracts(d).items():
        if not ADDRESS.match(addr):
            sys.exit(f"chain {chain}: '{addr}' is not an address")
        rows.append(f"| `{cname}` | `{addr}` |")
    return rows


def render():
    found = chains()
    if not found:
        return NOT_DEPLOYED + "\n"
    out = []
    for chain, path, d in found:
        out += section(chain, path, d) + [""]
    out.append("This section is generated from the files (`python3 .github/scripts/readme-deployments.py`).")
    return "\n".join(out) + "\n"


def main():
    text = README.read_text()
    if text.count(HEADING) != 1:
        sys.exit(f"README.md must have exactly one '{HEADING.strip()}' heading")
    head, rest = text.split(HEADING, 1)
    m = re.search(r"^#{1,6} ", rest, re.M)
    tail = rest[m.start():] if m else ""
    new = head + HEADING + "\n" + render() + ("\n" + tail if tail else "")
    if "--check" in sys.argv:
        if new != text:
            sys.exit("README.md deployment section differs from app/deployments: run python3 .github/scripts/readme-deployments.py")
        print("README deployment section matches app/deployments/")
        return
    README.write_text(new)
    print("README deployment section rewritten from app/deployments/")


if __name__ == "__main__":
    main()
