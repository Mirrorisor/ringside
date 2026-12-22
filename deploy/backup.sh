#!/usr/bin/env bash
# Online backup of the social/paper SQLite database (safe while the service runs: VACUUM INTO makes a consistent copy).
#
# Encrypted by default when a recipients file exists (docs/security.md, "Backups"):
#   /opt/ringside/backup-age.pub (override with BACKUP_AGE_RECIPIENTS) holds one or more age PUBLIC recipients, ideally a post-quantum
#   hybrid one (`age-keygen -pq`, starts with age1pq1; needs age >= 1.3 here). The backup is then written as
#   /opt/ringside/backups/social-YYYYmmdd-HHMMSS.db.gz.age and no plaintext copy is left on disk. The private key never lives on the server.
# Without a recipients file it REFUSES to write a backup and exits non-zero (BACKUP_REQUIRE_ENCRYPTION defaults to 1).
# A plaintext social-*.db.gz is written only with an explicit BACKUP_REQUIRE_ENCRYPTION=0 (with a warning).
#
# Deletes backups (encrypted or not) older than KEEP_DAYS (14).
# setup.sh installs a nightly cron entry:  17 3 * * * root bash /opt/ringside/ringside/deploy/backup.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
DEST=${BACKUP_DIR:-/opt/ringside/backups}
KEEP_DAYS=${KEEP_DAYS:-14}
RECIPIENTS=${BACKUP_AGE_RECIPIENTS:-/opt/ringside/backup-age.pub}
STAMP=$(date +%Y%m%d-%H%M%S)
TMP=/tmp/ringside-backup.db
mkdir -p "$DEST"
chmod 700 "$DEST"

ENCRYPT=0
if [ -s "$RECIPIENTS" ]; then
  command -v age >/dev/null || { echo "backup: $RECIPIENTS exists but age is not installed" >&2; exit 1; }
  if grep -q '^age1pq1' "$RECIPIENTS"; then
    # Post-quantum recipients need age 1.3 or newer (`age --version` prints e.g. v1.3.1).
    v=$(age --version | sed -E 's/^v?([0-9]+)\.([0-9]+).*/\1 \2/')
    read -r major minor <<<"$v"
    if [ "${major:-0}" -lt 1 ] || { [ "${major:-0}" -eq 1 ] && [ "${minor:-0}" -lt 3 ]; }; then
      echo "backup: $RECIPIENTS has a post-quantum (age1pq1) recipient, which needs age >= 1.3 (found $(age --version))" >&2; exit 1
    fi
  fi
  ENCRYPT=1
elif [ "${BACKUP_REQUIRE_ENCRYPTION:-1}" != "0" ]; then
  echo "backup: refusing to write an unencrypted backup: no age recipients file at $RECIPIENTS (see deploy/README.md, Backups). Add a recipient, or set BACKUP_REQUIRE_ENCRYPTION=0 to allow plaintext." >&2; exit 1
else
  echo "backup: WARNING: no age recipients file at $RECIPIENTS, writing an UNENCRYPTED backup (see docs/security.md)" >&2
fi

# Plaintext only ever exists in a private temporary directory that is removed on exit.
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/ringside-backup.XXXXXX")
chmod 700 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

docker compose exec -T social node --input-type=commonjs -e '
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const out = "/tmp/ringside-backup.db";
fs.rmSync(out, { force: true });
const db = new DatabaseSync(process.env.SOCIAL_DB || "/data/social.db");
db.exec("PRAGMA busy_timeout=10000");
db.exec("VACUUM INTO \x27" + out + "\x27");
db.close();
const copy = new DatabaseSync(out);
const r = copy.prepare("PRAGMA integrity_check").get();
copy.close();
if (Object.values(r)[0] !== "ok") { console.error("integrity check failed"); process.exit(1); }
'
docker compose cp "social:$TMP" "$STAGE/social-$STAMP.db"
docker compose exec -T social rm -f "$TMP"
gzip -f "$STAGE/social-$STAMP.db"

if [ "$ENCRYPT" = 1 ]; then
  OUT="$DEST/social-$STAMP.db.gz.age"
  (umask 077; age -R "$RECIPIENTS" -o "$OUT.tmp" "$STAGE/social-$STAMP.db.gz")
  mv "$OUT.tmp" "$OUT"
else
  OUT="$DEST/social-$STAMP.db.gz"
  mv "$STAGE/social-$STAMP.db.gz" "$OUT"
fi
chmod 600 "$OUT"
find "$DEST" \( -name 'social-*.db.gz' -o -name 'social-*.db.gz.age' \) -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) backup ok: $OUT"
