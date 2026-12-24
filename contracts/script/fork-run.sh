#!/usr/bin/env bash
# Fork run: every transaction Kestrel sends or asks a user to sign, run against a LOCAL copy of Robinhood Chain mainnet
# (anvil --fork-url at the latest block, chain id 4663 kept so USDG's permit domain and Deploy.s.sol's mainnet pins
# apply) and, for the top-up source, a local copy of Arbitrum. Nothing is sent to a real chain: the runner sends only
# to http://127.0.0.1 and checks the node is anvil first. Keys are derived from anvil's public test mnemonic.
#
#   bash contracts/script/fork-run.sh            # from the backend root
#
# Env (optional): ROBINHOOD_RPC_URL (read-only fork source, default the public RPC), ARBITRUM_RPC_URL (default the
# public RPC; set FORK_RUN_NO_ARBITRUM=1 to skip the top-up leg), FORK_RUN_PORT (18700), FORK_RUN_ARB_PORT (18701),
# FORK_RUN_PG_PORT (5483), FORK_RUN_REDIS_PORT (6433), FORK_RUN_DB (kestrel_fork), FORK_RUN_KEEP=1 to leave the scratch
# directory. FORK_RUN_BULK=1 also runs a bulk order end to end (app/scripts/fork-run/bulk.ts): it sets the two-step
# Provider (FORK_RUN_PROVIDER=live, still answered by the mock) and the prague hardfork its batching wallet needs.
# Starts its own anvil, Postgres and Redis on those ports and stops each by its pid on exit. Results:
# contracts/cache/fork-run/result.json and tables.md (gitignored).
#
# web/checks/fork-site.sh reuses this script for its chain, Postgres and Redis: FORK_RUN_ENTRY=<bash script> runs that
# script instead of the transaction run (same environment), FORK_RUN_NAME names its scratch directory under .fork/, and
# FORK_RUN_HARDFORK sets anvil's hardfork (default cancun).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$root"
export PATH="$HOME/.foundry/bin:$HOME/.bun/bin:$PATH"

RH_RPC="${ROBINHOOD_RPC_URL:-https://rpc.mainnet.chain.robinhood.com}"
ARB_RPC="${ARBITRUM_RPC_URL:-https://arb1.arbitrum.io/rpc}"
PORT="${FORK_RUN_PORT:-18700}"
ARB_PORT="${FORK_RUN_ARB_PORT:-18701}"
PG_PORT="${FORK_RUN_PG_PORT:-5483}"
REDIS_PORT="${FORK_RUN_REDIS_PORT:-6433}"
NAME="${FORK_RUN_NAME:-run}"
DB="${FORK_RUN_DB:-kestrel_fork}"
if [ "${FORK_RUN_BULK:-0}" = "1" ]; then export FORK_RUN_PROVIDER=live FORK_RUN_HARDFORK=prague; fi
out="$root/contracts/cache/fork-run"
work="$root/.fork/$NAME"

die() { echo "fork-run: $*" >&2; exit 1; }
[[ "$NAME" =~ ^[a-z][a-z-]*$ ]] || die "FORK_RUN_NAME: lower-case letters and dashes only"
for t in anvil forge cast bun initdb pg_ctl redis-server redis-cli curl; do
  command -v "$t" >/dev/null 2>&1 || die "$t not found"
done
for p in "$PORT" "$ARB_PORT" "$PG_PORT" "$REDIS_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then die "port $p is in use: set the FORK_RUN_*PORT variables"; fi
done

rpc_chain_id() {
  curl -s --max-time 20 -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$1" | sed -n 's/.*"result":"\(0x[0-9a-fA-F]*\)".*/\1/p'
}
# the fork sources are read only; check each is the chain it claims before forking it
[ "$(rpc_chain_id "$RH_RPC")" = "0x1237" ] || die "$RH_RPC is not Robinhood Chain mainnet (4663)"

