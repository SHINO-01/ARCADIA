"""Celery tasks. Workers use the sync SQLAlchemy engine and sync Redis."""
from __future__ import annotations

import json
import logging
import math
import random
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, delete, or_, select, update

from app.core.db import sync_session
from app.core.redis import get_sync_redis
from app.models import EnergyLog, Farm, Incident, Infrastructure, Mission, Robot, Telemetry
from app.schemas import Command
from app.services import chaos as chaos_svc
from app.services import dispatcher, energy
from app.services.fleet import (
    sync_estopped,
    sync_active_farm_id, sync_dispatch_paused, sync_get_fleet, sync_publish_dashboard, sync_send_command,
    is_real, sync_update_robot, sync_world_mode, why_not,
)
from app.workers.celery_app import celery_app

log = logging.getLogger("arcadia.tasks")
_energy_model = energy.MicrogridModel()
_energy_last = {"t": time.time(), "persist": 0.0}


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ============================================================================ dispatch
@celery_app.task(name="arcadia.dispatch.tick")
def auto_dispatch_tick() -> dict:
    """Look at idle robots and the known field state; create and dispatch missions."""
    released = _release_queued_missions()
    if sync_dispatch_paused():      # by the operator, or for good with ARCADIA_AUTO_DISPATCH=false
        return {"skipped": "paused", "released": released}
    farm_id = sync_active_farm_id()
    if not farm_id:
        return {"skipped": "no active farm"}
    fleet, mode = sync_get_fleet(), sync_world_mode()
    created = []
    with sync_session() as s:
        farm = s.get(Farm, farm_id)
        if farm is None:
            return {"skipped": "farm missing"}
        robots = s.execute(select(Robot).where(Robot.farm_id == farm_id, Robot.active.is_(True))).scalars().all()
        for robot in robots:
            st = fleet.get(robot.id, {})
            if st.get("status", robot.status) not in ("idle",) or st.get("fault") or st.get("manual_override"):
                continue
            if why_not(st, mode):       # a real robot that is not connected, or while the sandbox is open
                continue
            busy = s.execute(select(Mission.id).where(Mission.robot_id == robot.id,
                                                      Mission.status.in_(("queued", "dispatched", "running")))).first()
            if busy:
                continue
            m = dispatcher.plan_for_robot(s, farm, robot, st)
            if m is None:
                continue
            s.add(m)
            s.flush()
            created.append(m.id)
        s.commit()
    for mid in created:
        dispatch_mission.delay(mid)
    return {"created": created}


def _release_queued_missions() -> list[str]:
    """Hand queued missions (e.g. a second tow) to their robot once it is idle, one per robot."""
    fleet = sync_get_fleet()
    paused, estopped = sync_dispatch_paused(), sync_estopped()
    out, taken, wake, spare = [], set(), [], set()
    _reopen_abandoned_incidents()
    with sync_session() as s:
        queued = s.execute(select(Mission).where(Mission.status == "queued", Mission.robot_id.is_not(None))
                           .order_by(Mission.priority, Mission.created_at)).scalars().all()
        for m in queued:
            st = fleet.get(m.robot_id or "", {})
            if estopped and is_real(st):
                _refuse(s, m, "the emergency stop is engaged")      # it would set off by itself on the release
                continue
            if estopped or m.robot_id in taken or (paused and m.source == "auto"):
                continue
            asleep = m.kind == "tow" and st.get("status") == "offline" and not st.get("real")   # the AGV powers down between tows; a real one is switched on by hand
            # a charger keeps automatic work away from a real robot, not what somebody has ordered or confirmed
            ready = st.get("status") == "idle" or (is_real(st) and st.get("status") == "charging" and m.source != "auto")
            if not (ready or asleep) or st.get("fault"):
                continue
            busy = s.execute(select(Mission.id).where(Mission.robot_id == m.robot_id,
                                                      Mission.status.in_(("dispatched", "running")))).first()
            if busy:
                continue
            if m.kind == "tow" and (why := _refresh_tow(s, m, fleet)):
                m.status, m.completed_at, m.result = "failed", _now(), {"reason": why}
                log.error("tow %s dropped: %s", m.id, why)
                if not asleep and not is_real(st):
                    spare.add(m.robot_id)
                continue
            if asleep:
                s.execute(update(Robot).where(Robot.id == m.robot_id).values(active=True, status="idle"))
                wake.append(m.robot_id)
            taken.add(m.robot_id)
            out.append(m.id)
        s.flush()
        for rid in spare - taken:       # it stayed on after its last tow for one that is off now
            last = s.execute(select(Mission.kind, Mission.status).where(Mission.robot_id == rid, Mission.dispatched_at.is_not(None))
                             .order_by(Mission.dispatched_at.desc()).limit(1)).first()
            if last is None or tuple(last) != ("tow", "done") or s.execute(select(Mission.id).where(Mission.robot_id == rid, Mission.status == "queued")).first():
                spare.discard(rid)
        s.commit()
    for rid in spare - taken:
        sync_send_command(Command(kind="set_active", robot_id=rid, payload={"active": False}))
    for rid in wake:
        sync_update_robot(rid, active=True, status="idle")
        sync_send_command(Command(kind="set_active", robot_id=rid, payload={"active": True}))
    for mid in out:
        dispatch_mission.apply_async(args=[mid], countdown=1.0 if wake else 0)
    return out


