#!/usr/bin/env bash
# Tests of the server kit without a server: deploy.sh against a fake root (KESTREL_TEST_ROOT) with stub systemctl,
# curl, journalctl and bun, a throwaway git origin, and provision.sh --units-only. Also: bash -n on every script of
# the kit and of token-ca, shellcheck when installed, and env.example listing every key of app/src/config.ts.
# Nothing real is touched: no server, no network, no systemd. Run from anywhere: bash app/scripts/server/deploy-local.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
APP="$(cd "$HERE/../.." && pwd -P)"
T="$(mktemp -d "${TMPDIR:-/tmp}/kestrel-deploy-test.XXXXXX")"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { pass=$((pass + 1)); printf 'ok    %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; [[ -z "${2:-}" ]] || printf '%s\n' "$2" | tail -25 | sed 's/^/      | /'; }
check() { if eval "$2"; then ok "$1"; else bad "$1" "${OUT:-}"; fi; }

# ---------------------------------------------------------------- lint
SCRIPTS=()
for f in "$HERE"/*.sh "$HERE"/sandbox/*.sh "$APP"/scripts/token-ca/*.sh "$APP"/scripts/token-ca/sbin/*; do
  [[ -f "$f" ]] || continue
  SCRIPTS+=("$f")
  if bash -n "$f"; then ok "bash -n $(basename "$f")"; else bad "bash -n $(basename "$f")"; fi
done
if command -v shellcheck >/dev/null 2>&1; then
  if OUT="$(shellcheck -S warning "${SCRIPTS[@]}" 2>&1)"; then ok "shellcheck (warnings and errors)"
  else bad "shellcheck (warnings and errors)" "$OUT"; fi
else
  echo "skip  shellcheck (not installed)"
fi

# ---------------------------------------------------------------- env.example covers config.ts
missing=""
for k in $(grep -oE '^  [A-Z][A-Z0-9_]+:' "$APP/src/config.ts" | tr -d ' :' | sort -u); do
  grep -qE "^(#OWNER |# +)?$k=" "$HERE/env.example" || missing+="$k "
done
OUT="missing in env.example: $missing"
check "env.example lists every key of config.ts" '[[ -z "$missing" ]]'
check "env.example keeps the Provider off until go" \
  'grep -qx "PROVIDER_MODE=mock" "$HERE/env.example" && grep -qx "PROVIDER_LIVE_WRITES=false" "$HERE/env.example"'
OUT="$(grep -nE '^([A-Z_]*(_KEY|SECRET|TOKEN)|BUNDLER_URL|ALERT_WEBHOOK_URL|DATABASE_URL|REDIS_URL)=.+' "$HERE/env.example" || true)"
check "env.example holds no secret value" '[[ -z "$OUT" ]]'

# ---------------------------------------------------------------- fake root, stubs, origin
ROOT="$T/root"; BIN="$T/bin"; PIN="$T/pin"
mkdir -p "$ROOT/opt/kestrel/releases" "$ROOT/opt/kestrel/bin" "$ROOT/etc/kestrel" "$BIN" "$PIN"
cp -R "$HERE/." "$PIN/"
section() { awk -v want="## file: $1" '/^## file: /{on=($0==want); next} on' "$HERE/env.example"; }
printf 'DATABASE_URL=postgres://kestrel:x@127.0.0.1:5432/kestrel\nREDIS_URL=redis://127.0.0.1:6379/0\n' >"$ROOT/etc/kestrel/db.env"
section api.env | sed 's/__DOMAIN__/example.test/g; s/^#OWNER ALERT_WEBHOOK_URL=/ALERT_WEBHOOK_URL=https:\/\/hooks.example.test\/x/; s/^#OWNER FEE_SAFE_ADDRESS=/FEE_SAFE_ADDRESS=0x000000000000000000000000000000000000dEaD/; s/^#OWNER RECEIPT_ANCHOR_ADDRESS=/RECEIPT_ANCHOR_ADDRESS=0x000000000000000000000000000000000000bEEF/; s/^#OWNER PROVIDER_API_KEY=/PROVIDER_API_KEY=fake-test-value/; s/^#OWNER PROVIDER_API_SECRET=/PROVIDER_API_SECRET=fake-test-value/; s/^#OWNER PROVIDER_WEBHOOK_SECRET=/PROVIDER_WEBHOOK_SECRET=fake-test-value/; s/^#OWNER BATCH_EMAIL_KEY=/BATCH_EMAIL_KEY=abababababababababababababababababababababababababababababababab/; s/^#OWNER MAIL_API_KEY=/MAIL_API_KEY=fake-test-value/; s/^#OWNER MAIL_FROM=/MAIL_FROM=cards@example.test/' >"$ROOT/etc/kestrel/api.env"
section worker.env | sed 's/^#OWNER ANCHORER_KEYSTORE_FILE=/ANCHORER_KEYSTORE_FILE=\/etc\/kestrel\/anchorer\/keystore.json/; s/^#OWNER ANCHORER_PASSWORD_FILE=/ANCHORER_PASSWORD_FILE=\/etc\/kestrel\/anchorer\/password/' >"$ROOT/etc/kestrel/worker.env"
cp "$ROOT/etc/kestrel/api.env" "$T/api.env.good"
cat >"$BIN/systemctl" <<EOF
#!/bin/bash
echo "\$*" >>"$T/calls"
case "\$1" in
  start) [[ "\$2" == kestrel-migrate.service && -e "$T/migrate-fail" ]] && exit 1; exit 0 ;;
  show) echo 123 ;;
  is-active) [[ "\$*" == *--quiet* ]] || echo active; exit 0 ;;
esac
exit 0
EOF
cat >"$BIN/curl" <<EOF
#!/bin/bash
if [[ "\$*" == *eth_chainId* ]]; then printf '{"jsonrpc":"2.0","id":1,"result":"%s"}' "\$(cat "$T/chain" 2>/dev/null || echo 0x1237)"; exit 0; fi
if [[ "\$*" == */health* ]]; then
  rev="\$(cat "$ROOT/opt/kestrel/current/REVISION" 2>/dev/null)"
  ver="\$rev"; [[ -e "$T/health-bad-\$rev" ]] && ver=bad
  printf '{"ok":true,"chainId":4663,"version":"%s"}\n200' "\$ver"; exit 0