pids=()
pg_started=0
cleanup() {
  local code=$?
  if [ "$pg_started" -eq 1 ]; then pg_ctl -D "$work/pg" -m fast stop >/dev/null 2>&1 || true; fi
  for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  for p in "${pids[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
  if [ "${FORK_RUN_KEEP:-0}" != "1" ]; then rm -rf "$work"; fi
  exit "$code"
}
trap cleanup EXIT INT TERM

rm -rf "$work" && mkdir -p "$work" "$out"

wait_rpc() { # url expected-chain-id-hex
  for _ in $(seq 1 120); do
    [ "$(rpc_chain_id "$1")" = "$2" ] && return 0
    sleep 0.5
  done
  die "$1 did not come up"
}

echo "fork-run: forge build"
(cd contracts && forge build >"$work/build.log" 2>&1) || { tail -20 "$work/build.log"; die "forge build failed"; }

block="$(cast block-number --rpc-url "$RH_RPC")"
echo "fork-run: anvil fork of 4663 at block $block on 127.0.0.1:$PORT"
anvil --host 127.0.0.1 --port "$PORT" --fork-url "$RH_RPC" --fork-block-number "$block" --chain-id 4663 \
  --hardfork "${FORK_RUN_HARDFORK:-cancun}" --silent >"$work/anvil.log" 2>&1 &
pids+=($!)
wait_rpc "http://127.0.0.1:$PORT" "0x1237"

arb_url=""
if [ "${FORK_RUN_NO_ARBITRUM:-0}" != "1" ]; then
  [ "$(rpc_chain_id "$ARB_RPC")" = "0xa4b1" ] || die "$ARB_RPC is not Arbitrum One (42161)"
  echo "fork-run: anvil fork of Arbitrum One on 127.0.0.1:$ARB_PORT"
  anvil --host 127.0.0.1 --port "$ARB_PORT" --fork-url "$ARB_RPC" --chain-id 42161 --silent >"$work/anvil-arb.log" 2>&1 &
  pids+=($!)
  wait_rpc "http://127.0.0.1:$ARB_PORT" "0xa4b1"
  arb_url="http://127.0.0.1:$ARB_PORT"
fi

echo "fork-run: Postgres on 127.0.0.1:$PG_PORT, Redis on 127.0.0.1:$REDIS_PORT"
LC_ALL=C LANG=C initdb -D "$work/pg" -U kestrel --auth=trust --locale=C -E UTF8 >"$work/initdb.log" 2>&1
LC_ALL=C LANG=C pg_ctl -D "$work/pg" -o "-p $PG_PORT -k $work -c listen_addresses=127.0.0.1" -l "$work/pg.log" -w start >/dev/null
pg_started=1
createdb -h 127.0.0.1 -p "$PG_PORT" -U kestrel "$DB"
redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --save '' --appendonly no --dir "$work" >"$work/redis.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 40); do redis-cli -p "$REDIS_PORT" ping >/dev/null 2>&1 && break; sleep 0.25; done

status=0
if [ -n "${FORK_RUN_ENTRY:-}" ]; then
  # in the background, so a signal reaches the cleanup above at once
  FORK_URL="http://127.0.0.1:$PORT" FORK_WORK="$work" FORK_BLOCK="$block" \
    DATABASE_URL="postgres://kestrel@127.0.0.1:$PG_PORT/$DB" REDIS_URL="redis://127.0.0.1:$REDIS_PORT" \
    bash "$FORK_RUN_ENTRY" &
  entry=$!
  pids+=("$entry")
  wait "$entry" || status=$?
  exit "$status"
fi
echo "fork-run: running every transaction"
(cd app && FORK_URL="http://127.0.0.1:$PORT" ARB_FORK_URL="$arb_url" FORK_RUN_OUT="$out" \
  DATABASE_URL="postgres://kestrel@127.0.0.1:$PG_PORT/$DB" REDIS_URL="redis://127.0.0.1:$REDIS_PORT" \
  bun scripts/fork-run/run.ts) || status=$?
echo "fork-run: anvil fork block $block; results in $out"
exit "$status"
