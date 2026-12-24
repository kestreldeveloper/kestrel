#!/usr/bin/env bash
# The whole product on this machine, on a copy of Robinhood Chain mainnet: buy a card through the real site with test
# money. Nothing here can reach a real chain, the real card Provider, Relay or a mailbox.
#
#   bash web/checks/fork-site.sh           # start everything and leave it running until Ctrl-C
#   bash web/checks/fork-site.sh --test    # start everything, run web/checks/purchase.cjs, stop
#   bash web/checks/fork-site.sh --bulk    # start everything, run web/checks/bulk.cjs, stop
#
# What runs: anvil on a copy of chain 4663 at the latest block (the real USDG, Relay depository, Safe and price feed),
# the contracts deployed by Deploy.s.sol, Postgres, Redis, the real API and worker processes (app/src/bin), and the
# production build of the site. Stood in for: Relay's API and solver, the card Provider and the mail service
# (app/scripts/fork-run/site-standins.ts). The chain, Postgres and Redis come from contracts/script/fork-run.sh.
#
# Env (optional): ROBINHOOD_RPC_URL (read only, the source of the copy; default the public RPC), FORK_SITE_PORT (first
# of three ports: chain, API, stand-ins; 18710), FORK_SITE_WEB_PORT (5196), FORK_SITE_PG_PORT (5486),
# FORK_SITE_REDIS_PORT (6436). Any other arguments after --test go to purchase.cjs.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd "$here/../.." && pwd -P)"
die() { echo "fork-site: $*" >&2; exit 1; }

if [ -z "${FORK_WORK:-}" ]; then
  # first pass: hand over to fork-run.sh, which starts the chain, Postgres and Redis and calls this script again
  base="${FORK_SITE_PORT:-18710}"
  export FORK_SITE_API_PORT=$((base + 1)) FORK_SITE_STANDIN_PORT=$((base + 2))
  export FORK_SITE_WEB_PORT="${FORK_SITE_WEB_PORT:-5196}"
  for p in "$FORK_SITE_API_PORT" "$FORK_SITE_STANDIN_PORT" "$FORK_SITE_WEB_PORT"; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then die "port $p is in use"; fi
  done
  [ -d "$root/app/node_modules" ] && [ -d "$root/web/node_modules" ] || die "run bun install in app/ and web/ first"
  export FORK_SITE_ARGS="$*"
  # prague: the test wallet batches calls the way browser wallets do, through an EIP-7702 delegation
  exec env FORK_RUN_ENTRY="$here/fork-site.sh" FORK_RUN_NAME=site FORK_RUN_HARDFORK=prague FORK_RUN_NO_ARBITRUM=1 \
    FORK_RUN_PORT="$base" FORK_RUN_ARB_PORT=$((base + 3)) FORK_RUN_PG_PORT="${FORK_SITE_PG_PORT:-5486}" \
    FORK_RUN_REDIS_PORT="${FORK_SITE_REDIS_PORT:-6436}" bash "$root/contracts/script/fork-run.sh"
fi

