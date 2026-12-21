#!/usr/bin/env bash
# r2-ops-02 regression (the round 2 review PoC, flipped to assert the safe behaviour): kestrel-watch.sh must never put
# the Redis password or the alert webhook URL on a process command line (argv is readable by every local user through
# ps and /proc/<pid>/cmdline), and its units must load only /etc/kestrel/watch.env.
#
# Fakes only: redis-cli and curl are stubs in PATH that record their own argv, environment and stdin; the webhook is
# a file. No server, no network. Usage: bash watch-secrets.test.sh [path/to/kestrel-watch.sh]  (default: the sibling)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WATCH="${1:-$HERE/kestrel-watch.sh}"
# shellcheck disable=SC2034  # UNITS is read by check (eval)
UNITS="${UNITS_DIR:-$(cd "$(dirname "$WATCH")" && pwd -P)/systemd}"
T="$(mktemp -d "${TMPDIR:-/tmp}/kestrel-watch-secrets.XXXXXX")"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/state"
pass=0; fail=0
check() { if eval "$2"; then pass=$((pass + 1)); printf 'ok    %s\n' "$1"; else fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; fi; }

PASS="pw-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
HOOK="https://hooks.drill.invalid/T000/B000/secret-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
printf '%s\n' "$PASS" >"$T/redis.pass"; chmod 0600 "$T/redis.pass"

cat >"$T/bin/redis-cli" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DRILL/argv"
printf '%s\n' "${REDISCLI_AUTH:-}" >>"$DRILL/redis-auth"
echo PONG
EOF
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DRILL/argv"
cfg=""
for a in "$@"; do [[ "$a" == - ]] && cfg="$(cat)"; done
printf '%s\n' "$cfg" >>"$DRILL/curl-config"
[[ "$*" == */health* ]] && { printf '{"ok":true,"sanctionsAgeHours":1}\n'; exit 0; }
printf 'posted\n' >>"$DRILL/posts"
EOF
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"$DRILL/argv"; exit 0\n' >"$T/bin/pg_isready"
printf '#!/usr/bin/env bash\nexit 1\n' >"$T/bin/systemctl"
chmod +x "$T/bin/"*

# watch.env's keys, plus REDIS_URL as the old units gave it from db.env (the PoC's setting: the script must not use it
# even when it is there). The API is down, so an alert posts.
export DRILL="$T" PATH="$T/bin:$PATH" KESTREL_WATCH_STATE="$T/state" SYSTEMCTL="$T/bin/systemctl" \
  KESTREL_HEALTH_URL="http://127.0.0.1:9/health" REDIS_HOST=127.0.0.1 REDIS_PORT=6379 REDIS_PASS_FILE="$T/redis.pass" \
  ALERT_WEBHOOK_URL="$HOOK" REDIS_URL="redis://:$PASS@127.0.0.1:6379/0"
unset REDISCLI_AUTH
KESTREL_WATCH_NOW=1900000000 bash "$WATCH" unit-failed kestrel-api.service 2>/dev/null
KESTREL_WATCH_NOW=1900000060 bash "$WATCH" check 2>/dev/null

check "an alert was posted (the drill ran)" '[[ -s "$T/posts" ]]'
check "no child process had the Redis password in argv" '! grep -qF "$PASS" "$T/argv"'
check "no child process had the webhook URL in argv" '! grep -qF "$HOOK" "$T/argv"'
check "redis-cli got the password through REDISCLI_AUTH" 'grep -qxF "$PASS" "$T/redis-auth"'
check "curl got the webhook URL from its config on stdin (-K -)" 'grep -qF "url = \"$HOOK\"" "$T/curl-config"'
check "kestrel-watch.sh no longer reads REDIS_URL" '! grep -qE "REDIS_URL|redis-cli[^|]*-u " "$WATCH"'

# the units: only watch.env, never api.env or db.env
for u in kestrel-watch.service kestrel-alert@.service; do
  check "$u loads only /etc/kestrel/watch.env" \
    '[[ "$(grep -c "^EnvironmentFile=" "$UNITS/$u")" == 1 ]] && grep -qx "EnvironmentFile=/etc/kestrel/watch.env" "$UNITS/$u" && ! grep -qE "api\.env|db\.env" <(grep -v "^#" "$UNITS/$u")'
done

echo
echo "watch-secrets.test.sh: $pass passed, $fail failed"
[[ "$fail" == 0 ]]
