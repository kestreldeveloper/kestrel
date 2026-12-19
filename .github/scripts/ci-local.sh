#!/usr/bin/env bash
# Local CI: runs the same jobs, with the same commands, as .github/workflows/ci.yml.
# The workflow skips itself on a private repository, so this script is the CI for the private repo.
# Usage: .github/scripts/ci-local.sh [--only job[,job...]] [--list]
#   jobs: hygiene contracts app web guard semgrep gitleaks slither
# Logs: .ci-local/logs/<timestamp>/<job>.log. Exit 0 only if every selected job passed.
# A missing scanner binary FAILS its job with the install command (never a silent skip).
# The app job needs Postgres (kestrel_test) and Redis on localhost; see README Requirements.
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
export PATH="$HOME/.foundry/bin:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export LC_ALL="${LC_ALL:-en_US.UTF-8}"
JOBS="hygiene contracts app web guard semgrep gitleaks slither"
only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only="${2:-}"; shift 2 ;;
    --list) for j in $JOBS; do echo "$j"; done; exit 0 ;;
    *) echo "ci-local: unknown argument $1" >&2; exit 2 ;;
  esac
done
logdir="$root/.ci-local/logs/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$logdir"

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
      && forge test --match-test test_NoTimeOpcodesInValidation -vvv | grep 'R5 opcode recorder: ran' > /dev/null \
      && python3 script/ci/privileged-functions.py --check \
      && python3 script/ci/check-invariants.py \
      && /bin/bash test/script/owner-sh.test.sh) \
    && python3 -I -m unittest discover -s app/scripts/token-ca/test
}
job_app() {
  need bun "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5" || return 1
  (cd app && bun install --frozen-lockfile --ignore-scripts && bunx tsc --noEmit && bunx biome check . \
    && (cd ../contracts && forge build) && bun run abi:check && bun test)
}
job_web() {
  need bun "curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5" || return 1
  (cd web && bun install --frozen-lockfile --ignore-scripts && bun run lint && bun run typecheck && bun run test && bun run build)
}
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
    echo "ci-local: $j FAILED (see $logdir/$j.log)"; tail -15 "$logdir/$j.log"; failed=1
  fi
done
[ "$failed" -eq 0 ] && echo "ci-local: all selected jobs green"
exit "$failed"
