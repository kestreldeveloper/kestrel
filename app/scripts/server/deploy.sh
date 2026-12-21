#!/usr/bin/env bash
# Deploys one git commit of Kestrel (API + worker, Bun) ON the server, as root, from the pinned copy that provision.sh
# installed (/usr/local/lib/kestrel/deploy.sh). It only touches /opt/kestrel and the kestrel-* units and reads
# /etc/kestrel; it never restarts Caddy, Postgres or Redis.
#
#   KESTREL_ALLOW_REAL_DEPLOY=1 deploy.sh --sha <40-hex>   deploy that commit (it must be on origin/main)
#   KESTREL_ALLOW_REAL_DEPLOY=1 deploy.sh --rollback       go back to the previous healthy release
#   deploy.sh --check                                      health-check the running release, change nothing
#   --rehearsal (with --sha or --rollback)                 required while /etc/kestrel/rehearsal.env exists on chain 4663
#
# A deploy:
#   1. takes the deploy lock (one deploy at a time on this box);
#   2. checks /etc/kestrel: every "#OWNER" line of the commit's env.example filled, no "#OWNER" line or __DOMAIN__
#      placeholder left (both allowed only while /etc/kestrel/rehearsal.env exists), CHAIN_ID allowed, the RPC
#      answers that chain id;
#   3. fetches the private repo as user kestrel (/opt/kestrel/repo, cloned from /etc/kestrel/repo.url on first use),
#      refuses a commit that is not on origin/main (KESTREL_ALLOW_NOT_MAIN=1 overrides), and checks its signature when
#      /etc/kestrel/allowed_signers exists;
#   4. writes the commit's app/ to /opt/kestrel/releases/<UTC time>-<sha12> with REVISION and release.env
#      (APP_VERSION=<sha>), then as user kestrel inside a memory cap: bun install --frozen-lockfile --production
#      --ignore-scripts; loads each role's environment through src/config.ts as kestrel-api (never root);
#   5. points /opt/kestrel/current at the release and runs kestrel-migrate.service FIRST; on failure the link goes
#      back and nothing is restarted;
#   6. restarts kestrel-api, then kestrel-worker (only when the release has src/bin/worker.ts), checking each before
#      the next: the API by CONTENT (GET /health: HTTP 200, ok=true, version=<sha>, chainId=CHAIN_ID), the worker
#      active without a restart for KESTREL_SETTLE seconds. The first failure points the link back, restarts the
#      previous release and exits 1. Migrations are never reversed (they only add).
# The last 5 healthy releases are kept. A log of every run goes to /var/log/kestrel/deploy.log.
#
# Exit codes: 0 deployed and healthy (or --check healthy); 75 nothing was switched (a failure before the link moved:
# the running release is untouched, safe to try again); 1 a failure after the switch (the link went back), an
# unhealthy --check or a refused command line; 2 usage.
#
# Env (optional): KESTREL_LOCK_WAIT (1800 s), KESTREL_SETTLE (20 s), KESTREL_HEALTH_TIMEOUT (120 s),
# KESTREL_BUILD_MEMORY_MAX (1200M), DEPLOY_RETRY_WAITS ("10 30").
# KESTREL_TEST_ROOT: tests only, refused as root. Every server path moves under that folder; systemctl, curl and bun
# are stubs. Never a real server.
set -euo pipefail
umask 022

EX_NOT_SWITCHED=75
usage() { sed -n '2,39p' "$0" | sed 's/^# \{0,1\}//'; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }
log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

P=""
if [[ -n "${KESTREL_TEST_ROOT:-}" ]]; then
  [[ "$(id -u)" != 0 ]] || die "KESTREL_TEST_ROOT is for tests only and is refused as root"
  P="$KESTREL_TEST_ROOT"
