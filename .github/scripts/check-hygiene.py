#!/usr/bin/env python3
"""Repository hygiene gate (ci-local.sh job `hygiene`, ci.yml job `hygiene`). One FAIL line per problem, exit 1 on any.

Rules (the name in brackets is printed in each FAIL line):
  [exact_pins]         every dependency in app/package.json is an exact x.y.z (no ^, ~, ranges, tags); bun.lock committed;
                       bunfig.toml sets minimumReleaseAge; packageManager and engines.bun agree with .github/.tool-versions
  [fixed_pragma]       every .sol in contracts/src uses `pragma solidity 0.8.x;` (interfaces may use `^0.8.x`)
  [vendored_libs]      no .gitmodules anywhere; contracts/lib holds plain files; foundry.toml carries the pin comment block
  [actions_pinned]     every `uses:` in .github/workflows is a full commit SHA; permissions are set; the gitleaks download
                       is checked against a SHA-256
  [ci_mirrors_local]   every job name in ci-local.sh JOBS exists in ci.yml and carries the private-repo skip condition
  [security_sections]  SECURITY.md has every required section and the privileged and invariants table markers
  [one_lockfile]       each JS package (app, web, sdk) has bun.lock and no package-lock.json / yarn.lock / pnpm-lock.yaml

Usage: check-hygiene.py [--root DIR]"""
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
if "--root" in sys.argv:
    ROOT = pathlib.Path(sys.argv[sys.argv.index("--root") + 1]).resolve()
EXACT = re.compile(r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$")
# Kestrel's SECURITY.md: one section per contract, the risks, and the two tables CI checks against the code
# (contracts/script/ci/privileged-functions.py and check-invariants.py).
SECTIONS = ["Contracts", "KestrelCheckout", "ReceiptAnchor", "Known risks and limits", "Privileged functions", "Invariants"]
MARKERS = ["<!-- privileged:start -->", "<!-- privileged:end -->", "<!-- invariants:start -->", "<!-- invariants:end -->"]
problems = []


def bad(rule, msg):
    problems.append(f"FAIL [{rule}] {msg}")


def tool_versions():
    tv = {}
    f = ROOT / ".github" / ".tool-versions"
    if f.exists():
        for line in f.read_text().splitlines():
            parts = line.split()
            if len(parts) == 2:
                tv[parts[0]] = parts[1]
    return tv


def exact_pins():
    pj = ROOT / "app" / "package.json"
    if not pj.exists():
        return bad("exact_pins", "app/package.json is missing")
    pkg = json.loads(pj.read_text())
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        for name, spec in pkg.get(section, {}).items():
            if not EXACT.match(spec):
                bad("exact_pins", f"app/package.json: {name} is '{spec}', pin an exact version")
    for script, cmd in pkg.get("scripts", {}).items():
        if script in ("postinstall", "preinstall", "install", "prepare") and "bun install" in cmd and "--frozen-lockfile" not in cmd:
            bad("exact_pins", f"app/package.json: {script} runs a non-frozen bun install")
    if not (ROOT / "app" / "bun.lock").exists():
        bad("exact_pins", "app/bun.lock is missing (commit the lockfile)")
    bunfig = ROOT / "app" / "bunfig.toml"
    if not bunfig.exists() or not re.search(r"^\s*minimumReleaseAge\s*=\s*[1-9]\d*", bunfig.read_text(), re.M):
        bad("exact_pins", "app/bunfig.toml: set [install] minimumReleaseAge")
    bun = tool_versions().get("bun")
    if pkg.get("packageManager") != f"bun@{bun}":
        bad("exact_pins", f"app/package.json: packageManager must be bun@{bun} (.github/.tool-versions)")
    if pkg.get("engines", {}).get("bun") != f">={bun} <1.5":
        bad("exact_pins", f"app/package.json: engines.bun must be '>={bun} <1.5'")
    if pkg.get("name") != "@kestrel/app":
        bad("exact_pins", f"app/package.json: name is '{pkg.get('name')}', expected @kestrel/app")


def fixed_pragma():
    for sol in sorted((ROOT / "contracts" / "src").rglob("*.sol")):
        rel = sol.relative_to(ROOT).as_posix()
        m = re.search(r"^\s*pragma solidity ([^;]+);", sol.read_text(), re.M)
        interface = "/interfaces/" in rel
        if not m:
            bad("fixed_pragma", f"{rel}: no pragma")
        elif interface and re.fullmatch(r"\^?0\.8\.\d+", m.group(1).strip()):
            continue
        elif not re.fullmatch(r"0\.8\.\d+", m.group(1).strip()):
            bad("fixed_pragma", f"{rel}: floating pragma '{m.group(1).strip()}', use a fixed version")


def vendored_libs():
    tracked = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True).stdout.split("\n")
    for f in tracked:
        if f.endswith(".gitmodules") and not f.startswith("contracts/lib/"):
            bad("vendored_libs", f"{f}: submodules are not allowed, vendor libs with files")
    if (ROOT / ".gitmodules").exists():
        bad("vendored_libs", ".gitmodules present")
    lib = ROOT / "contracts" / "lib"
    for g in lib.rglob(".git"):
        bad("vendored_libs", f"{g.relative_to(ROOT)}: nested git metadata in a vendored library")
    toml = ROOT / "contracts" / "foundry.toml"
    text = toml.read_text() if toml.exists() else ""
    for name in ("forge-std", "openzeppelin-contracts", "permit2"):
        if not (lib / name).is_dir():
            bad("vendored_libs", f"contracts/lib/{name} is missing")
        if not re.search(rf"^#\s+{re.escape(name)}\s+\S+\s+@\s+\S+", text, re.M):
            bad("vendored_libs", f"contracts/foundry.toml: pin comment for {name} is missing")


