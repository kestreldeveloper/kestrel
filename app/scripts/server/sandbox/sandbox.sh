#!/usr/bin/env bash
# The developer sandbox next to a live Kestrel: a second instance of the same build on Robinhood Chain testnet with the
# mock Provider. OFF by default: nothing here runs, installs or is copied by provision.sh or deploy.sh. Run as root ON
# the server, from a copy of app/scripts/server/sandbox. It writes only its own names (/opt/kestrel-sandbox,
# /etc/kestrel-sandbox, kestrel-sandbox-* units, database and role kestrel_sandbox, Redis db 1, port 8081,
# /etc/caddy/kestrel-sandbox.caddy) and never restarts a live unit. Never prints a secret.
#
#   sandbox.sh --preflight        print what --provision would do, change nothing
#   sandbox.sh --provision        user, folders, database, env, units (not enabled), Caddy site (staged, not served).
#                                 Needs a provisioned live box (Bun, /etc/kestrel/redis.pass, /etc/kestrel/domain)
#   KESTREL_ALLOW_SANDBOX_DEPLOY=1 sandbox.sh --deploy --sha <40-hex>
#                                 copy that release from /opt/kestrel/releases (it must have been healthy live: the same
#                                 build, already checked by deploy.sh), migrate, start, check; goes back on a failure
#   sandbox.sh --check            health-check the running sandbox, change nothing
#   sandbox.sh --enable-caddy     after the A record of sandbox-api.<domain>: validate, import, reload Caddy
#   sandbox.sh --off              stop and disable the sandbox units; data and settings stay
#
# KESTREL_TEST_ROOT: tests only, refused as root. Every path moves under that folder and the system commands are stubs.
set -euo pipefail
umask 022
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; }
say() { printf '[sandbox] %s\n' "$*"; }
die() { printf 'sandbox: %s\n' "$*" >&2; exit 1; }

MODE=""; SHA=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --preflight | --provision | --deploy | --check | --enable-caddy | --off) MODE="${1#--}"; shift ;;
    --sha) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; SHA="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ -n "$MODE" ]] || { usage >&2; exit 2; }

P=""; OWN=(-o root -g root)
if [[ -n "${KESTREL_TEST_ROOT:-}" ]]; then
  [[ "$(id -u)" != 0 ]] || die "KESTREL_TEST_ROOT is for tests only and is refused as root"
  P="$KESTREL_TEST_ROOT"; OWN=()
else
  [[ "$(id -u)" == 0 ]] || die "run as root"
fi
LIVE="$P/opt/kestrel"; LIVE_ETC="$P/etc/kestrel" # read only
BASE="$P/opt/kestrel-sandbox"; ETC="$P/etc/kestrel-sandbox"; UNITS="$P/etc/systemd/system"
CADDY_ETC="$P/etc/caddy"; SITE="$CADDY_ETC/kestrel-sandbox.caddy"; LOCK="$P/run/lock/kestrel-sandbox.lock.d"
RUNUSER=kestrel-sandbox; DB=kestrel_sandbox; PORT=8081; CHAIN=46630

point() {
  if [[ "$(uname)" == Linux ]]; then ln -sfn "$1" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
  else ln -sfn "$1" "$BASE/current"; fi
}
health() { # health <sha>: the body proves this release answers, as the sandbox, on testnet
  local body why deadline=$((SECONDS + ${KESTREL_HEALTH_TIMEOUT:-90}))
  while :; do
    body="$(curl -fsS -m 15 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)"
    why="$(python3 -c '
import json, sys
try:
    h = json.loads(sys.stdin.read())
except Exception:
    h = {}
want = {"ok": True, "environment": "sandbox", "chainId": int(sys.argv[2]), "version": sys.argv[1]}
print(", ".join(f"{k} is {h.get(k)!r}" for k, v in want.items() if h.get(k) != v))
' "$1" "$CHAIN" <<<"$body")"
    if [[ -z "$why" ]]; then say "api healthy: ${1:0:12}, chain $CHAIN, sandbox"; return 0; fi
    if ((SECONDS >= deadline)); then say "api UNHEALTHY: $why"; return 1; fi
    sleep "${KESTREL_HEALTH_POLL:-3}"
  done
}
worker_ok() { # the same process for a settle window (a crash loop moves the timestamp)
  local u=kestrel-sandbox-worker.service t0
  t0="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$u")"
  sleep "${KESTREL_SETTLE:-15}"
  if systemctl is-active --quiet "$u" && [[ -n "$t0" && "$t0" != 0 && "$t0" == "$(systemctl show -p ActiveEnterTimestampMonotonic --value "$u")" ]]; then
    say "worker running"; return 0
  fi
  say "worker UNHEALTHY (journalctl -u $u -n 50)"; return 1
}
start_and_check() { # start_and_check <sha>
  systemctl restart kestrel-sandbox-api.service || true
  health "$1" || return 1
  systemctl restart kestrel-sandbox-worker.service || true
  worker_ok
}