fi
BASE="$P/opt/kestrel"; ETC="$P/etc/kestrel"; BUN="$P/opt/kestrel/bin/bun"; REPO="$P/opt/kestrel/repo"
LOCKDIR="$P/run/lock/kestrel-deploy.lock.d"; LOGFILE="$P/var/log/kestrel/deploy.log"
ALLOWED_CHAINS=" 4663 46630 31337 "
PIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
AS_BUILD=(runuser -u kestrel --)
AS_API=(runuser -u kestrel-api -- env HOME=/tmp BUN_RUNTIME_TRANSPILER_CACHE_PATH=0)
if [[ -n "$P" ]]; then AS_BUILD=(); AS_API=(); fi

retry() { # retry <what> <command...>
  local what="$1" w waits rc=1
  shift
  read -r -a waits <<<"${DEPLOY_RETRY_WAITS:-10 30}"
  for w in ${waits[@]+"${waits[@]}"} last; do
    if "$@"; then return 0; else rc=$?; fi
    [[ "$w" == last ]] && break
    log "$what failed (exit $rc); trying again in ${w}s" >&2
    sleep "$w"
  done
  return "$rc"
}
lock_acquire() { # portable (tests run on a Mac): a dead holder's lock is taken over
  local t=0 holder
  mkdir -p "$(dirname "$LOCKDIR")"
  while ! mkdir "$LOCKDIR" 2>/dev/null; do
    holder="$(cat "$LOCKDIR/pid" 2>/dev/null || true)"
    if [[ -n "$holder" ]] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LOCKDIR"; continue; fi
    [[ "$t" -lt "${KESTREL_LOCK_WAIT:-1800}" ]] || return 1
    sleep 1; t=$((t + 1))
  done
  printf '%s\n' "$$" >"$LOCKDIR/pid"
}
capped() { # builds: niced and, on a real server, inside a memory-capped scope
  if [[ -z "$P" ]]; then systemd-run --scope --quiet -p "MemoryMax=${KESTREL_BUILD_MEMORY_MAX:-1200M}" -p MemorySwapMax=0 nice -n 15 "$@"
  else nice -n 15 "$@"; fi
}
envval() { # envval <NAME>: the last NAME= line of the shared env files in the units' order (empty when absent)
  local f v=""
  for f in "$ETC/db.env" "$ETC/api.env" "$ETC/rehearsal.env"; do
    if [[ -f "$f" ]] && grep -q "^$1=" "$f"; then v="$(sed -n "s/^$1=//p" "$f" | tail -1)"; fi
  done
  v="${v%\"}"; v="${v#\"}"; printf '%s' "$v"
}
gitb() { ${AS_BUILD[@]+"${AS_BUILD[@]}"} git -c safe.directory='*' -C "$REPO" "$@"; }
current_release() { local l; l="$(readlink "$BASE/current" 2>/dev/null)" || return 0; basename "$l"; }
abandon_release() { # a staged release that never went live is removed (never the current one)
  local rel="$1"
  [[ -n "$rel" && -d "$BASE/releases/$rel" && "$rel" != "$(current_release)" ]] || return 0
  rm -rf "${BASE:?}/releases/$rel"
}
prune_releases() { # keep <keep> healthy releases in all (current and previous included); drop every unhealthy one
  local keep="$1" prev="${2:-}" cur r healthy=() i n
  cur="$(current_release)"
  while IFS= read -r r; do
    [[ -n "$r" && "$r" != "$cur" && "$r" != "$prev" ]] || continue
    if [[ -e "$BASE/releases/$r/.healthy" ]]; then healthy+=("$r"); else rm -rf "${BASE:?}/releases/$r"; fi
  done < <(ls -1 "$BASE/releases" 2>/dev/null | LC_ALL=C sort)
  n="${#healthy[@]}"
  for ((i = 0; i < n - (keep - 2); i++)); do rm -rf "${BASE:?}/releases/${healthy[$i]}"; done
  return 0
}
point() { # atomic on Linux (rename over the link)
  if [[ "$(uname)" == Linux ]]; then ln -sfn "$1" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
  else ln -sfn "$1" "$BASE/current"; fi
}
has_worker() { [[ -f "$BASE/current/app/src/bin/worker.ts" ]]; }