fi
exit 7
EOF
printf '#!/bin/bash\nexit 0\n' >"$BIN/journalctl"
cat >"$ROOT/opt/kestrel/bin/bun" <<EOF
#!/bin/bash
case "\$1" in
  --version) echo 1.4.5 ;;
  install) mkdir -p node_modules/hono && echo '{}' >node_modules/hono/package.json ;;
  -e) [[ -e "$T/config-bad" ]] && { echo "Invalid backend configuration: CHAIN_ID" >&2; exit 1; }; exit 0 ;;
esac
EOF
chmod +x "$BIN"/* "$ROOT/opt/kestrel/bin/bun"

git init -q --bare -b main "$T/origin.git"
git init -q -b main "$T/work"
W="$T/work"
gw() { git -C "$W" -c user.name=t -c user.email=t@example.test -c commit.gpgsign=false "$@"; }
mkdir -p "$W/app/src/bin" "$W/app/scripts/server"
echo '// server' >"$W/app/src/bin/server.ts"; echo 'lock' >"$W/app/bun.lock"; echo '{}' >"$W/app/package.json"
echo '// migrate' >"$W/app/src/bin/migrate.ts"; cp "$HERE/env.example" "$W/app/scripts/server/"
gw add -A; gw commit -q -m A; A="$(gw rev-parse HEAD)"
echo '// worker' >"$W/app/src/bin/worker.ts"; gw add -A; gw commit -q -m B; B="$(gw rev-parse HEAD)"
echo '// d' >>"$W/app/src/bin/server.ts"; gw add -A; gw commit -q -m D; D="$(gw rev-parse HEAD)"
gw push -q "$T/origin.git" main
gw checkout -q -b side; echo '// side' >>"$W/app/src/bin/server.ts"; gw add -A; gw commit -q -m C; C="$(gw rev-parse HEAD)"
gw push -q "$T/origin.git" side
printf 'file://%s\n' "$T/origin.git" >"$ROOT/etc/kestrel/repo.url"

dep() { # dep <args...>: runs the pinned deploy.sh; sets RC and OUT
  set +e
  OUT="$(env PATH="$BIN:$PATH" KESTREL_TEST_ROOT="$ROOT" KESTREL_SETTLE=0 KESTREL_PRE_SLEEP=0 KESTREL_HEALTH_TIMEOUT=0 \
    KESTREL_HEALTH_POLL=0 DEPLOY_RETRY_WAITS=0 KESTREL_LOCK_WAIT=5 "$@" 2>&1)"
  RC=$?
  set -e
}
cur() { cat "$ROOT/opt/kestrel/current/REVISION" 2>/dev/null || echo none; }
nrel() { find "$ROOT/opt/kestrel/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '; }

# ---------------------------------------------------------------- deploy.sh
dep bash "$PIN/deploy.sh" --sha "$A"
check "refused without KESTREL_ALLOW_REAL_DEPLOY=1, nothing staged" '[[ $RC == 1 && $(nrel) == 0 && "$OUT" == *"real-deploy guard"* ]]'
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "${A:0:12}"
check "a short sha is refused" '[[ $RC == 1 && "$OUT" == *"40-hex"* ]]'
dep bash "$PIN/deploy.sh"
check "no mode is a usage error (exit 2)" '[[ $RC == 2 ]]'

sed -i.bak 's/^ALERT_WEBHOOK_URL=.*/#OWNER ALERT_WEBHOOK_URL=/' "$ROOT/etc/kestrel/api.env"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$A"
check "an unfilled owner line refuses (75), nothing switched" '[[ $RC == 75 && $(cur) == none && $(nrel) == 0 && "$OUT" == *ALERT_WEBHOOK_URL* ]]'
printf 'NODE_ENV=development\n' >"$ROOT/etc/kestrel/rehearsal.env"
sed -i.bak 's/example.test/__DOMAIN__/' "$ROOT/etc/kestrel/api.env"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$A"
check "r1b-ops-08: rehearsal.env on a 4663 box is refused without --rehearsal (75), nothing switched" \
  '[[ $RC == 75 && $(cur) == none && "$OUT" == *"rehearsal.env exists on a mainnet"* ]]'
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$A" --rehearsal
check "rehearsal state: first deploy clones the repo and goes live with owner lines left" \
  '[[ $RC == 0 && $(cur) == "$A" && -d "$ROOT/opt/kestrel/repo/.git" && "$OUT" == *REHEARSAL* ]]'
