#!/usr/bin/env bash
# Prepares a fresh Ubuntu or Debian server for Kestrel (API + worker on Bun, Postgres, Redis, Caddy). Run as root ON
# the server from a copy of app/scripts/server. Idempotent: a second run changes nothing that is already right and
# never overwrites /etc/kestrel/*.env. Never prints a secret.
#
#   provision.sh [--domain <domain>] [--repo-url <git url>] [--ops-user <name>]
#                                  everything below; nothing of the app is started (deploy.sh does that)
#   provision.sh --preflight       print what it would do, change nothing
#   provision.sh --units-only      (re)install the units and kestrel-backup, daemon-reload (deploy.sh calls the pinned
#                                  copy, /usr/local/lib/kestrel/provision.sh, for each release)
#   provision.sh --watch-env       (re)write /etc/kestrel/watch.env (root:kestrel-watch 0640) and watch-redis.pass
#                                  (kestrel-watch 0600) for kestrel-watch; deploy.sh calls it for each release
#   provision.sh --watch-env-sync  the same, silent when nothing changed: kestrel-watch and kestrel-alert@ run it as
#                                  root before each check (ExecStartPre=-+), so api.env stays the one place to edit
#   provision.sh --set-domain <domain>   fill the __DOMAIN__ placeholders of api.env and stage the Caddy site
#   provision.sh --enable-caddy    after DNS: import the staged site, validate, reload Caddy
#   provision.sh --geoip           (re)install the pinned country database only (the card country check)
#   provision.sh --deploy-key      print the PUBLIC half of the server's read-only GitHub deploy key
#   provision.sh --rehearsal-on    write /etc/kestrel/rehearsal.env (NODE_ENV=development: owner lines may stay empty,
#                                  the mock Provider answers orders); --rehearsal-off removes it before the real deploy
#
# The full run:
#   packages   postgresql, redis-server, caddy, ufw, unattended-upgrades, git, curl, python3, logrotate, cron, acl
#   security   ufw (deny incoming except SSH, 80, 443), unattended security upgrades, a non-root sudo user
#              (--ops-user, default kestrel-ops) with root's SSH keys, SSH password login off (only when root has keys)
#   services   Redis bound to 127.0.0.1 with protected mode and a password (/etc/kestrel/redis.pass, in REDIS_URL);
#              Postgres listening on localhost only (checked); kestrel-watch.timer (liveness alerts every minute)
#   app        users kestrel (builds, migrations), kestrel-api, kestrel-worker (nologin); /opt/kestrel; Bun (pinned,
#              sha256 checked); database and role "kestrel" (password made here, written only to /etc/kestrel/db.env);
#              /etc/kestrel/{api,worker}.env from env.example; the country database (DB-IP Lite, pinned, sha256
#              checked); units installed, NOT enabled
#   logs       journald capped at 500M / 30 days; logrotate for /var/log/kestrel/*.log; Caddy rolls its own log
#   backups    /usr/local/sbin/kestrel-backup, hourly from /etc/cron.d/kestrel-backup (72 dumps kept)
#   pinned     this kit copied to /usr/local/lib/kestrel (root-owned): deploy.sh runs from there, never from a release
#   deploy key /home of user kestrel gets an ed25519 key for a read-only GitHub deploy key (public half printed)
set -euo pipefail
umask 022
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
BUN_VERSION=1.4.5 # app/package.json packageManager and the CI pin
DB_NAME=kestrel; DB_USER=kestrel
BASE=/opt/kestrel; ETC=/etc/kestrel; UNITS=/etc/systemd/system; BACKUP_BIN=/usr/local/sbin/kestrel-backup
PIN=/usr/local/lib/kestrel; LOGDIR=/var/log/kestrel; CADDY_ETC=/etc/caddy; OWN=(-o root -g root)
# DB-IP IP to Country Lite (free, CC BY 4.0, https://db-ip.com), read by the card country check (GEOIP_DB_PATH).
# Pinned: a new month is a new URL and a new sha256 of the .gz (shasum -a 256). In production an unknown country
# refuses a card, so a missing or stale database (older than GEOIP_MAX_AGE_DAYS, 75) refuses every card order.
GEOIP_URL=https://download.db-ip.com/free/dbip-country-lite-2026-12.mmdb.gz
GEOIP_SHA256=377db6bea7629904eace4bfc84291d1bf9008bc05c71a1b24af2ffa37b10c521
GEOIP_DIR=/var/lib/kestrel-geoip; GEOIP_FILE=dbip-country-lite.mmdb
GEOIP_MONTH="${GEOIP_URL##*dbip-country-lite-}"; GEOIP_MONTH="${GEOIP_MONTH%.mmdb.gz}"
MODE=full; DOMAIN=""; REPO_URL=""; OPS_USER=kestrel-ops; SYNC=0
usage() { sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --preflight) MODE=preflight; shift ;;
    --units-only) MODE=units; shift ;;
    --watch-env) MODE=watchenv; shift ;;
    --watch-env-sync) MODE=watchenv; SYNC=1; shift ;;
    --enable-caddy) MODE=caddy; shift ;;
    --deploy-key) MODE=deploykey; shift ;;
    --geoip) MODE=geoip; shift ;;
    --rehearsal-on) MODE=reh_on; shift ;;
    --rehearsal-off) MODE=reh_off; shift ;;
    --set-domain) [[ $# -ge 2 ]] || { echo "provision: --set-domain needs a domain" >&2; exit 2; }; MODE=domain; DOMAIN="$2"; shift 2 ;;
    --domain) [[ $# -ge 2 ]] || { echo "provision: --domain needs a value" >&2; exit 2; }; DOMAIN="$2"; shift 2 ;;
    --repo-url) [[ $# -ge 2 ]] || { echo "provision: --repo-url needs a value" >&2; exit 2; }; REPO_URL="$2"; shift 2 ;;
    --ops-user) [[ $# -ge 2 ]] || { echo "provision: --ops-user needs a value" >&2; exit 2; }; OPS_USER="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "provision: unknown argument $1" >&2; usage >&2; exit 2 ;;
  esac
done
# KESTREL_TEST_ROOT (tests only, --units-only and --watch-env only, refused as root): every path goes under that folder
if [[ -n "${KESTREL_TEST_ROOT:-}" ]]; then
  [[ "$(id -u)" != 0 && ( "$MODE" == units || "$MODE" == watchenv ) ]] \
    || { echo "provision: KESTREL_TEST_ROOT is for --units-only and --watch-env tests, never as root" >&2; exit 1; }
  UNITS="$KESTREL_TEST_ROOT/etc/systemd/system"; BACKUP_BIN="$KESTREL_TEST_ROOT/usr/local/sbin/kestrel-backup"; OWN=()
  ETC="$KESTREL_TEST_ROOT/etc/kestrel"
  mkdir -p "$UNITS" "$(dirname "$BACKUP_BIN")"
else
  [[ "$(id -u)" == 0 ]] || { echo "provision: run as root" >&2; exit 1; }
fi
say() { printf '[provision] %s\n' "$*"; }
die() { printf 'provision: %s\n' "$*" >&2; exit 1; }
valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
[[ -z "$DOMAIN" ]] || valid_domain "$DOMAIN" || die "'$DOMAIN' is not a lower-case domain name such as example.com (no https://, no api.)"
[[ -z "$OPS_USER" ]] || [[ "$OPS_USER" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || die "--ops-user must be a lower-case user name"

install_units() {
  local u changed=0
  for u in "$HERE"/systemd/*; do
    if ! cmp -s "$u" "$UNITS/$(basename "$u")"; then install -m 0644 ${OWN[@]+"${OWN[@]}"} "$u" "$UNITS/$(basename "$u")"; changed=1; fi
  done
  cmp -s "$HERE/backup.sh" "$BACKUP_BIN" || install -m 0755 ${OWN[@]+"${OWN[@]}"} "$HERE/backup.sh" "$BACKUP_BIN"
  if [[ "$changed" == 1 && -z "${KESTREL_TEST_ROOT:-}" ]]; then systemctl daemon-reload; fi
  say "units installed ($(cd "$HERE/systemd" && ls | tr '\n' ' ')); enabled only by deploy.sh"
}

# kestrel-watch's own environment (r2-ops-02): only the keys it needs, so the watch and alert units never load api.env
# or db.env. The Redis password is a copy of redis.pass the watch user can read (0600), named by path, never a value
# here; the webhook URL comes from api.env (empty: alerts are only logged). Nothing secret is printed.
# r3-auth-02: api.env is the single place to set ALERT_WEBHOOK_URL. kestrel-watch.service and kestrel-alert@.service
# run `provision.sh --watch-env-sync` as root before each run (ExecStartPre=-+), so a changed webhook reaches the watch
# within a minute with no deploy. The file is replaced only when its content changes; --watch-env-sync is then silent.
write_watch_env() {
  local hook t own_w=() own_p=()
  [[ -z "${KESTREL_TEST_ROOT:-}" ]] && { own_w=(-o root -g kestrel-watch); own_p=(-o kestrel-watch -g kestrel-watch); }
  install -d -m 0755 ${OWN[@]+"${OWN[@]}"} "$ETC"
  if [[ -s "$ETC/redis.pass" ]]; then
    if [[ "$SYNC" == 0 ]] || ! cmp -s "$ETC/redis.pass" "$ETC/watch-redis.pass"; then
      install -m 0600 ${own_p[@]+"${own_p[@]}"} "$ETC/redis.pass" "$ETC/watch-redis.pass"
    fi
  else
    say "WARNING: $ETC/redis.pass is missing: the watch pings Redis without a password (and alerts)"
  fi
  hook="$(awk -F= '/^ALERT_WEBHOOK_URL=/{sub(/^ALERT_WEBHOOK_URL=/, ""); v=$0} END{print v}' "$ETC/api.env" 2>/dev/null || true)"
  t="$(mktemp "$ETC/.watch.env.XXXXXX")"
  {
    printf '# made by provision.sh --watch-env for kestrel-watch and kestrel-alert@; root:kestrel-watch 0640\n'
    printf 'KESTREL_HEALTH_URL=http://127.0.0.1:8080/health\n'
    printf 'REDIS_HOST=127.0.0.1\nREDIS_PORT=6379\nREDIS_PASS_FILE=%s\n' "$ETC/watch-redis.pass"
    printf 'ALERT_WEBHOOK_URL=%s\n' "$hook"
  } >"$t"
  unset hook
  if [[ "$SYNC" == 1 ]] && cmp -s "$t" "$ETC/watch.env"; then rm -f "$t"; return 0; fi
  chmod 0640 "$t"
  [[ ${#own_w[@]} == 0 ]] || chown root:kestrel-watch "$t"
  mv -f "$t" "$ETC/watch.env"
  say "watch.env: health URL, Redis host/port/password file, webhook $([[ -n "$(awk -F= '/^ALERT_WEBHOOK_URL=./{print 1}' "$ETC/watch.env")" ]] && echo set || echo 'not set (alerts only logged)') ($ETC/watch.env, 0640)"
}

stage_caddy() { # $1 = domain: render the template for api.<domain>, validate it, install it (not imported)
  local host="api.$1" t
  command -v caddy >/dev/null 2>&1 || die "caddy is not installed: run provision.sh first"
  t="$(mktemp)"
  sed "s/__API_HOST__/$host/g" "$HERE/Caddyfile" >"$t"
  install -d -m 0755 -o caddy -g caddy /var/log/caddy
  install -m 0644 -o root -g root "$t" "$CADDY_ETC/kestrel-api.caddy"
  rm -f "$t"
  runuser -u caddy -- caddy validate --adapter caddyfile --config "$CADDY_ETC/kestrel-api.caddy" >/dev/null 2>&1 \
    || die "the staged $CADDY_ETC/kestrel-api.caddy does not validate"
  [[ ! -e /var/log/caddy/kestrel-api.log ]] || chown caddy:caddy /var/log/caddy/kestrel-api.log
  say "Caddy site for $host staged at $CADDY_ETC/kestrel-api.caddy (validated, not imported: --enable-caddy after DNS)"
}

set_domain() { # $1 = domain: fill __DOMAIN__ in api.env (only that placeholder), remember the domain, stage Caddy
  local d="$1"
  [[ -f "$ETC/api.env" ]] || die "$ETC/api.env is missing: run provision.sh first"
  if grep -q '__DOMAIN__' "$ETC/api.env"; then
    cp -p "$ETC/api.env" "$ETC/api.env.bak-$(date -u +%Y%m%dT%H%M%SZ)"
    sed -i "s/__DOMAIN__/$d/g" "$ETC/api.env"
    chmod 0600 "$ETC/api.env"
  fi
  printf '%s\n' "$d" >"$ETC/domain"
  stage_caddy "$d"
  say "domain $d: CORS_ORIGINS filled in $ETC/api.env; next: A record api.$d -> this server, then --enable-caddy"
}

install_geoip() { # the pinned country database, checksum-verified; skipped when that exact file is installed
  local g
  if [[ -f "$GEOIP_DIR/$GEOIP_FILE" && "$(cat "$GEOIP_DIR/$GEOIP_FILE.source" 2>/dev/null)" == "$GEOIP_SHA256" ]]; then
    printf '%s\n' "$GEOIP_MONTH" >"$GEOIP_DIR/$GEOIP_FILE.built"
    say "country database: $GEOIP_DIR/$GEOIP_FILE is the pinned one ($GEOIP_MONTH)"; return 0
  fi
  install -d -m 0755 -o root -g root "$GEOIP_DIR" || return 1
  g="$(mktemp -d)" || return 1
  if ! curl -fsSL -o "$g/db.mmdb.gz" "$GEOIP_URL" || ! printf '%s  %s\n' "$GEOIP_SHA256" "$g/db.mmdb.gz" | sha256sum -c - >/dev/null \
    || ! gunzip -c "$g/db.mmdb.gz" >"$g/db.mmdb"; then
    rm -rf "$g"
    say "WARNING: country database: download or checksum failed ($GEOIP_URL): in production every card order is refused until it is installed (bump the pinned month, then provision.sh --geoip)"
    return 1
  fi
  install -m 0644 -o root -g root "$g/db.mmdb" "$GEOIP_DIR/.$GEOIP_FILE.new" && mv -f "$GEOIP_DIR/.$GEOIP_FILE.new" "$GEOIP_DIR/$GEOIP_FILE" \
    || { rm -rf "$g"; say "WARNING: country database: could not install $GEOIP_DIR/$GEOIP_FILE"; return 1; }
  printf '%s\n' "$GEOIP_SHA256" >"$GEOIP_DIR/$GEOIP_FILE.source"
  printf '%s\n' "$GEOIP_MONTH" >"$GEOIP_DIR/$GEOIP_FILE.built" # deploy.sh warns before this build ages out
  rm -rf "$g"
  say "country database: $GEOIP_DIR/$GEOIP_FILE installed ($GEOIP_MONTH, sha256 of the download checked)"
}

case "$MODE" in
  units) install_units; exit 0 ;;
  watchenv) write_watch_env; exit 0 ;;
  geoip) install_geoip || exit 1; exit 0 ;;
  domain) set_domain "$DOMAIN"; exit 0 ;;
  deploykey)
    [[ -f /var/lib/kestrel-build/.ssh/id_ed25519.pub ]] || die "no deploy key yet: run provision.sh first"
    cat /var/lib/kestrel-build/.ssh/id_ed25519.pub; exit 0 ;;
  reh_on)
    [[ -d "$ETC" ]] || die "$ETC is missing: run provision.sh first"
    cat >"$ETC/rehearsal.env" <<'EOF'
# REHEARSAL ONLY (provision.sh --rehearsal-on). NODE_ENV=development: deploy.sh accepts "#OWNER" lines and the
# __DOMAIN__ placeholder, and the mock Provider answers orders (it refuses every order in production). Remove it
# before the real deploy: provision.sh --rehearsal-off, then deploy again.
NODE_ENV=development
EOF
    chmod 0600 "$ETC/rehearsal.env"; say "wrote $ETC/rehearsal.env (rehearsal state ON)"; exit 0 ;;
  reh_off)
    rm -f "$ETC/rehearsal.env"
    say "rehearsal state OFF ($ETC/rehearsal.env removed); deploy again so the services start without it"; exit 0 ;;
  caddy)
    site="$CADDY_ETC/kestrel-api.caddy"; main="$CADDY_ETC/Caddyfile"; new="$CADDY_ETC/.Caddyfile.kestrel-new"
    bak="$CADDY_ETC/Caddyfile.before-kestrel"
    [[ -f "$site" && -f "$ETC/domain" ]] || die "the site is not staged: run provision.sh --set-domain <domain> first"
    host="api.$(cat "$ETC/domain")"
    getent ahosts "$host" >/dev/null || die "$host does not resolve yet: add the A record (DNS only, no proxy) first"
    if grep -qx "import $site" "$main"; then
      say "the site is already imported in $main"
    else
      # validate a COPY with the import added; install it only when valid; never rewrite the rest of the file
      cp -p "$main" "$new"; printf '\nimport %s\n' "$site" >>"$new"
      if ! runuser -u caddy -- caddy validate --adapter caddyfile --config "$new" >/dev/null; then
        rm -f "$new"; die "$main plus the import does not validate: $main is unchanged"
      fi
      cp -p "$main" "$bak"; mv -f "$new" "$main"
    fi
    if ! systemctl reload caddy; then
      if [[ -f "$bak" ]]; then mv -f "$bak" "$main"; systemctl reload caddy || true; fi
      die "caddy reload failed: the original $main is back (journalctl -u caddy -n 50)"
    fi
    rm -f "$bak"
    grep -qE ':(443) ' <<<"$(ss -ltn)" || say "WARNING: nothing listens on :443 after the reload (journalctl -u caddy -n 50)"
    say "Caddy serves $host (certificate on the first request): curl -s https://$host/health"; exit 0 ;;
esac

if [[ "$MODE" == preflight ]]; then
  say "would: apt packages postgresql redis-server caddy ufw unattended-upgrades git curl python3 logrotate cron acl"
  say "would: ufw allow OpenSSH, 80/tcp, 443/tcp, deny other incoming (now: $(ufw status 2>/dev/null | head -1 || echo 'ufw absent'))"
  say "would: ops user $OPS_USER (exists: $(id -u "$OPS_USER" >/dev/null 2>&1 && echo yes || echo no)); SSH password login off"
  say "would: users kestrel, kestrel-api, kestrel-worker; $BASE/{releases,bin,home,backups}; Bun $BUN_VERSION (now: $("$BASE/bin/bun" --version 2>/dev/null || echo none))"
  say "would: Postgres role+db $DB_NAME; $ETC/db.env $([[ -f $ETC/db.env ]] && echo kept || echo new), api.env $([[ -f $ETC/api.env ]] && echo kept || echo new), worker.env $([[ -f $ETC/worker.env ]] && echo kept || echo new)"
  say "would: units into $UNITS (not enabled); pinned kit in $PIN; backups hourly; domain ${DOMAIN:-$(cat "$ETC/domain" 2>/dev/null || echo 'not set')}"
  exit 0
fi

# ---- packages
export DEBIAN_FRONTEND=noninteractive
command -v apt-get >/dev/null 2>&1 || die "this script needs an apt-based system (Ubuntu or Debian)"
need=()
for p in postgresql redis-server caddy ufw unattended-upgrades git curl python3 logrotate cron acl unzip openssh-client; do
  grep -q 'install ok installed' <<<"$(dpkg-query -W -f='${Status}' "$p" 2>/dev/null || true)" || need+=("$p")
done
if [[ ${#need[@]} -gt 0 ]]; then
  apt-get update -q >/dev/null
  apt-get install -y -q "${need[@]}" >/dev/null
fi
say "packages present"

# ---- unattended security upgrades
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
say "unattended upgrades on (security updates daily)"

# ---- firewall: SSH first, then enable (an open SSH session survives)
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw --force enable >/dev/null
say "firewall: only SSH, 80 and 443 reach this server"

# ---- non-root ops user and SSH
if [[ -n "$OPS_USER" ]]; then
  id "$OPS_USER" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --groups sudo "$OPS_USER"
  if [[ -s /root/.ssh/authorized_keys ]]; then
    install -d -m 0700 -o "$OPS_USER" -g "$OPS_USER" "/home/$OPS_USER/.ssh"
    install -m 0600 -o "$OPS_USER" -g "$OPS_USER" /root/.ssh/authorized_keys "/home/$OPS_USER/.ssh/authorized_keys"
  fi
  sud="/etc/sudoers.d/kestrel-ops"
  printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$OPS_USER" >"$sud.new"
  chmod 0440 "$sud.new"
  if visudo -cf "$sud.new" >/dev/null; then mv -f "$sud.new" "$sud"; else rm -f "$sud.new"; die "sudoers line for $OPS_USER does not validate"; fi
  say "ops user $OPS_USER: sudo, same SSH keys as root (ssh $OPS_USER@<server>)"
fi
if [[ -s /root/.ssh/authorized_keys ]]; then
  install -d -m 0755 /etc/ssh/sshd_config.d
  cat >/etc/ssh/sshd_config.d/10-kestrel.conf <<'EOF'
# provision.sh: keys only (root keeps key login for the owner's scripts)
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
  if sshd -t; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true; say "SSH: keys only, no password login"
  else rm -f /etc/ssh/sshd_config.d/10-kestrel.conf; say "WARNING: sshd rejected the hardening file; removed, SSH unchanged"; fi
else
  say "WARNING: root has no SSH keys: password login left as it is (copy a key first: ssh-copy-id root@<server>)"
fi

# ---- Redis on localhost only, protected mode, with a password (r1b-ops-09: any local process could otherwise read
# sessions and queue jobs). The password is made here once, kept root 0600 in $ETC/redis.pass, never printed, and goes
# into REDIS_URL in db.env.
rconf=/etc/redis/redis.conf
install -d -m 0755 -o root -g root "$ETC"
[[ -s "$ETC/redis.pass" ]] || ( umask 077; openssl rand -hex 24 >"$ETC/redis.pass" )
chown root:root "$ETC/redis.pass"; chmod 0600 "$ETC/redis.pass"
rpw="$(cat "$ETC/redis.pass")"
if [[ -f "$rconf" ]]; then
  before="$(md5sum "$rconf")"
  sed -i -E 's/^#?[[:space:]]*bind[[:space:]].*/bind 127.0.0.1 -::1/; s/^#?[[:space:]]*protected-mode[[:space:]].*/protected-mode yes/' "$rconf"
  grep -qE '^bind 127\.0\.0\.1' "$rconf" || printf 'bind 127.0.0.1 -::1\n' >>"$rconf"
  grep -qE '^protected-mode yes' "$rconf" || printf 'protected-mode yes\n' >>"$rconf"
  # the password is matched from a pattern file (process substitution), never a grep/sed argument (r2-ops-02)
  if ! grep -qxFf <(printf 'requirepass %s\n' "$rpw") "$rconf"; then
    sed -i -E '/^[[:space:]]*requirepass[[:space:]]/d' "$rconf"
    printf 'requirepass %s\n' "$rpw" >>"$rconf"
  fi
  chown redis:redis "$rconf" 2>/dev/null || true; chmod 0640 "$rconf"
  [[ "$before" == "$(md5sum "$rconf")" ]] || systemctl restart redis-server
fi
systemctl enable --now redis-server >/dev/null 2>&1 || true
[[ "$(REDISCLI_AUTH="$rpw" redis-cli -h 127.0.0.1 ping 2>/dev/null)" == PONG ]] || die "Redis does not answer on 127.0.0.1:6379 with its password"
say "redis: bound to 127.0.0.1, protected mode, password in $ETC/redis.pass (root 0600)"

# ---- Postgres on localhost only
systemctl enable --now postgresql >/dev/null 2>&1 || true
la="$(runuser -u postgres -- psql -Atc 'show listen_addresses')"
[[ "$la" == localhost || "$la" == 127.0.0.1 || "$la" == "127.0.0.1,::1" ]] \
  || die "Postgres listens on '$la': set listen_addresses = 'localhost' in postgresql.conf and restart it, then run again"
say "postgres: listens on $la only"

# ---- users
id kestrel >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/kestrel-build --shell /usr/sbin/nologin kestrel
for u in kestrel-api kestrel-worker kestrel-watch; do
  id "$u" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$u"
done
say "users: kestrel (builds, migrations, git), kestrel-api, kestrel-worker, kestrel-watch (liveness alerts)"

# ---- dirs
install -d -m 0755 -o root -g root "$BASE" "$BASE/releases" "$BASE/bin" "$ETC" "$PIN"
install -d -m 0700 -o kestrel -g kestrel "$BASE/home"
install -d -m 0700 -o root -g root "$BASE/backups"
install -d -m 0750 -o root -g adm "$LOGDIR"

# ---- Bun, pinned and checksum-verified
case "$(uname -m)" in x86_64) BUN_ARCH=x64 ;; aarch64 | arm64) BUN_ARCH=aarch64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
if [[ "$("$BASE/bin/bun" --version 2>/dev/null || true)" != "$BUN_VERSION" ]]; then
  t="$(mktemp -d)"
  ( cd "$t"
    curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-$BUN_ARCH.zip"
    curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/SHASUMS256.txt"
    grep " bun-linux-$BUN_ARCH.zip\$" SHASUMS256.txt | sha256sum -c - >/dev/null
    unzip -q "bun-linux-$BUN_ARCH.zip" )
  install -m 0755 -o root -g root "$t/bun-linux-$BUN_ARCH/bun" "$BASE/bin/bun"
  ln -sfn bun "$BASE/bin/bunx"
  rm -rf "$t"
fi
[[ "$("$BASE/bin/bun" --version)" == "$BUN_VERSION" ]] || die "Bun at $BASE/bin/bun is not $BUN_VERSION"
say "bun $BUN_VERSION at $BASE/bin/bun (sha256 checked against the release's SHASUMS256.txt)"

# ---- database (password made here, never printed)
if [[ ! -f "$ETC/db.env" ]]; then
  pw="$(openssl rand -hex 24)"
  if [[ "$(runuser -u postgres -- psql -Atc "select 1 from pg_roles where rolname='$DB_USER'")" == 1 ]]; then
    printf "ALTER ROLE %s WITH LOGIN PASSWORD '%s';\n" "$DB_USER" "$pw" | runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 >/dev/null
  else
    printf "CREATE ROLE %s WITH LOGIN PASSWORD '%s';\n" "$DB_USER" "$pw" | runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 >/dev/null
  fi
  ( umask 077; printf '# made by provision.sh; root 0600\nDATABASE_URL=postgres://%s:%s@127.0.0.1:5432/%s\nREDIS_URL=redis://:%s@127.0.0.1:6379/0\n' \
      "$DB_USER" "$pw" "$DB_NAME" "$rpw" >"$ETC/db.env" )
  unset pw
fi
# a db.env from before the Redis password: put the password into its REDIS_URL (the line is rewritten, nothing printed)
# (the password reaches grep as a pattern file and awk through its environment, never on a command line: r2-ops-02)
if ! grep -qxFf <(printf 'REDIS_URL=redis://:%s@127.0.0.1:6379/0\n' "$rpw") "$ETC/db.env"; then
  t="$(mktemp "$ETC/.db.env.XXXXXX")"
  RPW="$rpw" awk 'BEGIN{line="REDIS_URL=redis://:" ENVIRON["RPW"] "@127.0.0.1:6379/0"}
    /^REDIS_URL=/{print line; done=1; next} {print} END{if(!done) print line}' "$ETC/db.env" >"$t"
  chmod 0600 "$t"; mv -f "$t" "$ETC/db.env"
  say "db.env: REDIS_URL now carries the Redis password (restart kestrel.target to pick it up)"
fi
unset rpw
if [[ "$(runuser -u postgres -- psql -Atc "select 1 from pg_database where datname='$DB_NAME'")" != 1 ]]; then
  runuser -u postgres -- createdb -O "$DB_USER" "$DB_NAME"
fi
chown root:root "$ETC/db.env"; chmod 0600 "$ETC/db.env"
say "database $DB_NAME owned by $DB_USER; $ETC/db.env (root 0600)"

# ---- app env from env.example (never overwritten)
section() { awk -v want="## file: $1" '/^## file: /{on=($0==want); next} on' "$HERE/env.example"; }
for f in api.env worker.env; do
  if [[ ! -f "$ETC/$f" ]]; then ( umask 077; section "$f" >"$ETC/$f" ); say "wrote $ETC/$f from env.example (owner lines: $(grep -c '^#OWNER ' "$ETC/$f" || true))"; fi
  chown root:root "$ETC/$f"; chmod 0600 "$ETC/$f"
done
[[ -z "$REPO_URL" ]] || { printf '%s\n' "$REPO_URL" >"$ETC/repo.url"; chmod 0644 "$ETC/repo.url"; say "repo url saved to $ETC/repo.url"; }

# ---- the card country check's database; a failed download warns (deploy.sh warns too) but never blocks provisioning
install_geoip || true

# ---- the pinned kit: deploy.sh and --units-only run from here, never from a release tree (the build user owns those)
if [[ "$HERE" != "$PIN" ]]; then
  for f in provision.sh deploy.sh backup.sh kestrel-watch.sh env.example Caddyfile; do install -m 0755 -o root -g root "$HERE/$f" "$PIN/$f"; done
  install -d -m 0755 -o root -g root "$PIN/systemd"
  for u in "$HERE"/systemd/*; do install -m 0644 -o root -g root "$u" "$PIN/systemd/$(basename "$u")"; done
  chmod 0644 "$PIN/env.example" "$PIN/Caddyfile"
fi
say "pinned kit in $PIN (deploy: $PIN/deploy.sh)"

# ---- units (installed, not enabled: deploy.sh enables them after the first good release)
install_units

# ---- liveness alerts (r1b-ops-07): every minute, independent of Redis, Postgres and the app; posts to
# ALERT_WEBHOOK_URL from api.env (copied into watch.env). Safe before the first release: an API that is not there yet
# alerts once.
write_watch_env
systemctl enable --now kestrel-watch.timer >/dev/null 2>&1 || die "could not enable kestrel-watch.timer"
say "watch: kestrel-watch.timer every minute (API, worker heartbeat, Postgres, Redis, sanctions age); OnFailure alerts for api and worker"

# ---- logs
install -d -m 0755 /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/kestrel.conf <<'EOF'
[Journal]
SystemMaxUse=500M
MaxRetentionSec=30day
EOF
systemctl restart systemd-journald
cat >/etc/logrotate.d/kestrel <<'EOF'
/var/log/kestrel/*.log {
	daily
	rotate 14
	compress
	delaycompress
	missingok
	notifempty
	create 0640 root adm
}
EOF
say "logs: journald 500M / 30 days; /var/log/kestrel rotated daily (14 kept)"

# ---- backups, hourly (Kestrel runs about two days: an hour is the most data a restore can lose)
cat >/etc/cron.d/kestrel-backup <<'EOF'
# provision.sh: hourly pg_dump of the kestrel database (/opt/kestrel/backups, 72 kept)
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
17 * * * * root /usr/local/sbin/kestrel-backup >>/var/log/kestrel/backup.log 2>&1
EOF
chmod 0644 /etc/cron.d/kestrel-backup
systemctl enable --now cron >/dev/null 2>&1 || true
say "backups: hourly at :17 to $BASE/backups (restore steps in $BACKUP_BIN)"

# ---- deploy key for the private repo (read-only GitHub deploy key; the private half never leaves this server)
kh=/var/lib/kestrel-build
install -d -m 0700 -o kestrel -g kestrel "$kh/.ssh"
if [[ ! -f "$kh/.ssh/id_ed25519" ]]; then
  runuser -u kestrel -- ssh-keygen -q -t ed25519 -N '' -C "kestrel-deploy@$(hostname)" -f "$kh/.ssh/id_ed25519"
fi
if ! grep -q '^github.com ' "$kh/.ssh/known_hosts" 2>/dev/null; then
  # GitHub's published ed25519 host key (docs.github.com, "GitHub's SSH key fingerprints")
  printf 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n' >>"$kh/.ssh/known_hosts"
  chown kestrel:kestrel "$kh/.ssh/known_hosts"; chmod 0644 "$kh/.ssh/known_hosts"
fi
say "deploy key (PUBLIC half, add it to the repo's Deploy keys, read-only): $(cat "$kh/.ssh/id_ed25519.pub")"

# ---- Caddy: the API site STAGED once the domain is known (not imported until DNS points here)
[[ -n "$DOMAIN" ]] || DOMAIN="$(cat "$ETC/domain" 2>/dev/null || true)"
if [[ -n "$DOMAIN" ]]; then set_domain "$DOMAIN"; else say "domain not set yet: later run provision.sh --set-domain <domain>"; fi

say "done. Next: fill the #OWNER lines in $ETC/api.env (or --rehearsal-on), add the deploy key on GitHub, then deploy:"
say "  KESTREL_ALLOW_REAL_DEPLOY=1 $PIN/deploy.sh --sha <40-hex commit on main>"