def actions_pinned():
    wf_dir = ROOT / ".github" / "workflows"
    wfs = sorted(wf_dir.glob("*.y*ml"))
    if not wfs:
        bad("actions_pinned", ".github/workflows has no workflow")
    for wf in wfs:
        text = wf.read_text()
        rel = wf.relative_to(ROOT).as_posix()
        if not re.search(r"^permissions:", text, re.M):
            bad("actions_pinned", f"{rel}: no top-level permissions:")
        for n, line in enumerate(text.splitlines(), 1):
            m = re.match(r"\s*-?\s*uses:\s*([^\s#]+)", line)
            if m and not m.group(1).startswith("./") and not re.search(r"@[0-9a-f]{40}$", m.group(1)):
                bad("actions_pinned", f"{rel}:{n}: action '{m.group(1)}' is not pinned to a commit SHA")
        if wf.name == "ci.yml":
            tv = tool_versions()
            for tool, var in (("bun", "BUN_VERSION"), ("foundry", "FOUNDRY_VERSION"), ("nodejs", "NODE_VERSION"), ("python", "PYTHON_VERSION")):
                pm = re.search(rf'^\s*{var}:\s*"?v?([0-9][^"\s]*)"?\s*$', text, re.M)
                if not pm or pm.group(1) != tv.get(tool):
                    bad("actions_pinned", f"{rel}: {var} is '{pm.group(1) if pm else None}', .github/.tool-versions says '{tv.get(tool)}'")
        if "gitleaks" in text and not re.search(r"GITLEAKS_SHA256:\s*[0-9a-f]{64}", text):
            bad("actions_pinned", f"{rel}: the gitleaks download is not checked against a SHA-256")


def ci_mirrors_local():
    local = (ROOT / ".github" / "scripts" / "ci-local.sh").read_text()
    m = re.search(r'^JOBS="([^"]+)"', local, re.M)
    if not m:
        return bad("ci_mirrors_local", "ci-local.sh has no JOBS= line")
    ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text()
    for job in m.group(1).split():
        block = re.search(rf"^  {re.escape(job)}:\n(.*?)(?=^  \S|\Z)", ci, re.M | re.S)
        if not block:
            bad("ci_mirrors_local", f"job '{job}' of ci-local.sh is not in ci.yml")
        elif "github.event.repository.private == false" not in block.group(1):
            bad("ci_mirrors_local", f"ci.yml job '{job}' lacks `if: github.event.repository.private == false`")


def security_sections():
    f = ROOT / "SECURITY.md"
    if not f.exists():
        return bad("security_sections", "SECURITY.md is missing")
    text = f.read_text()
    for s in SECTIONS:
        if not re.search(rf"^##+ {re.escape(s)}\s*$", text, re.M):
            bad("security_sections", f"SECURITY.md: section '{s}' is missing")
    for marker in MARKERS:
        if marker not in text:
            bad("security_sections", f"SECURITY.md: table marker {marker} is missing")


def one_lockfile():
    for pkg in ("app", "web", "sdk"):
        d = ROOT / pkg
        if not (d / "package.json").exists():
            continue
        if not (d / "bun.lock").exists():
            bad("one_lockfile", f"{pkg}/bun.lock is missing")
        for other in ("package-lock.json", "yarn.lock", "pnpm-lock.yaml"):
            if (d / other).exists():
                bad("one_lockfile", f"{pkg}/{other} must not exist (bun.lock is the only lockfile)")


for rule in (exact_pins, fixed_pragma, vendored_libs, actions_pinned, ci_mirrors_local, security_sections, one_lockfile):
    rule()
for p in problems:
    print(p)
if problems:
    sys.exit(f"{len(problems)} hygiene problem(s)")
print("hygiene: pins exact, pragmas fixed, libs vendored, actions pinned, CI mirrors ci-local, SECURITY.md complete")
