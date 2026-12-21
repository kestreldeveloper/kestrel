#!/usr/bin/env bash
# r3-auth-02 regression (round 3 review PoC watch-env-stale.test.sh, flipped to assert the safe behaviour).
# ALERT_WEBHOOK_URL has one source of truth, /etc/kestrel/api.env: when an operator rotates the webhook there (the
# alerts.md step: edit api.env, restart api and worker; no deploy), the next run of kestrel-watch and kestrel-alert@
# posts to the new URL, because both units re-sync watch.env as root before each run (ExecStartPre=-+).
# The test runs provision.sh under KESTREL_TEST_ROOT (non-root, files under a temp folder), then runs each unit's
# ExecStartPre= lines the way systemd would (pinned paths mapped to this folder). No network, nothing posted.
# Usage: watch-env-sync.test.sh [<app>/scripts/server]   (default: the folder of this script)
# shellcheck disable=SC2016,SC2034  # check() evals its single-quoted condition, which reads these variables
set -uo pipefail
S="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)}"
T="$(mktemp -d "${TMPDIR:-/tmp}/r3-watchenv.XXXXXX")"; trap 'rm -rf "$T"' EXIT
pass=0; fail=0
check() { if eval "$2"; then pass=$((pass + 1)); printf 'ok    %s\n' "$1"; else fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; fi; }
E="$T/etc/kestrel"
mkdir -p "$E"
printf 'pw-test\n' >"$E/redis.pass"
printf 'ALERT_WEBHOOK_URL=https://hooks.invalid/OLD\n' >"$E/api.env"
KESTREL_TEST_ROOT="$T" bash "$S/provision.sh" --watch-env >/dev/null || { echo "FAIL  provision --watch-env did not run"; exit 1; }
hook() { sed -n 's/^ALERT_WEBHOOK_URL=//p' "$E/watch.env"; }

# what systemd runs before the unit's ExecStart=: every ExecStartPre= line, its prefixes (-, +) stripped, the pinned
# kit path mapped to this folder; prints the commands' output
start_pre() { # $1 = unit file
  local line cmd out=""
  while IFS= read -r line; do
    cmd="${line#ExecStartPre=}"; cmd="${cmd#[-+]}"; cmd="${cmd#[-+]}"
    cmd="${cmd//\/usr\/local\/lib\/kestrel\//$S/}"
    out+="$(KESTREL_TEST_ROOT="$T" bash -c "bash $cmd" 2>&1)"
  done < <(grep '^ExecStartPre=' "$1")
  printf '%s' "$out"
}

for u in kestrel-watch.service kestrel-alert@.service; do
  printf 'ALERT_WEBHOOK_URL=https://hooks.invalid/OLD\n' >"$E/api.env"
  KESTREL_TEST_ROOT="$T" bash "$S/provision.sh" --watch-env >/dev/null
  # the operator rotates the webhook as alerts.md says: api.env only, no deploy
  printf 'ALERT_WEBHOOK_URL=https://hooks.invalid/NEW-%s\n' "$u" >"$E/api.env"
  start_pre "$S/systemd/$u" >/dev/null
  got="$(hook)"
  echo "[r3-auth-02] $u: api.env now has .../NEW-$u; the run posts to: $got"
  check "$u follows api.env at its next run (no deploy)" '[[ "$got" == "https://hooks.invalid/NEW-$u" ]]'
  check "$u re-syncs as root and a failed sync never stops the alert itself (ExecStartPre=-+)" \
    'grep -qx "ExecStartPre=-+/usr/local/lib/kestrel/provision.sh --watch-env-sync" "$S/systemd/$u"'
done

# a run with nothing changed rewrites nothing and prints nothing (it runs every minute)
inode() { stat -c %i "$1" 2>/dev/null || stat -f %i "$1"; }
before="$(inode "$E/watch.env")"
quiet="$(start_pre "$S/systemd/kestrel-watch.service")"
after="$(inode "$E/watch.env")"
check "an unchanged sync is silent and leaves watch.env in place" '[[ -z "$quiet" && "$before" == "$after" ]]'
mode="$(stat -c %a "$E/watch.env" 2>/dev/null || stat -f %Lp "$E/watch.env")"
check "watch.env stays 0640 with the watch's keys only" \
  '[[ "$mode" == 640 && "$(grep -v "^#" "$E/watch.env" | cut -d= -f1 | sort | tr "\n" " ")" == "ALERT_WEBHOOK_URL KESTREL_HEALTH_URL REDIS_HOST REDIS_PASS_FILE REDIS_PORT " ]]'
# an emptied webhook reaches the watch too (alerts then only logged), and the password copy follows redis.pass
printf 'ALERT_WEBHOOK_URL=\n' >"$E/api.env"; printf 'pw-rotated\n' >"$E/redis.pass"
start_pre "$S/systemd/kestrel-watch.service" >/dev/null
check "a removed webhook and a rotated Redis password reach the watch at its next run" \
  '[[ -z "$(hook)" ]] && cmp -s "$E/redis.pass" "$E/watch-redis.pass"'

echo "watch-env-sync.test.sh: $pass passed, $fail failed"
[[ "$fail" == 0 ]]
