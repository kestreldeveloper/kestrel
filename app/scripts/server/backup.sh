#!/usr/bin/env bash
# Installed as /usr/local/sbin/kestrel-backup (root) by provision.sh; run hourly by /etc/cron.d/kestrel-backup.
# pg_dump of the kestrel database (custom format) to /opt/kestrel/backups/kestrel-<UTC time>.dump, mode 0600, keeps the
# newest KESTREL_BACKUP_KEEP (default 72: three days of hourly dumps, longer than Kestrel's whole run).
# Restore (stop the services first):
#   systemctl stop kestrel.target
#   runuser -u postgres -- pg_restore --clean --if-exists -d kestrel /opt/kestrel/backups/<file>.dump
#   systemctl start kestrel.target
set -euo pipefail
umask 077
DIR="${KESTREL_BACKUP_DIR:-/opt/kestrel/backups}"
KEEP="${KESTREL_BACKUP_KEEP:-72}"
DB="${KESTREL_DB_NAME:-kestrel}"
[[ "$(id -u)" == 0 ]] || { echo "kestrel-backup: run as root" >&2; exit 1; }
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "kestrel-backup: KESTREL_BACKUP_KEEP must be a whole number above 0" >&2; exit 1; }
mkdir -p "$DIR"
chmod 0700 "$DIR"
out="$DIR/kestrel-$(date -u +%Y%m%dT%H%M%SZ).dump"
runuser -u postgres -- pg_dump -Fc "$DB" >"$out.part"
mv "$out.part" "$out"
find "$DIR" -maxdepth 1 -name 'kestrel-*.dump' -type f | LC_ALL=C sort | head -n "-$KEEP" | xargs -r rm -f
echo "kestrel-backup: $(date -u +%FT%TZ) $(basename "$out") ($(du -h "$out" | cut -f1)), $(find "$DIR" -maxdepth 1 -name 'kestrel-*.dump' -type f | wc -l) kept"