def _reopen_abandoned_incidents() -> None:
    """A tow that ended without delivering its unit (stopped, replaced, timed out, AGV restarted) gives the
    incident back to the operator; it would otherwise read "recovering" for ever, with no button to try again."""
    with sync_session() as s:
        delivered_long_ago = and_(Mission.status == "done", Mission.completed_at < _now() - timedelta(seconds=60))  # its repair got lost
        rows = s.execute(select(Incident, Mission).join(Mission, Mission.id == Incident.recovery_mission_id)
                         .where(Incident.state == "recovering", or_(Mission.status.in_(("failed", "cancelled")), delivered_long_ago))).all()
        lost = []
        for inc, m in rows:
            inc.state = "acknowledged"
            lost.append((inc.id, inc.robot_id, (m.result or {}).get("reason") or m.status))
        s.commit()
    for iid, rid, why in lost:
        sync_publish_dashboard({"t": "incident", "id": iid, "state": "acknowledged", "robot_id": rid})
        sync_publish_dashboard({"t": "event", "event": {"kind": "tow_refused", "robot_id": rid, "severity": "ERROR",
                                                        "payload": {"title": f"the tow of {rid} did not finish ({why}): dispatch it again"}}})


def _tow_plan(s, farm: Farm, agv_xy: tuple[float, float], unit: Robot, unit_xy: tuple[float, float]) -> tuple[list[dict], dict, str]:
    """Way along the tracks to a stranded unit and on to a bay: the Repair Station when it can be reached, else
    the unit's home dock, else any dock. Returns (waypoints, payload values, why it is not possible)."""
    sites = s.execute(select(Infrastructure).where(Infrastructure.farm_id == farm.id)).scalars().all()
    bays = [i for i in sites if i.kind == "repair_station"] + [i for i in sites if i.slug == (unit.home_dock or "dock-1")] + \
        [i for i in sites if i.kind.endswith("dock")]
    to_unit, _ = dispatcher.ground_route(farm, *agv_xy, *unit_xy, dispatcher.PICKUP_SLACK_M)
    if not to_unit:
        return [], {}, "no track route to the stranded unit"
    if not bays:
        return to_unit, {"dropoff": None, "pickup_index": len(to_unit) - 1}, ""
    at = to_unit[-1]                    # the winch hauls from the track, where the AGV stands
    for b in bays:
        to_bay, _ = dispatcher.ground_route(farm, at["x"], at["y"], b.x, b.y, dispatcher.DOCK_SLACK_M)
        if to_bay:
            return to_unit + to_bay, {"dropoff": b.slug, "pickup_index": len(to_unit) - 1}, ""
    return [], {}, "no track route from the stranded unit to a repair bay or dock"


def _xy(st: dict, robot: Robot) -> tuple[float, float]:
    return float(st.get("x", robot.x) or 0.0), float(st.get("y", robot.y) or 0.0)


def _refresh_tow(s, m: Mission, fleet: dict) -> str:
    """A tow that waited was planned for where things stood then: plan it again for now. Returns why it can not run."""
    p = m.payload or {}
    farm, agv, unit = s.get(Farm, m.farm_id or ""), s.get(Robot, m.robot_id), s.get(Robot, p.get("target_robot") or "")
    inc = s.get(Incident, p.get("incident_id") or "")
    if farm is None or agv is None or unit is None:
        return "farm or unit no longer exists"
    if inc is None or inc.state == "resolved":
        return "the unit runs again"
    wps, extra, why = _tow_plan(s, farm, _xy(fleet.get(agv.id, {}), agv), unit, _xy(fleet.get(unit.id, {}), unit))
    if not why:
        m.waypoints, m.payload = wps, {**p, **extra}
    return why


