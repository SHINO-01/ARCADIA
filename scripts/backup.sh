#!/usr/bin/env bash
# Back up and restore the ARCADIA state (PostgreSQL/TimescaleDB + Redis) of a docker compose stack.
#
#   scripts/backup.sh                      -> backups/arcadia-YYYYmmdd-HHMMSS.tar.gz
#   scripts/backup.sh restore <archive>    -> replaces the database and Redis with the archive's contents
#   scripts/backup.sh list
#
# The archive holds a pg_dump (custom format, compressed) and the Redis RDB snapshot. The geo tile
# cache is not included: it is re-fetched. Run from the repository root (or set ARCADIA_DIR).
#
# A restore loads the archive into a second database first and only swaps it in once that worked, so a
# damaged archive leaves the running data as it was. The application is started again in every case.
# It acts on the stack of this folder; set COMPOSE_PROJECT_NAME to name another one.
set -euo pipefail
ORIG_PWD=$PWD
cd "${ARCADIA_DIR:-$(dirname "$0")/..}"
DIR="${BACKUP_DIR:-backups}"
umask 077      # an archive holds password hashes and the audit log
mkdir -p "$DIR"
compose() { docker compose "$@"; }
sql() { local db=$1; shift; compose exec -T postgres psql -U arcadia -d "$db" -qtA -v ON_ERROR_STOP=1 "$@"; }
# arcadia_restore: the archive on its way in; arcadia_replaced: the previous database after the switch
drop_copies() { sql postgres -c "SET client_min_messages = warning" -c "DROP DATABASE IF EXISTS arcadia_restore WITH (FORCE)" -c "DROP DATABASE IF EXISTS arcadia_replaced WITH (FORCE)"; }
work=$(mktemp -d)
app_stopped=0
copies=0
finish() {
  local code=$?
  trap '' INT TERM HUP
  rm -rf "$work"
  # a half-loaded copy must not keep the disk space the running database needs
  [[ $copies -eq 0 ]] || drop_copies || echo "could not drop arcadia_restore / arcadia_replaced; the next restore does it" >&2
  if [[ $app_stopped -eq 1 ]]; then
    echo "starting the application..."
    compose start redis >/dev/null 2>&1 || true
    compose start api worker beat >/dev/null || echo "could not start it: docker compose up -d" >&2
  fi
  [[ $code -eq 0 ]] || echo "failed (exit $code)" >&2
}
trap finish EXIT
trap 'exit 130' INT TERM HUP

own_stack() {
  # Another ARCADIA folder may run under the same project name: do not save or replace its data by mistake
  local id dir
  id=$(compose ps -q postgres)
  [[ -n "$id" ]] || { echo "the stack is not running: docker compose up -d" >&2; exit 1; }
  dir=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")
  [[ -n "${COMPOSE_PROJECT_NAME:-}" || "$(cd "$dir" 2>/dev/null && pwd -P)" == "$(pwd -P)" ]] || {
    echo "the running stack belongs to $dir, not to $PWD. Run its own scripts/backup.sh, or set COMPOSE_PROJECT_NAME to the project you mean" >&2; exit 1; }
}

restore_redis() {
  # Redis runs with an append-only file, which wins over dump.rdb at start-up. Load the snapshot in a
  # one-off server without it, then let that server write a fresh append-only file from the data.
  compose run --rm --no-deps -T --entrypoint sh redis -ec '
    cat > /data/restore.rdb
    head -c 5 /data/restore.rdb | grep -q REDIS || { echo "not a Redis snapshot" >&2; rm -f /data/restore.rdb; exit 1; }
    rm -rf /data/appendonlydir /data/appendonly.aof
    mv /data/restore.rdb /data/dump.rdb
    redis-server --dir /data --appendonly no --save "" --bind 127.0.0.1 --daemonize yes --logfile /tmp/restore.log >/dev/null
    for _ in $(seq 100); do redis-cli ping 2>/dev/null | grep -q PONG && break; sleep 0.2; done
    redis-cli ping | grep -q PONG || { cat /tmp/restore.log >&2; exit 1; }
    redis-cli config set appendonly yes >/dev/null
    for _ in $(seq 300); do
      info=$(redis-cli info persistence | tr -d "\r")
      case "$info" in *aof_rewrite_in_progress:0*) case "$info" in *aof_rewrite_scheduled:0*) break ;; esac ;; esac
      sleep 0.2
    done
    redis-cli info persistence | tr -d "\r" | grep -q "aof_last_bgrewrite_status:ok"
    echo "    $(redis-cli dbsize) keys"
    redis-cli shutdown save >/dev/null 2>&1 || true
    chown -R redis:redis /data
  ' < "$work/dump.rdb"
}

