#!/usr/bin/env python3
"""Keep the README's "## Deployments" section equal to app/deployments/<chain>.json (the files the services read).

    python3 .github/scripts/readme-deployments.py           # rewrite the section body in README.md
    python3 .github/scripts/readme-deployments.py --check   # CI: exit 1 if README.md differs from the files

The records have the shape written by contracts/script/Deploy.s.sol on --broadcast and read by VerifyDeploy.s.sol
(contracts/test/fixtures/deployment.example.json):
{chainId, checkout, anchor, owner, feeSafe, usdg, permit2, depository, anchorer, firstHour, block}. `block` is the
chain's own block number (ArbSys.arbBlockNumber() on Robinhood Chain, the one the explorer shows), so it is printed as is.

The section is the text between the `## Deployments` heading and the next heading (or the end of the file). Only chain
files count (<chainId>.json, or mainnet.json / testnet.json); `*-fork.json` and anvil (31337) records are local and never
published. A chain is listed once its file names a contract address. With none, the section reads "None yet."
After a deploy, run it without --check and commit README.md together with the deployment file.
"""
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("KESTREL_ROOT") or pathlib.Path(__file__).resolve().parents[2])
DEPLOY = ROOT / "app" / "deployments"
README = ROOT / "README.md"
HEADING = "## Deployments\n"
NOT_DEPLOYED = "None yet."
FILE_CHAIN = {"mainnet": 4663, "testnet": 46630}
NAMES = {4663: "Robinhood Chain", 46630: "Robinhood Chain testnet"}
ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
LOCAL_CHAINS = {31337}
EXPLORERS = {4663: "https://robinhoodchain.blockscout.com/address/"}
SOURCIFY = "https://repo.sourcify.dev/{chain}/{address}"
# Our own contracts have their source on Sourcify; the Safes are standard Safe proxies.
OWN = {"KestrelCheckout", "ReceiptAnchor"}


ROWS = (("KestrelCheckout", "checkout"), ("ReceiptAnchor", "anchor"), ("Owner Safe", "owner"), ("Fee Safe", "feeSafe"))


def contracts(d):
    """The deployed contracts and the two Safes, in a fixed order; empty until a contract address is set."""
    if not any(isinstance(d.get(k), str) and d.get(k) for k in ("checkout", "anchor")):
        return {}
    return {name: d[key] for name, key in ROWS if isinstance(d.get(key), str) and d.get(key)}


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
        if contracts(d):
            out.append((int(stem), path, d))
    return out


def section(chain, path, d):
    rel = path.relative_to(ROOT).as_posix()
    name = NAMES.get(chain, f"chain {chain}")
    rows = [
        f"**{name} (`{chain}`)**, deployed at block {int(d['block']):,}. "
        f"Every address is in [`{rel}`]({rel}).",
        "",
        "| Contract | Address | Verified source |",
        "| --- | --- | --- |",
    ]
    for cname, addr in contracts(d).items():
        if not ADDRESS.match(addr):
            sys.exit(f"chain {chain}: '{addr}' is not an address")
        shown = f"[`{addr}`]({EXPLORERS[chain]}{addr})" if chain in EXPLORERS else f"`{addr}`"
        source = f"[Sourcify]({SOURCIFY.format(chain=chain, address=addr)})" if cname in OWN else "Safe 2-of-3 wallet"
        rows.append(f"| `{cname}` | {shown} | {source} |")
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
    new = head + HEADING + render() + ("\n" + tail if tail else "")
    if "--check" in sys.argv:
        if new != text:
            sys.exit("README.md deployment section differs from app/deployments: run python3 .github/scripts/readme-deployments.py")
        print("README deployment section matches app/deployments/")
        return
    README.write_text(new)
    print("README deployment section rewritten from app/deployments/")


if __name__ == "__main__":
    main()