case "$MODE" in
  preflight)
    say "would: user $RUNUSER; $BASE/releases; $ETC/{db.env,sandbox.env} ($([[ -f "$ETC/sandbox.env" ]] && echo kept || echo new))"
    say "would: Postgres role and database $DB; Redis db 1 of the local server; port 127.0.0.1:$PORT"
    say "would: units kestrel-sandbox-{api,worker,migrate}.service and kestrel-sandbox.target (not enabled); $SITE staged"
    exit 0 ;;

  provision)
    [[ -x "$LIVE/bin/bun" && -s "$LIVE_ETC/redis.pass" ]] || die "no provisioned live Kestrel here (run provision.sh first)"
    domain="$(cat "$LIVE_ETC/domain" 2>/dev/null || true)"
    [[ "$domain" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die "no domain in $LIVE_ETC/domain (provision.sh --set-domain first)"
    getent passwd "$RUNUSER" >/dev/null || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$RUNUSER"
    install -d -m 0755 ${OWN[@]+"${OWN[@]}"} "$BASE" "$BASE/releases" "$ETC" "$UNITS"
    sql() { runuser -u postgres -- psql -X -At -v ON_ERROR_STOP=1; } # statements on stdin, never on a command line
    if [[ ! -f "$ETC/db.env" ]]; then
      pw="$(openssl rand -hex 24)"
      verb=CREATE; [[ "$(sql <<<"select 1 from pg_roles where rolname='$DB'")" != 1 ]] || verb=ALTER
      sql >/dev/null <<<"$verb ROLE $DB WITH LOGIN PASSWORD '$pw';"
      ( umask 077
        printf '# made by sandbox.sh; root 0600\nDATABASE_URL=postgres://%s:%s@127.0.0.1:5432/%s\nREDIS_URL=redis://:%s@127.0.0.1:6379/1\nWEBHOOK_SECRET_KEY=%s\n' \
          "$DB" "$pw" "$DB" "$(cat "$LIVE_ETC/redis.pass")" "$(openssl rand -hex 32)" >"$ETC/db.env" )
      unset pw
    fi
    [[ "$(sql <<<"select 1 from pg_database where datname='$DB'")" == 1 ]] || runuser -u postgres -- createdb -O "$DB" "$DB"
    if [[ ! -f "$ETC/sandbox.env" ]]; then ( umask 077; sed "s/__DOMAIN__/$domain/g" "$HERE/sandbox.env.example" >"$ETC/sandbox.env" ); fi
    chmod 0600 "$ETC/db.env" "$ETC/sandbox.env"
    for u in "$HERE"/systemd/*; do install -m 0644 ${OWN[@]+"${OWN[@]}"} "$u" "$UNITS/$(basename "$u")"; done
    systemctl daemon-reload
    if [[ -d "$CADDY_ETC" ]]; then
      sed "s/__SANDBOX_HOST__/sandbox-api.$domain/g" "$HERE/Caddyfile" >"$SITE.new"
      chmod 0644 "$SITE.new"; mv -f "$SITE.new" "$SITE"
    fi
    say "provisioned, nothing started. Next: --deploy --sha <a sha that is healthy live>, the A record sandbox-api.$domain, --enable-caddy"
    exit 0 ;;

  check)
    rev="$(cat "$BASE/current/REVISION" 2>/dev/null || true)"
    [[ -n "$rev" ]] || die "the sandbox is not deployed"
    rc=0; health "$rev" || rc=1; worker_ok || rc=1
    exit "$rc" ;;

  off)
    systemctl disable --now kestrel-sandbox.target kestrel-sandbox-api.service kestrel-sandbox-worker.service
    say "off: units stopped and disabled; $ETC, $BASE and the database stay"
    exit 0 ;;

  enable-caddy)
    main="$CADDY_ETC/Caddyfile"; new="$CADDY_ETC/.Caddyfile.sandbox-new"; bak="$CADDY_ETC/Caddyfile.before-sandbox"
    host="sandbox-api.$(cat "$LIVE_ETC/domain" 2>/dev/null || true)"
    [[ -f "$SITE" ]] || die "the site is not staged: run --provision first"
    getent ahosts "$host" >/dev/null || die "$host does not resolve yet: add the A record (DNS only, no proxy) first"
    if grep -qx "import $SITE" "$main"; then say "the site is already imported"; exit 0; fi
    # as provision.sh --enable-caddy: a copy is validated first, and the original comes back when the reload fails
    cp -p "$main" "$new"; printf '\nimport %s\n' "$SITE" >>"$new"
    if ! runuser -u caddy -- caddy validate --adapter caddyfile --config "$new" >/dev/null; then
      rm -f "$new"; die "$main plus the import does not validate: $main is unchanged"
    fi
    cp -p "$main" "$bak"; mv -f "$new" "$main"
    if ! systemctl reload caddy; then
      mv -f "$bak" "$main"; systemctl reload caddy || true
      die "caddy reload failed: the original $main is back"
    fi
    rm -f "$bak"
    say "Caddy serves $host: curl -s https://$host/health"
    exit 0 ;;
esac

# ---- deploy
[[ "${KESTREL_ALLOW_SANDBOX_DEPLOY:-}" == 1 ]] || die "refused: KESTREL_ALLOW_SANDBOX_DEPLOY=1 is not set"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "--sha needs a full 40-hex commit id"
[[ -f "$ETC/db.env" && -f "$ETC/sandbox.env" && -f "$UNITS/kestrel-sandbox-api.service" ]] || die "not provisioned: run --provision first"
grep -qx 'KESTREL_ENV=sandbox' "$ETC/sandbox.env" || die "$ETC/sandbox.env does not say KESTREL_ENV=sandbox: refusing"
src=""
for r in "$LIVE"/releases/*; do
  if [[ -e "$r/.healthy" && "$(cat "$r/REVISION" 2>/dev/null)" == "$SHA" ]]; then src="$r"; fi
done
[[ -n "$src" ]] || die "no healthy live release of $SHA in $LIVE/releases: deploy it live first (deploy.sh)"
[[ -f "$src/app/src/modules/sandbox/routes.ts" ]] || die "that release has no sandbox support"
mkdir -p "$(dirname "$LOCK")"
mkdir "$LOCK" 2>/dev/null || die "another sandbox deploy holds $LOCK (remove it if that run is dead)"
trap 'rmdir "$LOCK"' EXIT
rel="$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}-$$"; R="$BASE/releases/$rel"
prev="$(readlink "$BASE/current" 2>/dev/null || true)"
cp -R "$src" "$R"; rm -f "$R/.healthy"
[[ -n "$P" ]] || chown -R root:root "$R"
go_back() {
  if [[ -n "$prev" ]]; then point "$prev"; else rm -f "$BASE/current"; fi
  rm -rf "$R"
}
point "releases/$rel"
if ! systemctl start kestrel-sandbox-migrate.service; then
  go_back
  die "migrations failed or the settings were refused (journalctl -u kestrel-sandbox-migrate -n 30): current is back on ${prev:-nothing}, nothing restarted"
fi
if start_and_check "$SHA"; then
  systemctl enable --quiet kestrel-sandbox.target kestrel-sandbox-api.service kestrel-sandbox-worker.service
  touch "$R/.healthy"
  for r in "$BASE"/releases/*; do # keep this release and the one before it
    [[ "$r" == "$R" || "releases/$(basename "$r")" == "$prev" ]] || rm -rf "$r"
  done
  say "sandbox ${SHA:0:12} is up"
  exit 0
fi
go_back
if [[ -n "$prev" ]]; then
  start_and_check "$(cat "$BASE/current/REVISION")" || say "the previous release is unhealthy too: look now"
else
  systemctl stop kestrel-sandbox-api.service kestrel-sandbox-worker.service || true
fi
die "release $rel failed its checks: current is back on ${prev:-nothing}"
