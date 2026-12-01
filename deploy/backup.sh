#!/usr/bin/env bash
# Online backup of the social/paper SQLite database (safe while the service runs: VACUUM INTO makes a consistent copy).
# Writes /opt/ringside/backups/social-YYYYmmdd-HHMMSS.db.gz and deletes backups older than 14 days.
# setup.sh installs a nightly cron entry:  17 3 * * * root bash /opt/ringside/ringside/deploy/backup.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
DEST=${BACKUP_DIR:-/opt/ringside/backups}
KEEP_DAYS=${KEEP_DAYS:-14}
STAMP=$(date +%Y%m%d-%H%M%S)
TMP=/tmp/ringside-backup.db
mkdir -p "$DEST"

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
docker compose cp "social:$TMP" "$DEST/social-$STAMP.db"
docker compose exec -T social rm -f "$TMP"
gzip -f "$DEST/social-$STAMP.db"
chmod 600 "$DEST/social-$STAMP.db.gz"
find "$DEST" -name 'social-*.db.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) backup ok: $DEST/social-$STAMP.db.gz"