def _refuse(s, m: Mission, why: str) -> None:
    m.status, m.completed_at, m.result = "failed", _now(), {"reason": why}
    s.commit()
    sync_publish_dashboard({"t": "mission", "id": m.id, "status": "failed", "robot_id": m.robot_id, "kind": m.kind, "result": {"reason": why}})


@celery_app.task(name="arcadia.dispatch.mission", bind=True, max_retries=3)
def dispatch_mission(self, mission_id: str) -> dict:
    """Send a queued mission to its robot through the bridge."""
    if sync_estopped():
        with sync_session() as s:
            m = s.get(Mission, mission_id)
            if m is not None and m.status == "queued" and is_real(sync_get_fleet().get(m.robot_id or "", {})):
                _refuse(s, m, "the emergency stop is engaged")      # it would set off by itself on the release
        return {"skipped": "estop"}
    with sync_session() as s:
        m = s.get(Mission, mission_id)
        if m is None or not m.robot_id:
            return {"skipped": "unassigned"}
        s.execute(select(Robot.id).where(Robot.id == m.robot_id).with_for_update())   # one order at a time per robot
        s.refresh(m, with_for_update=True)
        if m.status != "queued":
            return {"skipped": True}
        if s.execute(select(Mission.id).where(Mission.robot_id == m.robot_id, Mission.status.in_(("dispatched", "running")))).first():
            return {"skipped": "busy"}   # a second order would silently replace the first; the queue hands it over later
        if why := why_not(sync_get_fleet().get(m.robot_id, {}), sync_world_mode()):     # since it was planned
            _refuse(s, m, why)
            return {"refused": why}
        m.status = "dispatched"
        m.dispatched_at = _now()
        m.celery_task_id = self.request.id
        s.execute(update(Robot).where(Robot.id == m.robot_id).values(current_mission_id=m.id))
        s.commit()
        payload = {"mission_id": m.id, "kind": m.kind, "waypoints": m.waypoints or [], "section": m.target_section,
                   **(m.payload or {})}
        robot_id, kind = m.robot_id, m.kind
    cmd = Command(kind="tow" if kind == "tow" else "mission", robot_id=robot_id, payload=payload)
    sync_send_command(cmd)
    sync_update_robot(robot_id, current_mission_id=mission_id, status="towing" if kind == "tow" else "active")
    sync_publish_dashboard({"t": "mission", "id": mission_id, "status": "dispatched", "robot_id": robot_id, "kind": kind})
    return {"dispatched": mission_id}


@celery_app.task(name="arcadia.dispatch.watchdog")
def mission_watchdog() -> dict:
    """Missions that never report progress (sim restarted, command lost) must not block a robot forever."""
    stale_after = timedelta(seconds=240)
    cutoff = _now() - stale_after
    freed = []
    with sync_session() as s:
        rows = s.execute(select(Mission).where(Mission.status.in_(("dispatched", "running")),
                                               Mission.dispatched_at.is_not(None), Mission.dispatched_at < cutoff)).scalars().all()
        fleet = sync_get_fleet()
        for m in rows:
            st = fleet.get(m.robot_id or "", {})
            # a robot that is still reporting this mission id is genuinely busy (long survey) - leave it
            if st.get("mission_id") == m.id and time.time() - float(st.get("last_seen") or 0) < 30:
                continue
            m.status = "failed"
            m.completed_at = _now()
            m.result = {"reason": "watchdog timeout"}
            if m.robot_id:
                s.execute(update(Robot).where(Robot.id == m.robot_id, Robot.current_mission_id == m.id).values(current_mission_id=None))
                freed.append(m.robot_id)
        s.commit()
    for rid in set(freed):
        st = sync_get_fleet().get(rid, {})
        if st.get("status") in ("active", "returning", "towing"):
            sync_update_robot(rid, status="idle", current_mission_id=None, mission_id=None)
    return {"timed_out": len(freed), "stalled": _detect_stalls()}


STALL_AFTER_S = 90.0


