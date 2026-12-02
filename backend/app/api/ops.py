"""Operations endpoints: Prometheus metrics and a readiness probe. Both are open (no session) so
scrapers and orchestrators can reach them; they expose counts, never farm data."""
from __future__ import annotations

import json
import time

from fastapi import APIRouter, Response
from sqlalchemy import func, select

from app.bridge.manager import bridge
from app.core.db import session_scope
from app.core.redis import KEY_ESTOP, KEY_FLEET, get_redis
from app.models import Incident, Mission

router = APIRouter(tags=["ops"])
STARTED = time.time()


def _line(out: list[str], name: str, value: float | int, help_: str, kind: str = "gauge", labels: dict | None = None) -> None:
    if not any(l.startswith(f"# HELP {name} ") for l in out):
        out.append(f"# HELP {name} {help_}")
        out.append(f"# TYPE {name} {kind}")
    lab = "{" + ",".join(f'{k}="{v}"' for k, v in (labels or {}).items()) + "}" if labels else ""
    out.append(f"{name}{lab} {value}")


@router.get("/metrics", response_class=Response)
async def metrics() -> Response:
    """Prometheus exposition: bridge link and throughput, fleet by status, missions, incidents, e-stop."""
    out: list[str] = []
    st = bridge.status()
    _line(out, "arcadia_up", 1, "The API process is serving.")
    _line(out, "arcadia_uptime_seconds", round(time.time() - STARTED, 1), "Seconds since the API started.", "counter")
    _line(out, "arcadia_bridge_connected", 1 if st.get("ros_connected") else 0, "1 when rosbridge (robots or Webots) is connected, 0 on the headless twin.")
    for mode in ("ros", "headless", "auto", "off"):
        _line(out, "arcadia_bridge_mode", 1 if st.get("mode") == mode else 0, "Active simulator bridge mode (one-hot).", labels={"mode": mode})
    stats = bridge.stats
    _line(out, "arcadia_telemetry_frames_total", stats.get("telemetry", 0), "Telemetry frames ingested since start.", "counter")
    _line(out, "arcadia_events_total", stats.get("events", 0), "Robot events ingested since start.", "counter")
    _line(out, "arcadia_commands_total", stats.get("commands", 0), "Commands sent to the simulator or robots since start.", "counter")
    _line(out, "arcadia_telemetry_rows_persisted_total", stats.get("persisted", 0), "Telemetry rows written to TimescaleDB since start.", "counter")
    last = float(stats.get("last_telemetry") or 0)
    _line(out, "arcadia_telemetry_age_seconds", round(time.time() - last, 1) if last else -1, "Seconds since the last telemetry frame (-1: none yet).")
    try:
        r = get_redis()
        fleet = await r.hgetall(KEY_FLEET)
        by_status: dict[str, int] = {}
        active = 0
        for raw in fleet.values():
            d = json.loads(raw)
            by_status[str(d.get("status", "unknown"))] = by_status.get(str(d.get("status", "unknown")), 0) + 1
            active += 1 if d.get("active") else 0
        for s_, n in sorted(by_status.items()):
            _line(out, "arcadia_robots", n, "Robots by status.", labels={"status": s_})
        _line(out, "arcadia_robots_active", active, "Robots powered and available to the dispatcher.")
        _line(out, "arcadia_estop_engaged", 1 if await r.get(KEY_ESTOP) else 0, "1 while the fleet emergency stop is engaged.")
        _line(out, "arcadia_redis_up", 1, "Redis reachable.")
    except Exception:  # noqa: BLE001
        _line(out, "arcadia_redis_up", 0, "Redis reachable.")
    try:
        async with session_scope() as s:
            rows = (await s.execute(select(Mission.status, func.count()).group_by(Mission.status))).all()
            for status, n in rows:
                _line(out, "arcadia_missions", n, "Missions by status (all time).", labels={"status": status})
            open_inc = (await s.execute(select(func.count()).select_from(Incident).where(Incident.state != "resolved"))).scalar_one()
            _line(out, "arcadia_incidents_open", open_inc, "Robot incidents not yet resolved.")
            _line(out, "arcadia_postgres_up", 1, "PostgreSQL reachable.")
    except Exception:  # noqa: BLE001
        _line(out, "arcadia_postgres_up", 0, "PostgreSQL reachable.")
    return Response("\n".join(out) + "\n", media_type="text/plain; version=0.0.4; charset=utf-8")


@router.get("/ready")
async def ready() -> Response:
    """Readiness: the database and Redis answer. 503 otherwise, so a load balancer holds traffic."""
    checks: dict[str, bool] = {}
    try:
        async with session_scope() as s:
            await s.execute(select(1))
        checks["postgres"] = True
    except Exception:  # noqa: BLE001
        checks["postgres"] = False
    try:
        checks["redis"] = bool(await get_redis().ping())
    except Exception:  # noqa: BLE001
        checks["redis"] = False
    checks["bridge"] = bridge.mode != "off"
    ok = checks["postgres"] and checks["redis"]
    return Response(json.dumps({"ready": ok, "checks": checks, "bridge": bridge.status().get("mode")}), status_code=200 if ok else 503, media_type="application/json")