# ---- health
health_api() { # health_api <want sha>: HTTP 200 and the body proves this release answers on the right chain
  local want="$1" port deadline body code chain why
  port="$(envval PORT)"; port="${port:-8080}"; chain="$(envval CHAIN_ID)"; chain="${chain:-4663}"
  deadline=$((SECONDS + ${KESTREL_HEALTH_TIMEOUT:-120}))
  while :; do
    body="$(curl -sS -m 15 -w '\n%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null)" || body=$'\n000'
    code="${body##*$'\n'}"; body="${body%$'\n'*}"
    why="$(python3 -c '
import json, sys
want, chain, code = sys.argv[1], int(sys.argv[2]), sys.argv[3]
try:
    h = json.loads(sys.stdin.read())
except Exception:
    h = None
if code != "200":
    print(f"HTTP {code}"); sys.exit()
if not isinstance(h, dict):
    print("not JSON"); sys.exit()
ver, cid = h.get("version"), h.get("chainId")
if ver != want: print(f"version {ver!r} is not {want[:12]}")
elif cid != chain: print(f"chainId {cid} is not {chain}")
elif h.get("ok") is not True: print("ok is not true")
' "$want" "$chain" "$code" <<<"$body")"
    if [[ -z "$why" ]]; then printf '  ok    %-8s /health: ok, version %s, chain %s\n' api "${want:0:12}" "$chain"; return 0; fi
    if ((SECONDS >= deadline)); then
      printf '  FAIL  %-8s /health: %s (unit %s)\n' api "$why" "$(systemctl is-active kestrel-api.service 2>/dev/null || true)"
      journalctl -u kestrel-api.service -n 15 --no-pager -o cat 2>/dev/null | sed 's/^/        | /' || true
      return 1
    fi
    sleep "${KESTREL_HEALTH_POLL:-3}"
  done
}
health_worker() { # active and the same process for a settle window (a crash loop moves ActiveEnterTimestampMonotonic)
  local unit=kestrel-worker.service t0 t1 settle="${KESTREL_SETTLE:-20}"
  if ! has_worker; then printf '  skip  %-8s this release has no src/bin/worker.ts\n' worker; return 0; fi
  sleep "${KESTREL_PRE_SLEEP:-3}"
  t0="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$unit")"
  sleep "$settle"
  t1="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$unit")"
  if systemctl is-active --quiet "$unit" && [[ -n "$t0" && "$t0" != 0 && "$t0" == "$t1" ]]; then
    printf '  ok    %-8s running (%ss without a restart)\n' worker "$settle"; return 0
  fi
  printf '  FAIL  %-8s %s (restarted or stopped during the first %ss)\n' worker "$(systemctl is-active "$unit" 2>/dev/null || true)" "$settle"
  journalctl -u "$unit" -n 15 --no-pager -o cat 2>/dev/null | sed 's/^/        | /' || true
  return 1
}
restart_and_check() { # restart_and_check <sha>: api then worker, each checked before the next; prints the failed one
  local sha="$1"
  systemctl enable --quiet kestrel.target kestrel-api.service >&2
  systemctl restart kestrel-api.service >&2 || true
  health_api "$sha" >&2 || { echo api; return 1; }
  if has_worker; then
    systemctl enable --quiet kestrel-worker.service >&2
    systemctl restart kestrel-worker.service >&2 || true
    health_worker >&2 || { echo worker; return 1; }
  else
    systemctl disable --now --quiet kestrel-worker.service >&2 2>/dev/null || true
    log "WARNING: this release has no src/bin/worker.ts: the worker stays off and paid orders do not advance" >&2
  fi
  return 0
}

# ---- arguments
MODE=""; SHA_IN=""; REHEARSAL_OK=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE=check; shift ;;
    --rehearsal) REHEARSAL_OK=1; shift ;;
    --rollback) MODE=rollback; shift ;;
    --sha) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; MODE=deploy; SHA_IN="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ -n "$MODE" ]] || { usage >&2; exit 2; }
if [[ -z "$P" ]]; then [[ "$(id -u)" == 0 ]] || die "run as root"; fi

