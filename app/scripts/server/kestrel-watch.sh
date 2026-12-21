#!/usr/bin/env bash
# kestrel-watch: liveness alerts that need neither Redis nor Postgres nor the app (r1b-ops-07).
#
#   kestrel-watch.sh check               run by kestrel-watch.timer every minute
#   kestrel-watch.sh unit-failed <unit>  run by kestrel-alert@<unit>.service when systemd gives up restarting a unit
#
# check probes, each under its own alert key:
#   api        GET $KESTREL_HEALTH_URL answers {"ok":true,...}
#   worker     the worker's heartbeat file ($WORKER_HEARTBEAT_FILE) is younger than $HEARTBEAT_MAX_AGE_S
#   postgres   pg_isready on 127.0.0.1:5432
#   redis      redis-cli PING to $REDIS_HOST:$REDIS_PORT answers PONG (the password from $REDIS_PASS_FILE)
#   sanctions  /health sanctionsAgeHours is at most $SANCTIONS_ALERT_HOURS (48)
#
# Each key posts ONE message when it goes wrong, a reminder at most every $REPEAT_S (an hour) while it stays wrong,
# and one all-clear when it recovers. The state is one file per key under $KESTREL_WATCH_STATE (StateDirectory), so a
# restart of anything else never resends. unit-failed uses the same keys as check (kestrel-api -> api), so a crashed
# API is one message, not two. The post goes to ALERT_WEBHOOK_URL (Slack and Discord accept {text, content}); with no
# URL set the alert is only logged to the journal.
#
# No secret on a command line (r2-ops-02): argv is readable by every local user (ps, /proc/<pid>/cmdline). The Redis
# password is read here from REDIS_PASS_FILE (kestrel-watch 0600) and reaches redis-cli as REDISCLI_AUTH in its
# environment; the webhook URL reaches curl as a config on stdin (curl -K -). The units load only
# /etc/kestrel/watch.env (root:kestrel-watch 0640, written by provision.sh --watch-env with just these keys), never
# api.env or db.env.
set -uo pipefail

STATE="${KESTREL_WATCH_STATE:-/var/lib/kestrel-watch}"
HEALTH_URL="${KESTREL_HEALTH_URL:-http://127.0.0.1:8080/health}"
HEARTBEAT="${WORKER_HEARTBEAT_FILE:-/var/lib/kestrel-worker/heartbeat}"
HEARTBEAT_MAX_AGE_S="${HEARTBEAT_MAX_AGE_S:-180}"
SANCTIONS_ALERT_HOURS="${SANCTIONS_ALERT_HOURS:-48}"
REPEAT_S="${REPEAT_S:-3600}"
PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-5432}"
REDIS_HOST="${REDIS_HOST:-127.0.0.1}"
REDIS_PORT="${REDIS_PORT:-6379}"
REDIS_PASS_FILE="${REDIS_PASS_FILE:-}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
NOW="${KESTREL_WATCH_NOW:-$(date +%s)}"
HOST="$(hostname 2>/dev/null || echo server)"

log() { printf 'kestrel-watch: %s\n' "$*" >&2; }

curl_url_config() { # $1 = URL: a curl config line for it on stdout (curl -K -), so the URL is never in argv
  local u="$1"
  [[ "$u" != *$'\n'* && "$u" != *$'\r'* ]] || return 1
  u="${u//\\/\\\\}"; u="${u//\"/\\\"}"
  printf 'url = "%s"\n' "$u"
}

post() { # $1 = text; 0 when delivered (or no webhook configured), 1 when the post failed
  local text="$1" body
  log "$text"
  [[ -n "${ALERT_WEBHOOK_URL:-}" ]] || return 0
  body="$(python3 -c 'import json,sys; t=sys.argv[1]; print(json.dumps({"text": t, "content": t}))' "$text")" || return 1
  curl_url_config "$ALERT_WEBHOOK_URL" \
    | curl -fsS --max-time 10 -X POST -H 'content-type: application/json' --data-binary "$body" -K - >/dev/null 2>&1
}

redis_ping() { # PONG when Redis answers; the password goes to redis-cli in its environment only
  local pass=""
  if [[ -n "$REDIS_PASS_FILE" && -r "$REDIS_PASS_FILE" ]]; then pass="$(<"$REDIS_PASS_FILE")"; fi
  (
    if [[ -n "$pass" ]]; then export REDISCLI_AUTH="$pass"; else unset REDISCLI_AUTH; fi
    with_timeout 5 redis-cli --no-auth-warning -h "$REDIS_HOST" -p "$REDIS_PORT" ping 2>/dev/null
  )
}

