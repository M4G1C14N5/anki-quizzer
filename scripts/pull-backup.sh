#!/usr/bin/env bash
# Saves today's copy of the quizzer database on this machine, checks it, and keeps the newest ones.
#   QUIZZER_URL=http://localhost:4318 BACKUP_DIR=~/backups/quizzer scripts/pull-backup.sh
# Optional: QUIZZER_HOST (Host header, when the address is a proxy), KEEP (default 30).
# To restore: stop the app, put the file in DATA_DIR as quizzer.db, remove quizzer.db-wal and -shm, start it.
set -euo pipefail
: "${QUIZZER_URL:?set QUIZZER_URL}" "${BACKUP_DIR:?set BACKUP_DIR}"
KEEP="${KEEP:-30}"
mkdir -p "$BACKUP_DIR"
file="$BACKUP_DIR/quizzer-$(date +%F).db"
tmp="$file.part"
trap 'rm -f "$tmp"' EXIT

curl -fsS --retry 3 --retry-delay 5 --retry-all-errors -m 120 ${QUIZZER_HOST:+-H "Host: $QUIZZER_HOST"} -o "$tmp" "$QUIZZER_URL/api/backup"
[ "$(sqlite3 "$tmp" 'PRAGMA integrity_check')" = ok ] || { echo "the copy is damaged" >&2; exit 1; }
cards=$(sqlite3 "$tmp" 'SELECT count(*) FROM cards WHERE deleted_at IS NULL')
[ "$cards" -gt 0 ] || { echo "the copy has no cards" >&2; exit 1; }
mv "$tmp" "$file"
find "$BACKUP_DIR" -maxdepth 1 -name 'quizzer-????-??-??.db' | sort | head -n "-$KEEP" | xargs -r rm --
echo "saved $file ($cards cards, $(sqlite3 "$file" 'SELECT count(*) FROM history') history entries)"