check "release.env carries the sha; the release is marked healthy" \
  '[[ "$(cat "$ROOT/opt/kestrel/current/release.env")" == "APP_VERSION=$A" && -e "$ROOT/opt/kestrel/current/.healthy" ]]'
check "migrations ran before the API restart; no worker entry: worker disabled" \
  'm="$(grep -n "^start kestrel-migrate" "$T/calls" | cut -d: -f1)"; a="$(grep -n "^restart kestrel-api" "$T/calls" | cut -d: -f1)"; [[ -n "$m" && -n "$a" && "$m" -lt "$a" ]] && grep -q "disable --now --quiet kestrel-worker" "$T/calls" && ! grep -q "restart kestrel-worker" "$T/calls"'
check "units installed from the pinned copy; deploy log written" \
  '[[ -f "$ROOT/etc/systemd/system/kestrel-api.service" && -f "$ROOT/usr/local/sbin/kestrel-backup" && -s "$ROOT/var/log/kestrel/deploy.log" ]]'
rm -f "$ROOT/etc/kestrel/rehearsal.env"; cp "$T/api.env.good" "$ROOT/etc/kestrel/api.env"; : >"$T/calls"

dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$B"
check "deploy B: api then worker restarted and healthy" \
  '[[ $RC == 0 && $(cur) == "$B" ]] && grep -q "restart kestrel-worker.service" "$T/calls" && [[ "$OUT" == *"ok    worker"* ]]'

dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$C"
check "a commit not on origin/main is refused (75), current unchanged" '[[ $RC == 75 && $(cur) == "$B" && "$OUT" == *"not on origin/main"* ]]'

echo 0x1 >"$T/chain"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$D"
check "an RPC on another chain is refused (75)" '[[ $RC == 75 && $(cur) == "$B" && "$OUT" == *"not CHAIN_ID 4663"* ]]'
rm -f "$T/chain"

touch "$T/config-bad"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$D"
check "a config that does not load is refused (75), the staged release removed" '[[ $RC == 75 && $(cur) == "$B" && $(nrel) == 2 ]]'
rm -f "$T/config-bad"

touch "$T/migrate-fail"; : >"$T/calls"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$D"
check "failed migrations: link back on B, nothing restarted (exit 1)" \
  '[[ $RC == 1 && $(cur) == "$B" ]] && ! grep -q "^restart" "$T/calls"'
rm -f "$T/migrate-fail"

touch "$T/health-bad-$D"; : >"$T/calls"
dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$D"
check "D fails its health check: back on B and healthy (exit 1)" \
  '[[ $RC == 1 && $(cur) == "$B" && "$OUT" == *"went back to"* && "$OUT" == *"(healthy)"* ]]'
rm -f "$T/health-bad-$D"

dep bash "$PIN/deploy.sh" --check
check "--check on the running release: healthy, no arming needed" '[[ $RC == 0 && "$OUT" == *"all healthy"* ]]'

dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --rollback
check "--rollback goes back to the previous healthy release (A)" '[[ $RC == 0 && $(cur) == "$A" ]]'

dep env KESTREL_ALLOW_REAL_DEPLOY=1 bash "$PIN/deploy.sh" --sha "$D"
check "D deploys once healthy" '[[ $RC == 0 && $(cur) == "$D" ]]'

# ---------------------------------------------------------------- provision.sh
set +e; OUT="$(KESTREL_TEST_ROOT="$T/units" bash "$HERE/provision.sh" --units-only 2>&1)"; RC=$?; set -e
check "provision.sh --units-only installs every unit into a test root" \
  '[[ $RC == 0 && -f "$T/units/etc/systemd/system/kestrel-worker.service" && -f "$T/units/etc/systemd/system/kestrel.target" ]]'
set +e; OUT="$(KESTREL_TEST_ROOT="$T/units" bash "$HERE/provision.sh" --preflight 2>&1)"; RC=$?; set -e
check "provision.sh refuses a test root outside --units-only and --watch-env" '[[ $RC == 1 ]]'

