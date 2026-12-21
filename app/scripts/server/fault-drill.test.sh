#!/usr/bin/env bash
# Fault drill for kestrel-watch.sh and the OnFailure path (r1b-ops-07), with fakes only: curl, pg_isready, redis-cli
# and systemctl are stubs in PATH, the webhook is a file, the clock is KESTREL_WATCH_NOW. Never a real server, never a
# real webhook. Run by deploy-local.test.sh (CI guard job) or on its own: bash scripts/server/fault-drill.test.sh
#
# The property, for each condition (Redis down, Postgres down, API down, worker down, the sanctions list over 48 h,
# and a unit that systemd gave up restarting): while it lasts, the watch runs every minute and posts EXACTLY ONE
# message within the hour; at the hour one reminder; on recovery exactly one all-clear; a healthy box posts nothing.
# App-level alerts (a failed advance job, sendAlert with Redis down) are drilled in the bun tests
# (src/lib/liveness.test.ts, src/lib/alerts.redis-down.test.ts).
# shellcheck disable=SC2034  # alert, clear and rc are read by check (eval)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WATCH="$HERE/kestrel-watch.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/kestrel-drill.XXXXXX")"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/faults" "$T/state"
pass=0; fail=0
check() { if eval "$2"; then pass=$((pass + 1)); printf 'ok    %s\n' "$1"; else fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; printf '      posts so far:\n'; sed 's/^/        /' "$T/posts" 2>/dev/null; fi; }

