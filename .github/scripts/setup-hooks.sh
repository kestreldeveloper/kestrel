#!/usr/bin/env bash
# Point this clone's git hooks at the committed .githooks/ (pre-commit public guard, commit-msg guard, pre-push local
# CI) and make sure each hook is executable. Idempotent; run once after cloning: bash .github/scripts/setup-hooks.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
git config core.hooksPath .githooks
for h in pre-commit commit-msg pre-push; do
  [ -f ".githooks/$h" ] || { echo "setup-hooks: .githooks/$h is missing" >&2; exit 1; }
  chmod +x ".githooks/$h"
done
echo "setup-hooks: core.hooksPath=$(git config core.hooksPath); hooks: pre-commit commit-msg pre-push"