# --watch-env (r2-ops-02): only the watch's keys, 0640; the Redis password as a 0600 file named by path
W="$T/wenv"; mkdir -p "$W/etc/kestrel"
printf 'testpass-%s\n' "$RANDOM$RANDOM" >"$W/etc/kestrel/redis.pass"; chmod 0600 "$W/etc/kestrel/redis.pass"
printf 'NODE_ENV=production\nALERT_WEBHOOK_URL=https://hooks.example.test/w\nSESSION_SECRET=s3cr3t\n' >"$W/etc/kestrel/api.env"
printf 'DATABASE_URL=postgres://kestrel:dbpw@127.0.0.1:5432/kestrel\n' >"$W/etc/kestrel/db.env"
set +e; OUT="$(KESTREL_TEST_ROOT="$W" bash "$HERE/provision.sh" --watch-env 2>&1)"; RC=$?; set -e
mode() { python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$1"; }
check "provision.sh --watch-env writes watch.env 0640 with only its keys" \
  '[[ $RC == 0 && "$(mode "$W/etc/kestrel/watch.env")" == 0o640 && "$(grep -v "^#" "$W/etc/kestrel/watch.env" | cut -d= -f1 | sort | tr "\n" " ")" == "ALERT_WEBHOOK_URL KESTREL_HEALTH_URL REDIS_HOST REDIS_PASS_FILE REDIS_PORT " ]]'
check "watch.env carries the webhook from api.env and no other secret" \
  'grep -qx "ALERT_WEBHOOK_URL=https://hooks.example.test/w" "$W/etc/kestrel/watch.env" && ! grep -qE "s3cr3t|dbpw|DATABASE_URL|SESSION_SECRET|$(cat "$W/etc/kestrel/redis.pass")" "$W/etc/kestrel/watch.env"'
check "watch-redis.pass is a 0600 copy of redis.pass named by REDIS_PASS_FILE" \
  '[[ "$(mode "$W/etc/kestrel/watch-redis.pass")" == 0o600 ]] && cmp -s "$W/etc/kestrel/redis.pass" "$W/etc/kestrel/watch-redis.pass" && grep -qx "REDIS_PASS_FILE=$W/etc/kestrel/watch-redis.pass" "$W/etc/kestrel/watch.env"'
check "provision.sh --watch-env never prints the password or the webhook" \
  '! grep -qF "$(cat "$W/etc/kestrel/redis.pass")" <<<"$OUT" && ! grep -qF "hooks.example.test/w" <<<"$OUT"'
check "deploy.sh wrote watch.env into its root for the release" \
  '[[ -f "$ROOT/etc/kestrel/watch.env" ]] && grep -qx "ALERT_WEBHOOK_URL=https://hooks.example.test/x" "$ROOT/etc/kestrel/watch.env"'
check "provision.sh never passes the Redis password on a grep or sed command line" \
  '! grep -nE "(grep|sed)[^|<]*\\\$rpw" "$HERE/provision.sh"'
set +e; OUT="$(bash "$HERE/provision.sh" --domain 'https://x.example' 2>&1)"; RC=$?; set -e
: "$RC" # read inside the check string below
check "provision.sh refuses a malformed domain or a non-root run" '[[ $RC != 0 && -n "$OUT" ]]'

# ---------------------------------------------------------------- units
check "api and worker units set ROLE and run as their own users" \
  'grep -q "^Environment=ROLE=api " "$HERE/systemd/kestrel-api.service" && grep -q "^User=kestrel-api$" "$HERE/systemd/kestrel-api.service" && grep -q "^Environment=ROLE=worker " "$HERE/systemd/kestrel-worker.service" && grep -q "^User=kestrel-worker$" "$HERE/systemd/kestrel-worker.service"'
check "the migrate unit reads db.env only (no secrets)" \
  '! grep -q "api.env" "$HERE/systemd/kestrel-migrate.service" && grep -q "^EnvironmentFile=/etc/kestrel/db.env$" "$HERE/systemd/kestrel-migrate.service"'
check "the Caddy site proxies to 127.0.0.1:8080 for the __API_HOST__ placeholder" \
  'grep -q "^__API_HOST__ {" "$HERE/Caddyfile" && grep -q "reverse_proxy 127.0.0.1:8080" "$HERE/Caddyfile"'

check "the Caddy wind-down switch closes every order-creating route (r1b-ops-03) and leaves settlement open" \
  'grep -q "path /v1/checkout/quote /v1/topup/quote /v1/orgs/\*/checkout/quote /v1/orgs/\*/approvals /v1/orgs/\*/batches /v1/orgs/\*/batches/\*/approval /v1/orgs/\*/batches/\*/pay$" "$HERE/Caddyfile" && grep -q "try_files /ORDERS_CLOSED" "$HERE/Caddyfile" && ! grep -q "submitted" <(grep -A3 "@orders_closed {" "$HERE/Caddyfile")'
check "the app reads the same flag file as Caddy" \
  'grep -q "^ORDERS_CLOSED_FILE=/etc/kestrel/ORDERS_CLOSED$" "$HERE/env.example" && grep -q "/etc/kestrel/ORDERS_CLOSED" "$HERE/Caddyfile"'

# ---------------------------------------------------------------- liveness alerts (r1b-ops-07)
# shellcheck disable=SC2034  # drc is read by check (eval)
if bash "$HERE/fault-drill.test.sh" >"$T/drill.out" 2>&1; then drc=0; else drc=1; fi
sed 's/^/  drill: /' "$T/drill.out"
check "fault drill: each fault gives exactly one message, one reminder an hour, one all-clear" '[[ $drc == 0 ]]'
# shellcheck disable=SC2034  # wrc is read by check (eval)
if bash "$HERE/watch-secrets.test.sh" >"$T/wsec.out" 2>&1; then wrc=0; else wrc=1; fi
sed 's/^/  watch-secrets: /' "$T/wsec.out"
check "kestrel-watch puts no secret on a command line and its units load only watch.env (r2-ops-02)" '[[ $wrc == 0 ]]'
# shellcheck disable=SC2034  # src is read by check (eval)
if bash "$HERE/watch-env-sync.test.sh" "$HERE" >"$T/wsync.out" 2>&1; then src=0; else src=1; fi
sed 's/^/  watch-env-sync: /' "$T/wsync.out"
check "kestrel-watch and kestrel-alert@ take ALERT_WEBHOOK_URL from api.env at each run, no deploy (r3-auth-02)" '[[ $src == 0 ]]'

# ---------------------------------------------------------------- developer sandbox (sandbox/sandbox.sh)
OUT="$(find "$ROOT" "$T/units" -path '*sandbox*' | grep -v '/releases/' | head -5; grep -n 'sandbox' "$T/calls" || true)"
check "the live deploys and provision runs above left no trace of the sandbox" '[[ -z "$OUT" ]]'
OUT="$(grep -niE 'sandbox' "$HERE/provision.sh" "$HERE/deploy.sh" "$HERE/Caddyfile" "$HERE"/systemd/* || true)"
check "the live scripts, units and Caddy site never mention the sandbox" '[[ -z "$OUT" ]]'

S="$T/sbroot"; SB="$T/sbbin"; SCALLS="$T/sbcalls"
SHA1="$(printf 'a%.0s' {1..40})"; SHA2="$(printf 'b%.0s' {1..40})"; SHA3="$(printf 'c%.0s' {1..40})"
mkdir -p "$S/opt/kestrel/bin" "$S/etc/kestrel" "$S/etc/caddy" "$SB"; : >"$SCALLS"
printf '#!/bin/bash\n' >"$S/opt/kestrel/bin/bun"; chmod +x "$S/opt/kestrel/bin/bun"
printf 'redispw-%s\n' "$RANDOM$RANDOM" >"$S/etc/kestrel/redis.pass"; echo example.test >"$S/etc/kestrel/domain"
printf 'DATABASE_URL=live\n' >"$S/etc/kestrel/db.env"; printf 'KESTREL_ENV=live\n' >"$S/etc/kestrel/api.env"
printf 'import /etc/caddy/kestrel-api.caddy\n' >"$S/etc/caddy/Caddyfile"; echo live >"$S/etc/caddy/kestrel-api.caddy"
for h in "$SHA1" "$SHA2" "$SHA3"; do
  d="$S/opt/kestrel/releases/r-${h:0:4}"; mkdir -p "$d/app/src/modules/sandbox"
  echo "$h" >"$d/REVISION"; echo "APP_VERSION=$h" >"$d/release.env"; touch "$d/.healthy" "$d/app/src/modules/sandbox/routes.ts"
done
rm "$S/opt/kestrel/releases/r-cccc/.healthy"
cat >"$SB/systemctl" <<EOF
#!/bin/bash
echo "systemctl \$*" >>"$SCALLS"
case "\$1" in
  start) [[ -e "$T/sb-migrate-fail" ]] && exit 1 ;;
  show) echo 123 ;;
