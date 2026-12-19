#!/usr/bin/env bash
# The owner's one step for the team bot: run as root ON the server. Asks for the bot token (hidden, not echoed) and the
# team group's chat id, and writes them to /etc/kestrel/telegram.env (root 0600). Nothing is printed back; never paste
# the token into a chat. Then: bash install.sh (it makes the listener's two-line copy from this file).
#   bash app/scripts/token-ca/set-telegram.sh
# TL_ROOT=<dir> writes into a test tree, and TG_TOKEN / TG_CHAT replace the prompts there only.
set -euo pipefail
ROOT="${TL_ROOT:-}"
OUT="$ROOT/etc/kestrel/telegram.env"
die() { echo "set-telegram: $*" >&2; exit 1; }
[[ -n "$ROOT" || "$(id -u)" == 0 ]] || die "run as root"
if [[ -n "$ROOT" ]]; then
  tok="${TG_TOKEN:-}"; chat="${TG_CHAT:-}"
else
  read -r -s -p "Bot token from BotFather (hidden): " tok; echo
  read -r -p "Team group chat id (a negative number, e.g. -100...): " chat
fi
[[ "$tok" =~ ^[0-9]{3,}:[A-Za-z0-9_-]{20,}$ ]] || die "that does not look like a bot token (digits:letters); nothing was written"
[[ "$chat" =~ ^-[0-9]{5,}$ ]] || die "the chat id of a group is a negative number; nothing was written"
install -d -m 0755 "$(dirname "$OUT")"
( umask 077; printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=%s\n' "$tok" "$chat" >"$OUT.tmp" )
unset tok
chmod 0600 "$OUT.tmp"; mv -f "$OUT.tmp" "$OUT"
echo "set-telegram: saved to $OUT (root only). Next: bash $(dirname "$0")/install.sh"
