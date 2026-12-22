#!/usr/bin/env bash
# Local CI: runs the same jobs, with the same commands, as .github/workflows/ci.yml.
# The workflow skips itself on a private repository, so this script is the CI for the private repo.
# Usage: .github/scripts/ci-local.sh [--only job[,job...]] [--fail-fast] [--list]
#   jobs: hygiene contracts app web sdk sdkpy guard semgrep gitleaks slither
#   --fail-fast   stop at the first failed job (the pre-push hook, .githooks/pre-push, uses it)
# Logs: .ci-local/logs/<timestamp>/<job>.log, plus HEAD (the commit sha and whether the tree was clean). Exit 0 only if every selected job passed.
# A missing scanner binary FAILS its job with the install command (never a silent skip).
# The app job needs Postgres (kestrel_test) and Redis on localhost; see README Requirements.
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
export PATH="$HOME/.foundry/bin:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
# a UTF-8 locale this machine really has: a missing one makes bash print a warning that tests read as output
if [ -z "${LC_ALL:-}" ]; then
  case "$(locale -a 2>/dev/null)" in *en_US.UTF-8* | *en_US.utf8*) LC_ALL=en_US.UTF-8 ;; *) LC_ALL=C.UTF-8 ;; esac
fi
export LC_ALL
JOBS="hygiene contracts app web sdk sdkpy guard semgrep gitleaks slither"
only=""
failfast=0
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only="${2:-}"; shift 2 ;;
    --fail-fast) failfast=1; shift ;;
    --list) for j in $JOBS; do echo "$j"; done; exit 0 ;;
    *) echo "ci-local: unknown argument $1" >&2; exit 2 ;;
  esac
done
logdir="$root/.ci-local/logs/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$logdir"
# The commit these logs belong to (and whether the tree had uncommitted changes), so a log ties to a SHA. The pre-push
# hook runs this in a git-archive copy of the pushed sha and names that sha in KESTREL_CI_SHA.
if [ -n "${KESTREL_CI_SHA:-}" ]; then
  { echo "$KESTREL_CI_SHA"; echo "clean: git archive of the pushed commit (pre-push hook)"; } >"$logdir/HEAD"
else
  { git rev-parse HEAD 2>/dev/null || echo "not a git checkout"; git status --porcelain 2>/dev/null | grep -q . && echo "dirty: uncommitted changes in the tree" || echo "clean"; } >"$logdir/HEAD"
fi

need() { # need <binary> <install command>
  command -v "$1" >/dev/null 2>&1 || { echo "ci-local: $1 is not installed. Install it: $2" >&2; return 1; }
}

job_hygiene() { python3 .github/scripts/check-hygiene.py && python3 .github/scripts/readme-deployments.py --check; }
job_contracts() {
  need forge "curl -L https://foundry.paradigm.xyz | bash && foundryup --install v1.8.4" || return 1
  python3 -m unittest contracts/script/ci/test_privileged_functions.py contracts/script/ci/test_check_invariants.py \
    && (cd contracts \
      && forge fmt --check \
      && forge build \
      && forge test --no-match-path 'test/fork/*' \
      && python3 script/ci/privileged-functions.py --check \
      && python3 script/ci/check-invariants.py) \
    && python3 -I -m unittest discover -s app/scripts/token-ca/test
}
job_app() {
  need bun "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5" || return 1
  (cd app && bun install --frozen-lockfile --ignore-scripts && bunx tsc --noEmit && bunx biome check . \
    && (cd ../contracts && forge build) && bun run abi:check && bun test)
}
job_web() {
  need bun "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5" || return 1
  (cd web && rm -f tsconfig.tsbuildinfo && bun install --frozen-lockfile --ignore-scripts && bun run lint && bun run typecheck && bun run test && bun run build)
}
job_sdk() {
  need bun "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5" || return 1
  (cd sdk && bun install --frozen-lockfile --ignore-scripts && bunx tsc --noEmit -p . && bun test)
}
job_sdkpy() { (cd sdk-python && python3 -I -m unittest discover -s tests -t .); }
job_guard() { .githooks/public-guard.sh && bash .github/scripts/guard.test.sh && bash app/scripts/server/deploy-local.test.sh; }
job_semgrep() { need semgrep "pipx install semgrep==1.181.0" || return 1; bash .github/scripts/semgrep.sh; }
job_gitleaks() {
  need gitleaks "brew install gitleaks (version 8.30.1)" || return 1
  gitleaks git . --config .github/gitleaks.toml --redact --no-banner
}
job_slither() {
  need slither "pipx install slither-analyzer==0.11.6" || return 1
  need forge "curl -L https://foundry.paradigm.xyz | bash && foundryup --install v1.8.4" || return 1
  bash .github/scripts/slither.sh
}

failed=0
for j in $JOBS; do
  if [ -n "$only" ]; then case ",$only," in *",$j,"*) ;; *) continue ;; esac; fi
  if "job_$j" >"$logdir/$j.log" 2>&1; then
    echo "ci-local: $j ok"
  else
    echo "ci-local: $j FAILED (see $logdir/$j.log)"; grep -aE "^ *(\(fail\)|✗|FAIL)" "$logdir/$j.log" | head -20; tail -15 "$logdir/$j.log"; failed=1
    if [ "$failfast" -eq 1 ]; then echo "ci-local: --fail-fast, stopping after $j"; break; fi
  fi
done
[ "$failed" -eq 0 ] && echo "ci-local: all selected jobs green"
exit "$failed"