down() { # $1 = key, $2 = what is wrong
  local key="$1" msg="$2" since sent
  if [[ ! -f "$STATE/$key.down" ]]; then
    printf '%s\n' "$NOW" >"$STATE/$key.down"
    post "[kestrel critical] $HOST: $msg" && printf '%s\n' "$NOW" >"$STATE/$key.sent"
    return
  fi
  since="$(cat "$STATE/$key.down" 2>/dev/null || echo "$NOW")"
  sent="$(cat "$STATE/$key.sent" 2>/dev/null || echo 0)"
  if ((NOW - sent >= REPEAT_S)); then
    post "[kestrel critical] $HOST: still: $msg (for $(((NOW - since) / 60)) min)" && printf '%s\n' "$NOW" >"$STATE/$key.sent"
  fi
}

up() { # $1 = key, $2 = what recovered
  local key="$1" msg="$2" since
  [[ -f "$STATE/$key.down" ]] || return 0
  since="$(cat "$STATE/$key.down" 2>/dev/null || echo "$NOW")"
  if [[ -f "$STATE/$key.sent" ]]; then
    post "[kestrel ok] $HOST: $msg (was down $(((NOW - since) / 60)) min)" || return 0
  fi
  rm -f "$STATE/$key.down" "$STATE/$key.sent"
}

with_timeout() { # $1 = seconds, then the command
  local s="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"; else "$@"; fi
}

key_of_unit() {
  case "$1" in
    kestrel-api*) echo api ;;
    kestrel-worker*) echo worker ;;
    *) echo "unit-${1%.service}" ;;
  esac
}

check() {
  local health age_h mtime age
  # api (and the sanctions age it reports)
  if health="$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null)" \
    && [[ "$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("ok") is True)' "$health" 2>/dev/null)" == True ]]; then
    up api "the API answers /health again"
    age_h="$(python3 -c 'import json,sys; a=json.loads(sys.argv[1]).get("sanctionsAgeHours"); print("" if a is None else a)' "$health" 2>/dev/null)"
    if [[ -z "$age_h" ]]; then
      down sanctions "no sanctions list is loaded (sanctionsAgeHours is null): quotes screen against nothing or are refused. Run the refresh by hand (runbook alerts.md)."
    elif python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) > float(sys.argv[2]) else 1)' "$age_h" "$SANCTIONS_ALERT_HOURS"; then
      down sanctions "the sanctions list is ${age_h} h old (over ${SANCTIONS_ALERT_HOURS} h): the daily OFAC refresh is failing. See runbook alerts.md."
    else
      up sanctions "the sanctions list is fresh again (${age_h} h)"
    fi
  else
    down api "the API does not answer $HEALTH_URL: buyers cannot quote or pay. See runbook alerts.md."
  fi

  # worker: the heartbeat file it rewrites every 30 s (only once a release with the worker is enabled)
  if "$SYSTEMCTL" is-enabled --quiet kestrel-worker.service 2>/dev/null; then
    mtime="$(python3 -c 'import os,sys; print(int(os.stat(sys.argv[1]).st_mtime))' "$HEARTBEAT" 2>/dev/null || echo 0)"
    age=$((NOW - mtime))
    if ((mtime > 0 && age <= HEARTBEAT_MAX_AGE_S)); then
      up worker "the worker is running again"
    else
      down worker "the worker has not written its heartbeat for $((mtime > 0 ? age : -1)) s: orders are not moving. See runbook alerts.md."
    fi
  fi

  if pg_isready -q -h "$PG_HOST" -p "$PG_PORT" -t 5 >/dev/null 2>&1; then
    up postgres "Postgres answers again"
  else
    down postgres "Postgres on $PG_HOST:$PG_PORT does not answer: the API and worker are failing. See runbook alerts.md."
  fi

  if [[ "$(redis_ping)" == PONG ]]; then
    up redis "Redis answers again"
  else
    down redis "Redis does not answer: order jobs, rate limits and sessions are failing. See runbook alerts.md."
  fi
}

main() {
  install -d -m 0750 "$STATE" 2>/dev/null || mkdir -p "$STATE"
  # one run at a time (the timer and an OnFailure hook can meet)
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$STATE/.lock"
    flock -w 30 9 || { log "another run holds the lock"; exit 0; }
  fi
  case "${1:-}" in
    check) check ;;
    unit-failed)
      local unit="${2:?unit-failed needs the unit name}"
      down "$(key_of_unit "$unit")" "$unit stopped and systemd gave up restarting it. See runbook alerts.md."
      ;;
    *) echo "usage: kestrel-watch.sh check | unit-failed <unit>" >&2; exit 2 ;;
  esac
}

main "$@"
