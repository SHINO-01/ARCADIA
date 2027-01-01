#!/usr/bin/env bash
# Run the backend natively (outside Docker) against the compose Postgres/Redis for fast iteration.
# usage: scripts/dev_backend.sh start|stop|restart|restart-workers|foreground|status|logs
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="${ARCADIA_RUN_DIR:-$ROOT/.run}"
mkdir -p "$RUN"
conf() { local v; v="$(sed -n "s/^$1=//p" "$ROOT/.env" 2>/dev/null | tail -1)"; echo "${v:-$2}"; }   # the compose stack's own settings
export ARCADIA_DATABASE_URL="${ARCADIA_DATABASE_URL:-postgresql+asyncpg://arcadia:$(conf POSTGRES_PASSWORD arcadia)@localhost:$(conf POSTGRES_PORT 55432)/arcadia}"
export ARCADIA_REDIS_URL="${ARCADIA_REDIS_URL:-redis://localhost:$(conf REDIS_PORT 6379)/0}"
export ARCADIA_SECRET_KEY="${ARCADIA_SECRET_KEY:-$(conf ARCADIA_SECRET_KEY "")}"
export ARCADIA_AUTH_REQUIRED="${ARCADIA_AUTH_REQUIRED:-$(conf ARCADIA_AUTH_REQUIRED true)}"
export ARCADIA_ROSBRIDGE_URL="${ARCADIA_ROSBRIDGE_URL:-ws://localhost:9090}"
PY="$ROOT/backend/.venv/bin"

start_one() { # name, cmd...
  local name="$1"; shift
  if is_running "$name"; then echo "$name already running"; return; fi
  (cd "$ROOT/backend" && nohup "$@" > "$RUN/$name.log" 2>&1 & echo $! > "$RUN/$name.pid")
  echo "started $name (pid $(cat "$RUN/$name.pid"))"
}
api_pid() { ss -ltnp 2>/dev/null | grep ":${ARCADIA_API_PORT:-8000} " | sed -E 's/.*pid=([0-9]+).*/\1/' | head -1 || true; }
is_running() { # name
  if [[ "$1" == "api" ]]; then [[ -n "$(api_pid)" ]]; return; fi
  [[ -f "$RUN/$1.pid" ]] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null
}
stop_one() {
  local name="$1"
  if [[ "$name" == "api" ]]; then
    local p; p="$(api_pid)"
    if [[ -n "$p" ]]; then
      kill "$p" 2>/dev/null || true
      for _ in $(seq 1 10); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
      if kill -0 "$p" 2>/dev/null; then kill -9 "$p" 2>/dev/null || true; fi
      echo "stopped api (pid $p)"
    fi
    rm -f "$RUN/api.pid"; return
  fi
  if [[ -f "$RUN/$name.pid" ]]; then
    local pid; pid="$(cat "$RUN/$name.pid")"
    pkill -P "$pid" 2>/dev/null || true
    kill "$pid" 2>/dev/null && echo "stopped $name" || true
    rm -f "$RUN/$name.pid"
  fi
}
case "${1:-start}" in
  start)
    for _ in $(seq 1 20); do  # wait for a previous API to release the port
      ss -ltn 2>/dev/null | grep -q ":${ARCADIA_API_PORT:-8000} " || break; sleep 0.5
    done
    (cd "$ROOT/backend" && "$PY/alembic" upgrade head >/dev/null)
    start_one api "$PY/uvicorn" app.main:app --port "${ARCADIA_API_PORT:-8000}" --ws-ping-interval 20 --timeout-graceful-shutdown 3
    start_one worker "$PY/celery" -A app.workers.celery_app:celery_app worker -Q dispatch,chaos,telemetry -c 2 -l INFO
    start_one beat "$PY/celery" -A app.workers.celery_app:celery_app beat -l INFO ;;
  foreground)  # the API alone, in this terminal, reloading on every change
    cd "$ROOT/backend"; "$PY/alembic" upgrade head
    exec "$PY/uvicorn" app.main:app --reload --port "${ARCADIA_API_PORT:-8000}" ;;
  stop) for n in beat worker api; do stop_one "$n"; done ;;
  restart) "$0" stop; sleep 1; "$0" start ;;
  restart-workers)  # Celery only; keeps the API (and its ROS bridge session) running
    for n in beat worker; do stop_one "$n"; done; sleep 1
    start_one worker "$PY/celery" -A app.workers.celery_app:celery_app worker -Q dispatch,chaos,telemetry -c 2 -l INFO
    start_one beat "$PY/celery" -A app.workers.celery_app:celery_app beat -l INFO ;;
  status) for n in api worker beat; do if is_running "$n"; then echo "$n: running"; else echo "$n: stopped"; fi; done ;;
  logs) tail -n 50 -f "$RUN"/*.log ;;
  *) echo "usage: $0 start|stop|restart|restart-workers|foreground|status|logs"; exit 1 ;;
esac