esac
exit 0
EOF
cat >"$SB/curl" <<EOF
#!/bin/bash
[[ "\$*" == *127.0.0.1:8081/health* ]] || exit 7
rev="\$(cat "$S/opt/kestrel-sandbox/current/REVISION" 2>/dev/null)"
printf '{"ok":true,"chainId":46630,"environment":"%s","version":"%s"}' "\$(cat "$T/sb-env-\$rev" 2>/dev/null || echo sandbox)" "\$rev"
EOF
cat >"$SB/runuser" <<EOF
#!/bin/bash
echo "runuser \$*" >>"$SCALLS"
[[ "\$*" == *psql* ]] && cat >>"$T/sbsql"
exit 0
EOF
printf '#!/bin/bash\n[[ "$1" == passwd ]] && exit 2\nexit 0\n' >"$SB/getent"
printf '#!/bin/bash\necho "useradd $*" >>"%s"\n' "$SCALLS" >"$SB/useradd"
chmod +x "$SB"/*
sbx() { # runs sandbox.sh against the fake root; sets RC and OUT
  set +e
  OUT="$(env PATH="$SB:$PATH" KESTREL_TEST_ROOT="$S" KESTREL_SETTLE=0 KESTREL_HEALTH_TIMEOUT=0 KESTREL_HEALTH_POLL=0 "$@" 2>&1)"
  RC=$?
  set -e
}
SBSH="$HERE/sandbox/sandbox.sh"; SE="$S/etc/kestrel-sandbox"
livesum() { (cd "$S" && find opt/kestrel etc/kestrel etc/caddy/kestrel-api.caddy -type f | LC_ALL=C sort | tr '\n' '\0' | xargs -0 cksum); }
# shellcheck disable=SC2034  # before is read by check (eval)
before="$(livesum)"
sbcur() { cat "$S/opt/kestrel-sandbox/current/REVISION" 2>/dev/null || echo none; }

sbx bash "$SBSH" --preflight
check "sandbox --preflight changes nothing" '[[ $RC == 0 && ! -e "$SE" && ! -e "$S/opt/kestrel-sandbox" && ! -s "$SCALLS" ]]'
sbx env KESTREL_ALLOW_SANDBOX_DEPLOY=1 bash "$SBSH" --deploy --sha "$SHA1"
check "sandbox --deploy before --provision is refused" '[[ $RC == 1 && "$OUT" == *"not provisioned"* ]]'
sbx bash "$SBSH" --provision
check "sandbox --provision installs its own units and env files (0600) and starts or enables nothing" \
  '[[ $RC == 0 && "$(mode "$SE/db.env")" == 0o600 && "$(mode "$SE/sandbox.env")" == 0o600 && -f "$S/etc/systemd/system/kestrel-sandbox-api.service" && "$(grep "^systemctl" "$SCALLS")" == "systemctl daemon-reload" ]]'
check "sandbox db.env names its own database, role and Redis db 1" \
  'grep -qE "^DATABASE_URL=postgres://kestrel_sandbox:[0-9a-f]{48}@127.0.0.1:5432/kestrel_sandbox$" "$SE/db.env" && grep -qE "^REDIS_URL=redis://:redispw-[0-9]+@127.0.0.1:6379/1$" "$SE/db.env" && grep -qE "^WEBHOOK_SECRET_KEY=[0-9a-f]{64}$" "$SE/db.env"'
check "sandbox --provision prints no secret and puts none on a command line" \
  'sec="$(sed -n "s/.*kestrel_sandbox:\([0-9a-f]*\)@.*/\1/p" "$SE/db.env")"; [[ -n "$sec" ]] && ! grep -qF -e "$sec" -e "$(cat "$S/etc/kestrel/redis.pass")" <<<"$OUT$(cat "$SCALLS")"'
