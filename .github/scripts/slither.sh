#!/usr/bin/env bash
# Slither over contracts/src. Fails on any medium or higher finding (--fail-medium); lib, test, script and mocks
# are filtered out. Needs slither-analyzer (pipx install slither-analyzer==0.11.6) and forge on PATH.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.foundry/bin:$HOME/.local/bin:$PATH"
command -v slither >/dev/null || { echo "slither: not installed (pipx install slither-analyzer==0.11.6)" >&2; exit 1; }
cd "$root/contracts"
slither . --fail-medium --filter-paths "lib/|test/|script/|src/mocks/"
