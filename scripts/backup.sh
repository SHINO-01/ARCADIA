#!/usr/bin/env bash
# Back up and restore the ARCADIA state (PostgreSQL/TimescaleDB + Redis) of a docker compose stack.
#
#   scripts/backup.sh                      -> backups/arcadia-YYYYmmdd-HHMMSS.tar.gz
#   scripts/backup.sh restore <archive>    -> stops api/worker/beat, restores the database and Redis, starts them again
#   scripts/backup.sh list
#
# The archive holds a pg_dump (custom format, compressed) and the Redis RDB snapshot. The geo tile
# cache is not included: it is re-fetched. Run from the repository root (or set ARCADIA_DIR).
set -euo pipefail
cd "${ARCADIA_DIR:-$(dirname "$0")/..}"
DIR="${BACKUP_DIR:-backups}"
mkdir -p "$DIR"
compose() { docker compose "$@"; }

case "${1:-backup}" in
  backup)
    stamp=$(date +%Y%m%d-%H%M%S); work=$(mktemp -d)
    echo "dumping postgres..."
    compose exec -T postgres pg_dump -U arcadia -d arcadia -Fc > "$work/arcadia.dump"
    echo "saving redis..."
    compose exec -T redis redis-cli save >/dev/null
    docker cp "$(compose ps -q redis):/data/dump.rdb" "$work/dump.rdb"
    tar -czf "$DIR/arcadia-$stamp.tar.gz" -C "$work" arcadia.dump dump.rdb
    rm -rf "$work"
    echo "wrote $DIR/arcadia-$stamp.tar.gz ($(du -h "$DIR/arcadia-$stamp.tar.gz" | cut -f1))"
    ;;
  restore)
    archive="${2:?usage: backup.sh restore <archive>}"; work=$(mktemp -d)
    tar -xzf "$archive" -C "$work"
    echo "stopping the application..."
    compose stop api worker beat >/dev/null
    echo "restoring postgres (drops the current database)..."
    compose exec -T postgres psql -U arcadia -d postgres -q -c "DROP DATABASE IF EXISTS arcadia WITH (FORCE); CREATE DATABASE arcadia OWNER arcadia;"
    compose exec -T postgres pg_restore -U arcadia -d arcadia --no-owner --no-privileges < "$work/arcadia.dump"
    echo "restoring redis..."
    compose stop redis >/dev/null
    docker cp "$work/dump.rdb" "$(compose ps -a -q redis):/data/dump.rdb"
    compose exec -T redis sh -c 'rm -f /data/appendonly.aof /data/appendonlydir/*' 2>/dev/null || true
    compose start redis >/dev/null
    compose start api worker beat >/dev/null
    rm -rf "$work"
    echo "restored from $archive"
    ;;
  list) ls -lh "$DIR"/arcadia-*.tar.gz 2>/dev/null || echo "no backups in $DIR" ;;
  *) echo "usage: $0 [backup|restore <archive>|list]"; exit 2 ;;
esac