check "the sandbox Caddy site is staged for sandbox-api.<domain> on port 8081, not imported" \
  'grep -q "^sandbox-api.example.test {" "$S/etc/caddy/kestrel-sandbox.caddy" && grep -q "reverse_proxy 127.0.0.1:8081" "$S/etc/caddy/kestrel-sandbox.caddy" && ! grep -q sandbox "$S/etc/caddy/Caddyfile"'
cp "$SE/db.env" "$T/sbdb"; sbx bash "$SBSH" --provision
check "a second sandbox --provision keeps the env files" '[[ $RC == 0 ]] && cmp -s "$T/sbdb" "$SE/db.env"'
if command -v bun >/dev/null 2>&1 && [[ -d "$APP/node_modules/zod" ]]; then
  loads() { # loads <extra KEY=VALUE>...: the provisioned files through the real src/config.ts
    local line vars=()
    while IFS= read -r line; do vars+=("$line"); done < <(grep -hE '^[A-Z]' "$SE/db.env" "$SE/sandbox.env")
    set +e
    OUT="$(cd "$APP" && env -i PATH="$PATH" HOME="$T" "${vars[@]}" "$@" \
      bun -e 'const { config } = await import("./src/config.ts"); console.log(config.KESTREL_ENV, config.CHAIN_ID)' 2>&1)"
    RC=$?
    set -e
  }
  loads ROLE=api
  check "the provisioned sandbox settings load through src/config.ts" '[[ $RC == 0 && "$OUT" == "sandbox 46630" ]]'
  loads CHAIN_ID=4663
  check "and are refused on chain 4663" '[[ $RC != 0 && "$OUT" == *CHAIN_ID* ]]'