[[ "$FORK_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || die "the chain must be a local anvil, not $FORK_URL"
client="$(curl -s --max-time 10 -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"web3_clientVersion","params":[]}' "$FORK_URL")"
[[ "$client" == *anvil* ]] || die "$FORK_URL is not anvil"

logs="$FORK_WORK/logs"
mkdir -p "$logs"
pids=()
cleanup() {
  local code=$?
  trap - EXIT INT TERM
  for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  for p in "${pids[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
  exit "$code"
}
trap cleanup EXIT INT TERM

site="http://localhost:$FORK_SITE_WEB_PORT"
api="http://127.0.0.1:$FORK_SITE_API_PORT"
standins="http://127.0.0.1:$FORK_SITE_STANDIN_PORT"
stack="$FORK_WORK/stack.json"

echo "fork-site: deploying the contracts and funding fresh test wallets"
(cd "$root/app" && SITE_STACK_FILE="$stack" bun scripts/fork-run/site-setup.ts) >"$logs/setup.log" 2>&1 ||
  { tail -30 "$logs/setup.log"; die "setup failed"; }
tail -1 "$logs/setup.log"
field() { bun -e 'console.log(JSON.parse(await Bun.file(process.argv[1]).text())[process.argv[2]])' "$stack" "$1"; }
checkout="$(field checkout)"
fee_safe="$(field feeSafe)"

# Throwaway secrets for this run only: the stand-ins check them.
secret() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
email_key="$(secret)" hook="$(secret)" key="izpk_test_$(secret | cut -c1-24)" sec="izps_$(secret)"
export NODE_ENV=development LOG_LEVEL=warn CHAIN_ID=4663 RPC_URLS="$FORK_URL" PUBLIC_RPC_URL="$FORK_URL" \
  CHECKOUT_ADDRESS="$checkout" FEE_SAFE_ADDRESS="$fee_safe" \
  PROVIDER_MODE=live PROVIDER_LIVE_WRITES=true PROVIDER_BASE_URL='' PROVIDER_API_KEY="$key" PROVIDER_API_SECRET="$sec" \
  PROVIDER_WEBHOOK_SECRET="$hook" MAIL_API_KEY="local-only" MAIL_FROM="Kestrel <cards@kestrel.test>" \
  BATCH_EMAIL_KEY="$email_key" CARD_LINK_ORIGIN="$site" WEB_ORIGINS="$site" \
  AUTH_ORIGINS="$site" WEBAUTHN_RP_ID=localhost \
  SPONSOR_ENABLED=false ALERT_WEBHOOK_URL='' TELEGRAM_BOT_TOKEN='' BUNDLER_URL='' RECEIPT_ANCHOR_ADDRESS='' \
  ETH_PRICE_MAX_AGE_SEC=86400 PROVIDER_RATE_PER_MIN=240 IZIPAY_DAILY_SHARE_NET_PCT=100 IZIPAY_DAILY_SHARE_NET48_PCT=100 \
  STANDIN_URL="$standins" STANDIN_PORT="$FORK_SITE_STANDIN_PORT" PROVIDER_API_KEY_COPY="$key" \
  PROVIDER_API_SECRET_COPY="$sec" PROVIDER_WEBHOOK_SECRET_COPY="$hook" PROVIDER_WEBHOOK_URL="$api/v1/webhooks/provider"
# ETH_PRICE_MAX_AGE_SEC: the copy's price feed stops at the forked block, so a stack left running keeps its last price.
# PROVIDER_RATE_PER_MIN: every purchase comes from this one machine, and one client gets a quarter of the public budget
# (at the default 24 a minute the third purchase in a minute is refused). fork-run/run.ts raises it for the same reason.
# IZIPAY_DAILY_SHARE_*: likewise, one network may take only 5 of the Provider's 50 cards a day.

up() { # name url
  for _ in $(seq 1 120); do
    curl -s -o /dev/null --max-time 3 "$2" && return 0
    sleep 0.5
  done
  tail -30 "$logs/$1.log"
  die "$1 did not start"
}

echo "fork-site: starting the stand-ins, the API and the worker"
cd "$root/app"
bun src/bin/migrate.ts >"$logs/migrate.log" 2>&1 || { tail -30 "$logs/migrate.log"; die "migrations failed"; }
bun scripts/fork-run/site-standins.ts >"$logs/standins.log" 2>&1 &
pids+=($!)
up standins "$standins/state"
PORT="$FORK_SITE_API_PORT" bun --preload ./scripts/fork-run/site-preload.ts src/bin/server.ts >"$logs/api.log" 2>&1 &
pids+=($!)
up api "$api/v1/catalog"
ROLE=worker bun --preload ./scripts/fork-run/site-preload.ts src/bin/worker.ts >"$logs/worker.log" 2>&1 &
worker=$!
pids+=("$worker")

echo "fork-site: building the site (production build)"
cd "$root/web"
VITE_API_URL="$api" VITE_FEE_SAFE="$fee_safe" FORK_SITE_RPC="$FORK_URL" FORK_SITE_CHECKOUT="$checkout" NODE_ENV=production \
  node node_modules/vite/bin/vite.js build --config checks/fork-site.vite.ts >"$logs/build.log" 2>&1 ||
  { tail -30 "$logs/build.log"; die "the site build failed"; }
HOST=localhost PORT="$FORK_SITE_WEB_PORT" NODE_ENV=production node .output/server/index.mjs >"$logs/web.log" 2>&1 &
pids+=($!)
up web "$site/"
kill -0 "$worker" 2>/dev/null || { tail -30 "$logs/worker.log"; die "the worker stopped"; }

export SITE_URL="$site" API_URL="$api" STANDIN_URL="$standins" FORK_URL SITE_STACK_FILE="$stack"
read -r -a args <<<"${FORK_SITE_ARGS:-}"
if [ "${args[0]:-}" = "--test" ] || [ "${args[0]:-}" = "--bulk" ]; then
  check=purchase; [ "${args[0]}" = "--bulk" ] && check=bulk
  # not exec: the exit code must pass through the cleanup
  node "checks/$check.cjs" "${args[@]:1}" &
  test_pid=$!
  pids+=("$test_pid")
  code=0
  wait "$test_pid" || code=$?
  if [ "$code" -ne 0 ]; then
    mkdir -p checks/results/fork-site && cp "$logs"/*.log checks/results/fork-site/
    echo "fork-site: the logs of every process are in web/checks/results/fork-site"
  fi
  exit "$code"
fi

keyfile="$FORK_WORK/test-wallet.txt"
(umask 077 && bun -e 'const s = JSON.parse(await Bun.file(process.argv[1]).text()); console.log(s.wallets.hand.key)' "$stack" >"$keyfile")
cat <<TEXT

Everything is running, on a private copy of Robinhood Chain (block $FORK_BLOCK). No real money can move.

  The site:       $site/checkout
  Its mailbox:    $standins/inbox   (the card link and the code arrive here, not in a real mailbox)

To buy a card in your own browser wallet:
  1. Use a separate browser profile, with a wallet that has never held real money.
  2. In the wallet, add a network by hand:
       Name: Kestrel local copy    RPC URL: $FORK_URL
       Chain ID: 4663              Currency symbol: ETH
     If the wallet already knows Robinhood Chain (4663), change that network's RPC URL to the one above instead.
  3. Import the test wallet: choose "import account" and paste the key saved in this file:
       $keyfile
     It holds 500 USDG and 1 ETH on this copy only. To see the USDG, import the token $(field usdg).
  4. Open the site, choose a card, use any email address, and pay. Both payments confirm in seconds.
  5. Open the mailbox above, follow the card link and type the code from the second mail.
  6. When finished, remove the test wallet and the network from the browser wallet. The copy has the same chain ID as
     the real network, so never use this wallet, or that RPC URL, for real money.

Logs: $logs
Press Ctrl-C to stop and delete everything.
TEXT
while kill -0 "${pids[0]}" 2>/dev/null; do sleep 5 & wait $!; done