case "${1:-backup}" in
  backup)
    own_stack
    stamp=$(date +%Y%m%d-%H%M%S)
    echo "dumping postgres..."
    compose exec -T postgres pg_dump -U arcadia -d arcadia -Fc > "$work/arcadia.dump"
    echo "saving redis..."
    compose exec -T redis redis-cli save >/dev/null
    docker cp "$(compose ps -q redis):/data/dump.rdb" "$work/dump.rdb"
    tar -czf "$DIR/arcadia-$stamp.tar.gz" -C "$work" arcadia.dump dump.rdb
    echo "wrote $DIR/arcadia-$stamp.tar.gz ($(du -h "$DIR/arcadia-$stamp.tar.gz" | cut -f1))"
    ;;
  restore)
    archive="${2:?usage: backup.sh restore <archive>}"
    [[ -f "$archive" ]] || archive="$ORIG_PWD/$archive"
    [[ -f "$archive" ]] || { echo "no such archive: $2" >&2; exit 2; }
    own_stack
    tar -xzf "$archive" -C "$work" arcadia.dump dump.rdb
    compose exec -T postgres pg_restore --list < "$work/arcadia.dump" >/dev/null || { echo "the archive's database dump is not readable" >&2; exit 1; }
    compose exec -T redis sh -c 'cat > /tmp/check.rdb; redis-check-rdb /tmp/check.rdb >/dev/null; code=$?; rm -f /tmp/check.rdb; exit $code' < "$work/dump.rdb" || {
      echo "the archive's Redis snapshot is not readable" >&2; exit 1; }

    echo "loading the database next to the current one..."
    copies=1
    drop_copies      # left by a restore that was killed
    need=$(( $(sql postgres -c "SELECT pg_database_size('arcadia')") + $(wc -c < "$work/arcadia.dump") ))
    free=$(( $(compose exec -T postgres sh -c 'df -Pk "$PGDATA"' | awk 'NR == 2 { print $4 }') * 1024 ))
    [[ $free -gt $need ]] || { echo "not enough disk space for a second copy of the database: $((need >> 20)) MB needed, $((free >> 20)) MB free" >&2; exit 1; }
    sql postgres -c "CREATE DATABASE arcadia_restore OWNER arcadia"
    sql arcadia_restore -c "CREATE EXTENSION IF NOT EXISTS timescaledb" >/dev/null
    sql arcadia_restore -c "SELECT timescaledb_pre_restore()" >/dev/null
    compose exec -T postgres pg_restore -U arcadia -d arcadia_restore --no-owner --no-privileges --exit-on-error < "$work/arcadia.dump"
    sql arcadia_restore -c "SELECT timescaledb_post_restore()" >/dev/null

    echo "stopping the application..."
    app_stopped=1
    compose stop api worker beat >/dev/null
    echo "switching to the restored database..."
    # both renames in one transaction: whatever interrupts it, there is always a complete database "arcadia"
    sql postgres -c "BEGIN" \
                 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('arcadia', 'arcadia_restore')" \
                 -c "ALTER DATABASE arcadia RENAME TO arcadia_replaced" \
                 -c "ALTER DATABASE arcadia_restore RENAME TO arcadia" \
                 -c "COMMIT" >/dev/null
    echo "restoring redis..."
    compose stop redis >/dev/null
    restore_redis
    compose start redis >/dev/null
    echo "restored from $archive"
    ;;
  list) ls -lh "$DIR"/arcadia-*.tar.gz 2>/dev/null || echo "no backups in $DIR" ;;
  *) echo "usage: $0 [backup|restore <archive>|list]"; exit 2 ;;
esac