else
  echo "skip  sandbox settings through src/config.ts (no bun or no node_modules)"
fi

sbx bash "$SBSH" --deploy --sha "$SHA1"
check "sandbox --deploy is refused without KESTREL_ALLOW_SANDBOX_DEPLOY=1" '[[ $RC == 1 && $(sbcur) == none ]]'
sbdep() { sbx env KESTREL_ALLOW_SANDBOX_DEPLOY=1 bash "$SBSH" --deploy --sha "$1"; }
sbdep "$SHA3"
check "a release that was never healthy live is refused" '[[ $RC == 1 && $(sbcur) == none && "$OUT" == *"no healthy live release"* ]]'
sbdep "$SHA1"
check "sandbox --deploy copies the live release, migrates, then starts and enables its own units" \
  '[[ $RC == 0 && $(sbcur) == "$SHA1" ]] && grep -q "enable --quiet kestrel-sandbox.target" "$SCALLS"'
touch "$T/sb-migrate-fail"; : >"$SCALLS"; sbdep "$SHA2"
check "refused sandbox settings or migrations: back on the previous release, nothing restarted" \
  '[[ $RC == 1 && $(sbcur) == "$SHA1" ]] && ! grep -q " restart " "$SCALLS"'
rm "$T/sb-migrate-fail"
echo live >"$T/sb-env-$SHA2"; sbdep "$SHA2"
check "an instance that answers as live fails the sandbox health check and goes back" \
  '[[ $RC == 1 && $(sbcur) == "$SHA1" && "$OUT" == *"environment is"* ]]'
sbx bash "$SBSH" --enable-caddy
check "sandbox --enable-caddy adds one import and keeps the live one" \
  '[[ $RC == 0 && "$(grep -c "^import" "$S/etc/caddy/Caddyfile")" == 2 ]] && grep -qx "import /etc/caddy/kestrel-api.caddy" "$S/etc/caddy/Caddyfile"'
sbx bash "$SBSH" --off
check "sandbox --off stops its own units" '[[ $RC == 0 ]] && grep -q "disable --now kestrel-sandbox.target" "$SCALLS"'
OUT="$(grep '^systemctl' "$SCALLS" | grep -oE 'kestrel[a-z@.-]*' | grep -v '^kestrel-sandbox' || true)"
check "no sandbox run named a live unit" '[[ -z "$OUT" ]]'
check "no sandbox run changed a live file" '[[ "$(livesum)" == "$before" ]]'
OUT="$(grep -hE '^(User|Group|WorkingDirectory|EnvironmentFile|StateDirectory)=' "$HERE"/sandbox/systemd/* | grep -v 'kestrel-sandbox' || true)"
check "the sandbox units run as their own user from their own files" '[[ -z "$OUT" ]]'

echo
echo "deploy-local.test.sh: $pass passed, $fail failed"
[[ "$fail" == 0 ]]