def _detect_stalls() -> list[str]:
    """A unit that keeps reporting its mission but has not moved for STALL_AFTER_S is stuck (blocked
    by something, wedged on a pad edge...). Raise one WARN in the operator feed per stall."""
    r = get_sync_redis()
    now = time.time()
    stalled = []
    for rid, st in sync_get_fleet().items():
        mid = st.get("mission_id")
        key = f"arcadia:stall:{rid}"
        if not mid or st.get("status") not in ("active", "returning", "towing") or now - float(st.get("last_seen") or 0) > 30:
            r.delete(key)
            continue
        x, y = float(st.get("x") or 0.0), float(st.get("y") or 0.0)
        prev = json.loads(r.get(key) or "null")
        if prev is None or prev["mid"] != mid or math.hypot(x - prev["x"], y - prev["y"]) > 0.5:
            r.set(key, json.dumps({"mid": mid, "x": x, "y": y, "t": now, "warned": False}), ex=3600)
            continue
        if now - prev["t"] > STALL_AFTER_S and not prev["warned"]:
            prev["warned"] = True
            r.set(key, json.dumps(prev), ex=3600)
            stalled.append(rid)
            log.warning("%s has not moved for %.0f s on mission %s", rid, now - prev["t"], mid)
            sync_publish_dashboard({"t": "event", "event": {
                "kind": "mission_stalled", "robot_id": rid, "mission_id": mid, "severity": "WARN", "section": None,
                "payload": {"seconds": round(now - prev["t"]), "x": round(x, 1), "y": round(y, 1),
                            "title": f"{rid} has not moved for {round(now - prev['t'])} s"}}})
    return stalled


# ============================================================================ chaos
@celery_app.task(name="arcadia.chaos.tick")
def chaos_tick() -> dict:
    """Beat runs every 10 s; the engine fires at its own configured interval/probability."""
    cfg = chaos_svc.sync_get_config()
    if not cfg.enabled:
        return {"skipped": "disabled"}
    r = get_sync_redis()
    last = r.get("arcadia:chaos_last")
    if last is None:  # first tick after boot: arm the timer, let the fleet settle first
        r.set("arcadia:chaos_last", time.time())
        return {"skipped": "armed"}
    if time.time() - float(last) < cfg.interval_s:
        return {"skipped": "interval"}
    r.set("arcadia:chaos_last", time.time())
    rng = random.Random()
    if rng.random() > cfg.probability:
        return {"skipped": "dice"}
    fleet = sync_get_fleet()
    targets = chaos_svc.eligible_targets(fleet)
    if not targets:
        return {"skipped": "no targets"}
    robot_id = rng.choice(targets)
    cmd = chaos_svc.build_fault_command(robot_id, None, None, rng, allowed=list(cfg.kinds), robot_type=fleet[robot_id].get("type"))
    sync_send_command(cmd)
    sync_publish_dashboard({"t": "chaos", "robot_id": robot_id, "fault": cmd.payload["fault"], "params": cmd.payload["params"]})
    return {"injected": cmd.payload, "robot": robot_id}


# ============================================================================ recovery
@celery_app.task(name="arcadia.recovery.protocol")
def recovery_protocol(incident_id: str) -> dict:
    """Send the Logistics AGV to winch a stranded unit to a repair bay. The tow joins the AGV's queue; the
    queue wakes the AGV (it idles in storage, powered down, to respect the active-robot cap)."""
    with sync_session() as s:
        inc = s.execute(select(Incident).where(Incident.id == incident_id).with_for_update()).scalar_one_or_none()
        if inc is None or inc.state == "resolved":
            return {"skipped": "resolved"}
        if inc.recovery_mission_id and s.execute(select(Mission.id).where(
                Mission.id == inc.recovery_mission_id, Mission.status.in_(("queued", "dispatched", "running")))).first():
            return {"skipped": "a tow is on its way"}
        stranded = s.get(Robot, inc.robot_id)
        farm = s.get(Farm, inc.farm_id or "")
        agv = s.execute(select(Robot).where(Robot.type == "logistics_agv", Robot.farm_id == inc.farm_id)).scalars().first()
        fleet = sync_get_fleet()
        if agv is not None and stranded is not None and agv.id == stranded.id:
            # nothing can tow the tow vehicle: the farm's crew fetches it to its bay and services it there
            inc.state = "recovering"
            s.commit()
            sync_send_command(Command(kind="clear_fault", robot_id=agv.id, payload={"recharge": True}))
            sync_publish_dashboard({"t": "incident", "id": incident_id, "state": "recovering", "robot_id": agv.id})
            return {"serviced": agv.id}
        wps, extra, why = [], {}, ""
        if sync_estopped():     # pressed after the tow was confirmed
            why = "the emergency stop is engaged"
        elif stranded is None or agv is None or farm is None:
            why = "no logistics AGV in the fleet"
        elif fleet.get(agv.id, {}).get("fault"):
            why = f"{agv.name} has a fault itself: clear that first"
        else:
            wps, extra, why = _tow_plan(s, farm, _xy(fleet.get(agv.id, {}), agv), stranded, _xy(fleet.get(stranded.id, {}), stranded))
        if why:
            log.error("recovery %s: %s", incident_id, why)
            inc.state = "acknowledged"  # back to the operator, who can lift the zone and try again
            s.commit()
            sync_publish_dashboard({"t": "incident", "id": incident_id, "state": "acknowledged", "robot_id": inc.robot_id})
            sync_publish_dashboard({"t": "event", "event": {"kind": "tow_refused", "robot_id": inc.robot_id, "severity": "ERROR", "payload": {"title": why}}})
            return {"error": why}
        waits = s.execute(select(Mission.id).where(Mission.robot_id == agv.id,
                                                   Mission.status.in_(("queued", "dispatched", "running")))).first() is not None
        m = Mission(farm_id=inc.farm_id, robot_id=agv.id, kind="tow", source="recovery", priority=0, waypoints=wps,
                    payload={"target_robot": stranded.id, "incident_id": inc.id, **extra},
                    note=f"Tow {stranded.name} to {extra['dropoff'] or 'the nearest track'}" + (" (queued behind current tow)" if waits else ""))
        s.add(m)
        s.flush()
        inc.state = "recovering"
        inc.recovery_mission_id = m.id
        s.commit()
        mission_id = m.id
    sync_publish_dashboard({"t": "incident", "id": incident_id, "state": "recovering", "recovery_mission_id": mission_id})
    return {"mission": mission_id, "started": mission_id in _release_queued_missions()}


