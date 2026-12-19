#!/usr/bin/env bash
# Launch-day token bot: install on the server, as root, from the server's checkout (or the pinned kit).
#   bash app/scripts/token-ca/install.sh [--settings FILE]   install (nothing started); FILE becomes /etc/kestrel/token-ca.json
#   bash app/scripts/token-ca/install.sh --enable            start the listener and the path unit (refused while the
#                                                            settings are incomplete: symbol must be set)
#   bash app/scripts/token-ca/install.sh --disable           stop both (state and spool stay)
#   bash app/scripts/token-ca/install.sh --verify            what is installed and running
# The bot token and the team chat live in /etc/kestrel/telegram.env (written by the owner with set-telegram.sh). The
# install writes a root-only two-line copy, /etc/kestrel/token-listen.env, the only secrets file the listener (systemd
# LoadCredential) and the launch pipeline read. No value is ever printed. TL_ROOT=<dir> installs into a test tree
# (no users, no systemd).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${TL_ROOT:-}"
LIBD="$ROOT/usr/local/lib/kestrel"; SBIN="$ROOT/usr/local/sbin"; UNITS="$ROOT/etc/systemd/system"
SECRETS="$ROOT/etc/kestrel/telegram.env"; CRED="$ROOT/etc/kestrel/token-listen.env"; SETTINGS="$ROOT/etc/kestrel/token-ca.json"
BOTU=kestrel-tokenbot  # the listener's system user
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
die() { echo "install-token-ca: $*" >&2; exit 1; }
say() { echo "install-token-ca: $*"; }
[[ -n "$ROOT" || "$(id -u)" == 0 ]] || die "run as root"
# one getUpdates consumer per bot token (a second one makes Telegram answer 409 and both miss messages): refused when
# any other unit names the bot token file or the listener's copy
single_consumer() {
  local f n
  for f in "$UNITS"/*.service "$UNITS"/*.timer; do
    [[ -e "$f" ]] || continue
    n="$(basename "$f")"
    case "$n" in kestrel-token-listen.service|kestrel-token-ca.service) continue ;; esac
    if grep -qF -e "${SECRETS#"$ROOT"}" -e "${CRED#"$ROOT"}" "$f"; then
      die "$n also uses the bot token file: one getUpdates consumer per token. Stop it or give it its own bot, then install again"
    fi
  done
}
SRC_SETTINGS=""
case "${1:-}" in
  --enable)
    [[ -r "$CRED" && -r "$LIBD/token_ca.py" ]] || die "not installed: run without arguments first"
    single_consumer
    TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || die "settings incomplete: fill $SETTINGS first"
    "$SYSTEMCTL" enable --now kestrel-token-ca.path kestrel-token-listen.service
    say "enabled: the listener polls the team group; the path unit starts the launch steps"; exit 0 ;;
  --disable)
    "$SYSTEMCTL" disable --now kestrel-token-listen.service kestrel-token-ca.path || true
    say "disabled"; exit 0 ;;
  --verify)
    for f in "$LIBD/token_ca.py" "$SBIN/kestrel-token-ca" "$UNITS/kestrel-token-listen.service" \
             "$UNITS/kestrel-token-ca.path" "$UNITS/kestrel-token-ca.service" "$CRED" "$SETTINGS"; do
      if [[ -e "$f" ]]; then echo "OK      $f"; else echo "MISSING $f"; fi
    done
    TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || true
    echo "listener: $("$SYSTEMCTL" is-active kestrel-token-listen.service 2>/dev/null || true); path unit: $("$SYSTEMCTL" is-active kestrel-token-ca.path 2>/dev/null || true)"
    "$SBIN/kestrel-token-ca" status || true
    exit 0 ;;
  --settings) SRC_SETTINGS="${2:?--settings needs a file}" ;;
  "") ;;
  *) die "usage: install.sh [--settings FILE | --enable | --disable | --verify]" ;;
esac
[[ -r "$SECRETS" ]] || die "no ${SECRETS#"$ROOT"}: the owner runs set-telegram.sh first"
single_consumer
# the last non-empty value of a key, quotes, spaces and CR dropped; never printed
envval() { sed -n "s/^$1=//p" "$SECRETS" | tr -d '"'"'"' \r' | sed '/^$/d' | tail -n 1; }
tg_token="$(envval TELEGRAM_BOT_TOKEN)"; tg_chat="$(envval TELEGRAM_CHAT_ID)"
[[ -n "$tg_token" && -n "$tg_chat" ]] || die "${SECRETS#"$ROOT"} lacks TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID"
if [[ -z "$ROOT" ]] && ! id -u "$BOTU" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$BOTU"
fi
OWN=(-o root -g root); BOWN=(-o "$BOTU" -g "$BOTU")
if [[ -n "$ROOT" ]]; then OWN=(); BOWN=(); fi
install -d ${OWN[@]+"${OWN[@]}"} -m 0755 "$LIBD" "$SBIN" "$UNITS" "$ROOT/etc/kestrel" "$ROOT/var/lib/kestrel-token-ca" "$ROOT/var/lib/kestrel"
install -d ${BOWN[@]+"${BOWN[@]}"} -m 0755 "$ROOT/var/lib/kestrel/token-listen" "$ROOT/var/lib/kestrel/token-listen/spool"
install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/token_ca.py" "$LIBD/token_ca.py"
install ${OWN[@]+"${OWN[@]}"} -m 0755 "$HERE/sbin/kestrel-token-ca" "$SBIN/kestrel-token-ca"
for u in kestrel-token-listen.service kestrel-token-ca.path kestrel-token-ca.service; do
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/systemd/$u" "$UNITS/$u"
done
if [[ -n "$SRC_SETTINGS" ]]; then
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$SRC_SETTINGS" "$SETTINGS"
elif [[ ! -e "$SETTINGS" ]]; then
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/settings.example.json" "$SETTINGS"
fi
( umask 077; printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=%s\n' "$tg_token" "$tg_chat" >"$CRED.tmp" )
unset tg_token tg_chat
chmod 0600 "$CRED.tmp"; mv -f "$CRED.tmp" "$CRED"
if [[ -z "$ROOT" ]]; then "$SYSTEMCTL" daemon-reload; fi
TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || say "settings incomplete: fill $SETTINGS before --enable"
say "installed (nothing started). Next: bash $HERE/install.sh --verify, then --enable"