# ---- fakes
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
# fake curl: /health answers from the drill's fault files; the webhook comes as a config on stdin (-K -, r2-ops-02):
# its URL must never be an argument. The body is appended to the posts file.
url="${*: -1}"; body=""; cfg=0
while [[ $# -gt 0 ]]; do case "$1" in --data-binary|-d) body="$2"; shift 2 ;; -K) [[ "$2" == - ]] && cfg=1; shift 2 ;; *) shift ;; esac; done
if [[ "$cfg" == 1 ]]; then
  url="$(sed -n 's/^url = "\(.*\)"$/\1/p')"
elif [[ "$url" == https://hooks.* ]]; then
  echo "webhook URL on the command line" >>"$DRILL/argv-leaks"; exit 2
fi
if [[ "$url" == */health ]]; then
  [[ -e "$DRILL/faults/api" ]] && exit 7
  age="$(cat "$DRILL/faults/sanctions_age" 2>/dev/null || echo 3.5)"
  printf '{"ok":true,"chainId":4663,"version":"x","sanctionsAgeHours":%s}\n' "$age"; exit 0
fi
[[ -e "$DRILL/faults/webhook" ]] && exit 22
printf '%s\n' "$body" >>"$DRILL/posts"
EOF
cat >"$T/bin/pg_isready" <<'EOF'
#!/usr/bin/env bash
[[ -e "$DRILL/faults/postgres" ]] && exit 2; exit 0
EOF
cat >"$T/bin/redis-cli" <<'EOF'
#!/usr/bin/env bash
# the password comes in REDISCLI_AUTH only (r2-ops-02): on the command line it is a leak, without it Redis refuses
[[ "$*" == *drill-redis-pw* ]] && { echo "password on the command line" >>"$DRILL/argv-leaks"; exit 2; }
[[ -e "$DRILL/faults/redis" ]] && { echo "Could not connect to Redis at 127.0.0.1:6379: Connection refused" >&2; exit 1; }
[[ "${REDISCLI_AUTH:-}" == drill-redis-pw ]] || { echo "NOAUTH Authentication required."; exit 0; }
echo PONG
EOF
cat >"$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == is-enabled ]] && exit 0; exit 0
EOF
chmod +x "$T/bin/"*

printf 'drill-redis-pw\n' >"$T/redis.pass"; chmod 0600 "$T/redis.pass"
export DRILL="$T" PATH="$T/bin:$PATH" KESTREL_WATCH_STATE="$T/state" WORKER_HEARTBEAT_FILE="$T/heartbeat" \
  ALERT_WEBHOOK_URL="https://hooks.drill.invalid/x" SYSTEMCTL="$T/bin/systemctl" REDIS_PASS_FILE="$T/redis.pass"
T0=1900000000
heartbeat() { python3 -c 'import os,sys; os.utime(sys.argv[1], (int(sys.argv[2]), int(sys.argv[2])))' "$T/heartbeat" "$1"; }
: >"$T/heartbeat"
run() { KESTREL_WATCH_NOW="$1" bash "$WATCH" check 2>>"$T/log"; }
posts() { [[ -f "$T/posts" ]] && wc -l <"$T/posts" | tr -d ' ' || echo 0; }
matching() { grep -c "$1" "$T/posts" 2>/dev/null || true; }
reset() { rm -rf "$T/state" "$T/faults" "$T/posts"; mkdir -p "$T/state" "$T/faults"; }

# a healthy box, 10 runs: nothing posted
reset
for i in 0 1 2 3 4 5 6 7 8 9; do heartbeat $((T0 + i * 60)); run $((T0 + i * 60)); done
check "healthy: 10 runs, no message" '[[ "$(posts)" == 0 ]]'

# drill <name> <fault-on> <fault-off> <text in the alert> <text in the all-clear>
drill() {
  local name="$1" on="$2" off="$3" alert="$4" clear="$5" i now
  reset
  eval "$on"
  # 59 one-minute runs inside the hour (the worker keeps its heartbeat fresh unless the drill stops it)
  for i in $(seq 0 58); do
    now=$((T0 + i * 60))
    [[ "$name" == worker ]] || heartbeat "$now"
    run "$now"
  done
  check "$name: 59 runs in the hour, exactly one message, naming the cause" \
    '[[ "$(posts)" == 1 && "$(matching "$alert")" == 1 && "$(matching "kestrel critical")" == 1 ]]'
  now=$((T0 + 3600)); [[ "$name" == worker ]] || heartbeat "$now"; run "$now"
  check "$name: still down at the hour, one reminder" '[[ "$(posts)" == 2 && "$(matching "still: ")" == 1 ]]'
  eval "$off"
  for i in 61 62 63; do now=$((T0 + i * 60)); heartbeat "$now"; run "$now"; done
  check "$name: recovered, exactly one all-clear" '[[ "$(posts)" == 3 && "$(matching "kestrel ok")" == 1 && "$(matching "$clear")" == 1 ]]'
}

drill redis 'touch "$T/faults/redis"' 'rm -f "$T/faults/redis"' "Redis does not answer" "Redis answers again"
drill postgres 'touch "$T/faults/postgres"' 'rm -f "$T/faults/postgres"' "Postgres on 127.0.0.1:5432 does not answer" "Postgres answers again"
drill api 'touch "$T/faults/api"' 'rm -f "$T/faults/api"' "the API does not answer" "the API answers /health again"
drill worker 'heartbeat $((T0 - 600))' ':' "the worker has not written its heartbeat" "the worker is running again"
drill sanctions 'echo 49.2 >"$T/faults/sanctions_age"' 'echo 2.0 >"$T/faults/sanctions_age"' "the sanctions list is 49.2 h old" "the sanctions list is fresh again"

# the API crashes for good: systemd's OnFailure hook and the minute timer report it ONCE between them
reset
touch "$T/faults/api"
KESTREL_WATCH_NOW=$T0 bash "$WATCH" unit-failed kestrel-api.service 2>>"$T/log"
for i in $(seq 1 30); do heartbeat $((T0 + i * 60)); run $((T0 + i * 60)); done
check "api unit failed + 30 watch runs: one message (the OnFailure one)" \
  '[[ "$(posts)" == 1 && "$(matching "kestrel-api.service stopped and systemd gave up")" == 1 ]]'
rm -f "$T/faults/api"; heartbeat $((T0 + 1900)); run $((T0 + 1900))
check "api back: one all-clear" '[[ "$(posts)" == 2 && "$(matching "the API answers /health again")" == 1 ]]'

reset
heartbeat $((T0 - 600))
KESTREL_WATCH_NOW=$T0 bash "$WATCH" unit-failed kestrel-worker.service 2>>"$T/log"
for i in $(seq 1 10); do run $((T0 + i * 60)); done
check "worker unit failed + stale heartbeat for 10 runs: one message" '[[ "$(posts)" == 1 && "$(matching "kestrel-worker.service")" == 1 ]]'

# two faults at once: one message each, no more
reset
touch "$T/faults/redis" "$T/faults/postgres"
for i in $(seq 0 9); do heartbeat $((T0 + i * 60)); run $((T0 + i * 60)); done
check "Redis and Postgres down together: one message each" '[[ "$(posts)" == 2 && "$(matching "Redis does not answer")" == 1 && "$(matching "Postgres on")" == 1 ]]'

# the webhook itself is down: nothing is marked sent, so the alert goes out on the first run after it is back
reset
touch "$T/faults/redis" "$T/faults/webhook"
for i in 0 1 2; do heartbeat $((T0 + i * 60)); run $((T0 + i * 60)); done
rm -f "$T/faults/webhook"
for i in 3 4 5; do heartbeat $((T0 + i * 60)); run $((T0 + i * 60)); done
check "webhook down for 3 minutes: the alert is delivered once when it is back" '[[ "$(posts)" == 1 && "$(matching "Redis does not answer")" == 1 ]]'

# no webhook configured: logged only, never an error
reset
touch "$T/faults/redis"
( unset ALERT_WEBHOOK_URL; KESTREL_WATCH_NOW=$T0 bash "$WATCH" check 2>"$T/log.nohook" ); rc=$?
check "no ALERT_WEBHOOK_URL: exit 0, the alert is in the log, nothing posted" '[[ $rc == 0 && "$(posts)" == 0 ]] && grep -q "Redis does not answer" "$T/log.nohook"'

check "no secret on any command line during the whole drill (r2-ops-02)" '[[ ! -s "$T/argv-leaks" ]]'
check "the watch and alert units load only watch.env (r2-ops-02)" \
  '( for u in kestrel-watch.service kestrel-alert@.service; do [[ "$(grep -c "^EnvironmentFile=" "$HERE/systemd/$u")" == 1 ]] && grep -qx "EnvironmentFile=/etc/kestrel/watch.env" "$HERE/systemd/$u" || exit 1; done )'

check "the units wire it: OnFailure with a start limit on api and worker; worker heartbeat dir; timer every minute" \
  '( for u in api worker; do grep -q "^OnFailure=kestrel-alert@%n.service$" "$HERE/systemd/kestrel-$u.service" && grep -q "^StartLimitBurst=" "$HERE/systemd/kestrel-$u.service" || exit 1; done; grep -q "^StateDirectory=kestrel-worker$" "$HERE/systemd/kestrel-worker.service" && grep -q "^OnUnitActiveSec=1min$" "$HERE/systemd/kestrel-watch.timer" && grep -q "unit-failed %i" "$HERE/systemd/kestrel-alert@.service" )'

echo
echo "fault-drill.test.sh: $pass passed, $fail failed"
[[ "$fail" == 0 ]]