# ============================================================================ energy
@celery_app.task(name="arcadia.energy.tick")
def energy_tick() -> dict:
    farm_id = sync_active_farm_id()
    if not farm_id:
        return {"skipped": "no farm"}
    now = time.time()
    dt = min(now - _energy_last["t"], 10.0)
    _energy_last["t"] = now
    with sync_session() as s:
        infra = [{"slug": i.slug, "kind": i.kind, "capacity_kw": i.capacity_kw, "storage_kwh": i.storage_kwh,
                  "stored_kwh": i.stored_kwh, "id": i.id}
                 for i in s.execute(select(Infrastructure).where(Infrastructure.farm_id == farm_id)).scalars().all()]
    fleet = sync_get_fleet()
    readings = energy.tick(infra, fleet, dt, _energy_model)
    sync_publish_dashboard({"t": "energy", "docks": readings})
    if now - _energy_last["persist"] > 10.0 and readings:
        _energy_last["persist"] = now
        by_slug = {i["slug"]: i["id"] for i in infra}
        with sync_session() as s:
            for rd in readings:
                s.add(EnergyLog(time=_now(), infrastructure_id=by_slug[rd["slug"]], generated_kw=rd["generated_kw"],
                                consumed_kw=rd["consumed_kw"], stored_kwh=rd["stored_kwh"], irradiance=rd["irradiance"],
                                wind_ms=rd["wind_ms"]))
                s.execute(update(Infrastructure).where(Infrastructure.id == by_slug[rd["slug"]]).values(stored_kwh=rd["stored_kwh"]))
            s.commit()
    return {"docks": len(readings)}


# ============================================================================ persistence
@celery_app.task(name="arcadia.persist.fleet_snapshot")
def fleet_snapshot() -> dict:
    fleet = sync_get_fleet()
    if not fleet:
        return {"n": 0}
    with sync_session() as s:
        for rid, st in fleet.items():
            vals = {k: st[k] for k in ("status", "battery_pct", "x", "y", "z", "heading", "lat", "lng", "active", "fault")
                    if k in st}
            if "diagnostics" in st:
                vals["diagnostics"] = st["diagnostics"]
            vals["last_seen"] = _now()
            s.execute(update(Robot).where(Robot.id == rid).values(**vals))
        s.commit()
    return {"n": len(fleet)}


@celery_app.task(name="arcadia.persist.retention")
def retention() -> dict:
    from app.core.config import settings
    cutoff = _now() - timedelta(days=settings.telemetry_retention_days)
    with sync_session() as s:
        n = s.execute(delete(Telemetry).where(Telemetry.time < cutoff)).rowcount
        s.execute(delete(EnergyLog).where(EnergyLog.time < cutoff))
        s.commit()
    return {"deleted": n}