if [[ "$MODE" == check ]]; then
  rev="$(cat "$BASE/current/REVISION" 2>/dev/null || true)"
  [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || die "nothing deployed: $BASE/current/REVISION is missing"
  failed=0
  health_api "$rev" || failed=1
  health_worker || failed=1
  [[ "$failed" == 0 ]] || die "unhealthy services above"
  log "all healthy (${rev:0:12}, $(current_release))"
  exit 0
fi

# Real-deploy guard: first, before any other check, so a refused run touches nothing.
[[ "${KESTREL_ALLOW_REAL_DEPLOY:-}" == 1 ]] || die "refused: KESTREL_ALLOW_REAL_DEPLOY=1 is not set (the real-deploy guard)"
[[ "$MODE" != deploy || "$SHA_IN" =~ ^[0-9a-f]{40}$ ]] || die "--sha needs a full 40-hex commit id, got '$SHA_IN'"
[[ -x "$BUN" && -d "$BASE/releases" && -f "$ETC/db.env" && -f "$ETC/api.env" && -f "$ETC/worker.env" ]] \
  || die "server not provisioned: run provision.sh as root first"
[[ -f "$PIN/provision.sh" && -f "$PIN/systemd/kestrel-api.service" ]] \
  || die "no provision.sh and systemd/ next to deploy.sh ($PIN): run deploy.sh from the pinned copy (/usr/local/lib/kestrel)"
mkdir -p "$(dirname "$LOGFILE")"
exec > >(tee -a "$LOGFILE") 2>&1
log "deploy.sh $MODE ${SHA_IN:0:12} by $(id -un) (sudo user ${SUDO_USER:-none})"
HAVE_LOCK=0; REL=""; SWITCHED=0
trap 'rc=$?; [[ "$HAVE_LOCK" == 1 ]] && rm -rf "$LOCKDIR"; if [[ "$rc" != 0 && "$SWITCHED" == 0 ]]; then abandon_release "$REL"; printf "deploy: stopped before the switch (exit %s): nothing switched, current is unchanged\n" "$rc" >&2; exit "$EX_NOT_SWITCHED"; fi' EXIT
lock_acquire || die "another deploy holds the lock"
HAVE_LOCK=1

if [[ "$MODE" == rollback ]]; then
  cur="$(current_release)"
  [[ -n "$cur" ]] || die "nothing deployed: no current release"
  prev=""
  for r in "$BASE"/releases/*; do # glob order is sorted: the last healthy one before the end wins
    r="$(basename "$r")"
    if [[ "$r" != "$cur" && -e "$BASE/releases/$r/.healthy" ]]; then prev="$r"; fi
  done
  [[ -n "$prev" ]] || die "no earlier healthy release to go back to"
  prevsha="$(cat "$BASE/releases/$prev/REVISION")"
  SWITCHED=1
  point "releases/$prev"
  log "current -> releases/$prev (rollback from $cur)"
  if bad="$(restart_and_check "$prevsha")"; then log "rolled back to $prev (${prevsha:0:12}), healthy"; exit 0; fi
  point "releases/$cur"
  for s in api worker; do systemctl restart "kestrel-$s.service" || true; done
  die "rollback target $prev is unhealthy at $bad: current is back on $cur. Logs: journalctl -u kestrel-$bad -n 100"
fi

# ---- preflight: /etc/kestrel
REHEARSAL=0; [[ -f "$ETC/rehearsal.env" ]] && REHEARSAL=1
CHAIN="$(envval CHAIN_ID)"; CHAIN="${CHAIN:-4663}"
[[ "$ALLOWED_CHAINS" == *" $CHAIN "* ]] || die "CHAIN_ID $CHAIN is not one of$ALLOWED_CHAINS"
# r1b-ops-08: rehearsal.env (NODE_ENV=development: mock Provider allowed, country gate open) left on a mainnet box
# would take real money for mock cards. On chain 4663 it is refused unless the operator says --rehearsal.
if [[ "$REHEARSAL" == 1 && "$CHAIN" == 4663 && "$REHEARSAL_OK" != 1 ]]; then
  die "$ETC/rehearsal.env exists on a mainnet (4663) box: remove it before the launch deploy, or pass --rehearsal for a rehearsal run"
fi
left="$(grep -hoE '^#OWNER [A-Z0-9_]+=' "$ETC/api.env" "$ETC/worker.env" | sed 's/^#OWNER //; s/=$//' | tr '\n' ' ' || true)"
ph="$(grep -l '__DOMAIN__' "$ETC/api.env" "$ETC/worker.env" 2>/dev/null | tr '\n' ' ' || true)"
if [[ -n "$left" || -n "$ph" ]]; then
  [[ "$REHEARSAL" == 1 ]] || die "fill these first (as root, in /etc/kestrel): owner lines: ${left:-none}; __DOMAIN__ in: ${ph:-none} (provision.sh --set-domain <domain>)"
  log "REHEARSAL: owner lines still to fill: ${left:-none}; __DOMAIN__ in: ${ph:-none}"
fi
rpc="$(envval RPC_URLS)"; rpc="${rpc%%,*}"; [[ -n "$rpc" ]] || rpc="$(envval PUBLIC_RPC_URL)"; rpc="${rpc:-https://rpc.mainnet.chain.robinhood.com}"
chain_id() { curl -fsS -m 20 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$rpc" \
  | python3 -c 'import json, sys; print(int(json.load(sys.stdin)["result"], 16))'; }
got="$(retry eth_chainId chain_id)" || die "the RPC did not answer eth_chainId (tried 3 times)"
[[ "$got" == "$CHAIN" ]] || die "the RPC answered chain id $got, not CHAIN_ID $CHAIN: refusing"
node_env="$(envval NODE_ENV)"; pmode="$(envval PROVIDER_MODE)"; pwrites="$(envval PROVIDER_LIVE_WRITES)"
if [[ "${node_env:-development}" == production && "${pmode:-mock}" == mock ]]; then
  log "NOTE: PROVIDER_MODE=mock in production: the API is up but every order is refused (the state before the owner's go)"
fi
[[ "$pwrites" != true || "$pmode" == live ]] || log "WARNING: PROVIDER_LIVE_WRITES=true has no effect while PROVIDER_MODE is not live"
geo="$(envval GEOIP_DB_PATH)"; geo="$P${geo:-/var/lib/kestrel-geoip/dbip-country-lite.mmdb}"
if [[ ! -f "$geo" ]]; then
  log "WARNING: no country database at $geo: in production every card order is refused (unknown country). Install it: bash /usr/local/lib/kestrel/provision.sh --geoip"
elif [[ -f "$geo.built" ]]; then
  geoleft="$(python3 -c 'import datetime as d, sys
b = d.datetime.strptime(sys.argv[1].strip()[:7] + "-01", "%Y-%m-%d")
print((b + d.timedelta(days=int(sys.argv[2])) - d.datetime.now(d.timezone.utc).replace(tzinfo=None)).days)' "$(head -c 7 "$geo.built")" "$(envval GEOIP_MAX_AGE_DAYS | grep -E '^[0-9]+$' || echo 75)" 2>/dev/null)" || geoleft=""
  if [[ "$geoleft" =~ ^-?[0-9]+$ ]] && (( geoleft <= 7 )); then
    log "WARNING: the country database at $geo goes stale in $geoleft days (then every card order is refused in production): bump GEOIP_URL/GEOIP_SHA256 in provision.sh, then provision.sh --geoip"
  fi
fi
log "preflight ok: chain $CHAIN$([[ "$REHEARSAL" == 1 ]] && echo ' (REHEARSAL)')"

# ---- fetch the commit (as the build user)
if [[ ! -d "$REPO/.git" ]]; then
  url="$(cat "$ETC/repo.url" 2>/dev/null || true)"
  [[ -n "$url" ]] || die "no repo at $REPO and no $ETC/repo.url (provision.sh --repo-url <git url>)"
  install -d -m 0755 "$(dirname "$REPO")"
  [[ -n "$P" ]] || install -d -m 0755 -o kestrel -g kestrel "$REPO"
  ${AS_BUILD[@]+"${AS_BUILD[@]}"} git clone -q "$url" "$REPO" || die "git clone failed (is the deploy key added on GitHub? provision.sh --deploy-key)"
fi
retry "git fetch" gitb fetch -q origin || die "git fetch failed (tried 3 times)"
gitb cat-file -e "$SHA_IN^{commit}" 2>/dev/null || die "no commit $SHA_IN in origin (push it first)"
if [[ "${KESTREL_ALLOW_NOT_MAIN:-}" != 1 ]]; then
  gitb merge-base --is-ancestor "$SHA_IN" origin/main || die "$SHA_IN is not on origin/main (KESTREL_ALLOW_NOT_MAIN=1 to deploy it anyway)"
fi
if [[ -f "$ETC/allowed_signers" ]]; then
  gitb -c gpg.ssh.allowedSignersFile="$ETC/allowed_signers" verify-commit "$SHA_IN" >/dev/null 2>&1 \
    || die "$SHA_IN has no good signature from a key in $ETC/allowed_signers"
fi
# owner lines the commit's env.example adds that this box lacks
tmpl="$(gitb show "$SHA_IN:app/scripts/server/env.example" 2>/dev/null || true)"
if [[ -n "$tmpl" ]]; then
  absent=""
  for n in $(sed -n 's/^#OWNER \([A-Z][A-Z0-9_]*\)=.*/\1/p' <<<"$tmpl"); do
    grep -qE "^(#OWNER )?$n=" "$ETC/api.env" "$ETC/worker.env" || absent+="$n "
  done
  if [[ -n "$absent" ]]; then
    [[ "$REHEARSAL" == 1 ]] || die "this commit needs owner lines the box lacks (add NAME=<value> to /etc/kestrel/api.env): $absent"
    log "REHEARSAL: owner lines this commit adds, missing on the box: $absent"
  fi
fi

# ---- stage
SHA="$SHA_IN"
REL="$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}-$$"
R="$BASE/releases/$REL"
log "staging ${SHA:0:12} as release $REL"
mkdir -m 0755 "$R"
gitb archive --format=tar "$SHA" app | tar -xf - -C "$R" --no-same-owner
printf '%s\n' "$SHA" >"$R/REVISION"
printf 'APP_VERSION=%s\n' "$SHA" >"$R/release.env"
[[ -f "$R/app/src/bin/server.ts" && -f "$R/app/bun.lock" ]] || die "the commit has no app/src/bin/server.ts or app/bun.lock"
[[ -f "$R/app/src/bin/migrate.ts" ]] || die "the commit has no app/src/bin/migrate.ts (the migration entry point)"

# ---- build (memory-capped), config check, permissions
live="$(cd "$BASE/current" 2>/dev/null && pwd -P || true)"
if [[ -n "$live" && -d "$live/app/node_modules" ]] && cmp -s "$live/app/bun.lock" "$R/app/bun.lock" && cmp -s "$live/app/package.json" "$R/app/package.json"; then
  cp -a "$live/app/node_modules" "$R/app/node_modules" && log "reused node_modules of the running release (bun.lock unchanged)"
fi
[[ -n "$P" ]] || chown -R kestrel:kestrel "$R"
chmod -R go-w,a+rX "$R"
bun_install() { (cd "$R/app" && capped ${AS_BUILD[@]+"${AS_BUILD[@]}"} env HOME="$BASE/home" PATH="$(dirname "$BUN"):/usr/bin:/bin" "$BUN" install --frozen-lockfile --production --ignore-scripts); }
log "bun install --frozen-lockfile --production (MemoryMax ${KESTREL_BUILD_MEMORY_MAX:-1200M})"
retry "bun install" bun_install || die "bun install failed (tried 3 times)"
# env_exec <sha> <role> <file>... -- <command...>: runs the command with only PATH, HOME, the files' KEY=VALUE lines
# (parsed as systemd's EnvironmentFile= reads them: nothing expanded or executed, a later file wins), APP_VERSION, ROLE.
ENV_EXEC='
import os, re, sys
a = sys.argv[1:]
sep = a.index("--")
sha, role, files, cmd = a[0], a[1], a[2:sep], a[sep + 1:]
env = {"PATH": os.environ["PATH"], "HOME": "/tmp"}
for f in files:
    with open(f, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line[0] in "#;" or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k):
                continue
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"\x27":
                v = v[1:-1]
            env[k] = v
env["APP_VERSION"], env["ROLE"] = sha, role
os.execvpe(cmd[0], cmd, env)
'
for role in api worker migrate; do
  files=("$ETC/db.env"); [[ "$role" == migrate ]] || files+=("$ETC/api.env"); [[ "$role" != worker ]] || files+=("$ETC/worker.env")
  [[ "$role" == migrate || ! -f "$ETC/rehearsal.env" ]] || files+=("$ETC/rehearsal.env")
  (cd "$R/app" && env -i PATH="$(dirname "$BUN"):/usr/sbin:/usr/bin:/sbin:/bin" HOME=/tmp python3 -I -c "$ENV_EXEC" \
    "$SHA" "$role" "${files[@]}" -- ${AS_API[@]+"${AS_API[@]}"} "$BUN" -e 'const { loadConfig } = await import("./src/config.ts"); loadConfig(process.env);') >/dev/null \
    || die "the $role environment does not load through src/config.ts (the variable names are above)"
done
log "config ok for api, worker and migrate"
chmod -R go-w,a+rX "$R"; chmod 0755 "$R"
if [[ -z "$P" ]]; then
  for u in kestrel-api kestrel-worker kestrel; do
    for f in "$R/REVISION" "$R/release.env" "$R/app/src/bin/server.ts" "$R/app/src/bin/migrate.ts" "$R/app/node_modules/hono/package.json"; do
      runuser -u "$u" -- test -r "$f" || die "$f is not readable by $u"
    done
  done
fi
KESTREL_TEST_ROOT="$P" bash "$PIN/provision.sh" --units-only
# kestrel-watch's own env (r2-ops-02): only its keys, the webhook from api.env as it is now
KESTREL_TEST_ROOT="$P" bash "$PIN/provision.sh" --watch-env

# ---- switch, migrate (the link goes back on failure)
prev="$(readlink "$BASE/current" 2>/dev/null || true)"
SWITCHED=1
point "releases/$REL"
log "current -> releases/$REL; migrating"
if ! systemctl start kestrel-migrate.service; then
  journalctl -u kestrel-migrate.service -n 30 --no-pager -o cat 2>/dev/null | sed 's/^/  | /' || true
  if [[ -n "$prev" ]]; then point "$prev"; else rm -f "$BASE/current"; fi
  abandon_release "$REL"
  die "migrations failed: current is back on ${prev:-nothing}; services were not restarted"
fi

# ---- restart one by one, check each; go back on the first failure
log "restarting api$([[ -f "$R/app/src/bin/worker.ts" ]] && echo ' then worker')"
if bad="$(restart_and_check "$SHA")"; then
  touch "$R/.healthy"
  prune_releases 5 "$(basename "${prev:-none}")"
  log "release $REL (${SHA:0:12}) live and healthy$([[ "$REHEARSAL" == 1 ]] && echo ' (REHEARSAL state)')"
  exit 0
fi
if [[ -z "$prev" ]]; then
  printf '\n%s failed on the first release (nothing to go back to). Logs: journalctl -u kestrel-%s -n 100\n' "$bad" "$bad" >&2
  exit 1
fi
log "$bad is unhealthy: going back to $prev"
point "$prev"
prevsha="$(cat "$BASE/$prev/REVISION" 2>/dev/null || true)"
back=0
restart_and_check "$prevsha" >/dev/null || back=1
printf '\nRelease %s FAILED at %s and went back to %s%s. Migrations were not reversed. Logs: journalctl -u kestrel-%s -n 100\n' \
  "$REL" "$bad" "$prev" "$([[ "$back" == 0 ]] && echo " (healthy)" || echo " (STILL UNHEALTHY: look now)")" "$bad" >&2
exit 1
