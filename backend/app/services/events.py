"""Domain-event handler: everything the simulation tells us flows through here.

The sim (Webots supervisor + robot controllers, or the headless twin) emits SimEvents. This
module turns them into durable state - mission lifecycle, incidents, fleet status - and hands the
agronomy to the world model (UAV sightings become measurements, work events change the field and
book yields), then fans a compact version out to dashboards.
"""
from __future__ import annotations

import logging
import time
from datetime import datetime, timezone

from sqlalchemy import select, update

from app.core.db import session_scope
from app.models import Incident, Mission, Robot
from app.schemas import Command, SimEvent
from app.services import fleet

log = logging.getLogger("arcadia.events")

FAULT_TITLES = {
    "motor_jam": "Mechanical failure: drive motor jammed",
    "battery_drop": "Electrical fault: battery voltage collapse",
    "network_latency": "Network degradation: telemetry latency spike",
    "sensor_glitch": "Sensor fault: localisation glitch",
    "stuck_terrain": "Terrain entrapment: wheels slipping, unit immobilised",
    "geofence": "Geofence: unit inside a keep-out zone, stopped",
}
TOW_REQUIRED = {"motor_jam", "battery_drop", "stuck_terrain"}


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def handle_event(evt: SimEvent, farm_id: str | None) -> None:
    kind = evt.kind
    try:
        if kind == "section_seen":
            from app.services.world_engine import world
            await world.on_section_seen(evt.payload.get("section") or evt.section or "", evt.robot_id)
            return  # high-rate: the measurement itself is pushed by the world engine
        elif kind in ("seeded", "fertilised", "weeded", "sprayed", "harvested"):
            from app.services.world_engine import world
            res = await world.on_work_event(kind, evt.payload.get("section") or evt.section or "", evt.robot_id, evt.mission_id)
            if res:
                evt.payload.update({"kg": res[0]["kg"], "was": res[0]["was"]})
        elif kind == "mission_started":
            await _mission_status(evt, "running")
        elif kind == "mission_complete":
            await _mission_status(evt, "done")
        elif kind == "mission_failed":
            await _mission_status(evt, "failed")
        elif kind == "fault_detected":
            await _fault_detected(evt, farm_id)
        elif kind == "fault_cleared":
            await _fault_cleared(evt)
        elif kind == "tow_attached":
            await fleet.update_robot(evt.payload.get("target", ""), status="towed")
        elif kind == "tow_complete":
            await _tow_complete(evt)
        elif kind == "tow_released":     # the tow was cut short: the unit stands where the winch let go
            await fleet.update_robot(evt.payload.get("target", ""), status="stranded")
        elif kind == "charging_started":
            await fleet.update_robot(evt.robot_id or "", status="charging")
        elif kind == "charged":
            await fleet.update_robot(evt.robot_id or "", status="idle")
        elif kind == "world_loaded":
            log.info("Simulation loaded world for farm %s (%s)", farm_id, evt.payload)
        elif kind == "robot_power":
            active = bool(evt.payload.get("active", True))
            st = await fleet.update_robot(evt.robot_id or "", active=active, status="idle" if active else "offline")
            if fleet.is_real(st):
                await fleet.remember_real(evt.robot_id or "", active)
            async with session_scope() as s:
                await s.execute(update(Robot).where(Robot.id == evt.robot_id).values(active=active, status="idle" if active else "offline"))
        elif kind == "robot_online":
            await _robot_online(evt)
    except Exception:  # never let one bad event kill the bridge loop
        log.exception("Failed handling event %s", evt.model_dump())
    await fleet.publish_dashboard({"t": "event", "event": evt.model_dump()})


async def woken_for_a_tow(s, robot_id: str) -> bool:
    """A simulated AGV sleeps between tows. One that was woken for a tow that is not finished goes back to sleep
    when its simulator has started again: nothing else would ever switch it off."""
    last = (await s.execute(select(Mission.kind, Mission.status).where(Mission.robot_id == robot_id, Mission.dispatched_at.is_not(None))
                            .order_by(Mission.dispatched_at.desc()).limit(1))).first()
    return last is not None and last.kind == "tow" and last.status != "done"


async def _robot_online(evt: SimEvent) -> None:
    """A controller (re)booted: anything we believed it was doing is gone. Fail in-flight missions,
    close its incidents and reset it to a clean idle state so the dispatcher can use it again."""
    if not evt.robot_id:
        return
    active, real = bool(evt.payload.get("active", True)), bool(evt.payload.get("real"))
    # Where the controller actually is (e.g. a powered-down AGV parked in storage): every later
    # route for this unit is planned from here, so a stale position must never survive a boot.
    pose = {k: float(evt.payload[k]) for k in ("x", "y") if evt.payload.get(k) is not None}
    async with session_scope() as s:
        # A robot does not know whether it should be on: the farm plan says so, and the operator since. We remember.
        known = (await fleet.real_robots()).get(evt.robot_id, {}).get("on") if real else None
        if known is None:
            known = (await s.execute(select(Robot.active).where(Robot.id == evt.robot_id))).scalar_one_or_none()
        if not real and await woken_for_a_tow(s, evt.robot_id):
            active = False
        elif known is not None:
            active = known
        await s.execute(update(Mission).where(Mission.robot_id == evt.robot_id,
                                              Mission.status.in_(("queued", "dispatched", "running")))
                        .values(status="failed", completed_at=_now(), result={"reason": "robot controller restarted"}))
        await s.execute(update(Incident).where(Incident.robot_id == evt.robot_id,
                                               Incident.state.in_(("open", "acknowledged", "recovering")))
                        .values(state="resolved", resolved_at=_now()))
        await s.execute(update(Robot).where(Robot.id == evt.robot_id).values(
            status="idle" if active else "offline", active=active, fault=None, current_mission_id=None,
            battery_pct=float(evt.payload.get("battery_pct", 100.0)), **pose))
    await fleet.update_robot(evt.robot_id, status="idle" if active else "offline", active=active, fault=None,
                             current_mission_id=None, mission_id=None, real=real, last_seen=time.time(),
                             manual_override=real,      # a real robot works by itself only after somebody pressed Auto
                             battery_pct=float(evt.payload.get("battery_pct", 100.0)), **pose)
    if real:        # last: the robot takes orders once the heartbeat repeats its session, and by now the old ones are closed
        await fleet.remember_real(evt.robot_id, active, str(evt.payload.get("session") or ""))
    else:
        await fleet.forget_real(evt.robot_id)
    await fleet.publish_dashboard({"t": "incident_resolved", "robot_id": evt.robot_id})
    log.info("%s %s online (%s)", "REAL robot" if real else "robot", evt.robot_id, evt.payload.get("type"))


async def _mission_status(evt: SimEvent, status: str) -> None:
    if not evt.mission_id:
        return
    # the simulators end an order the operator replaced or stopped as failed, reason "cancelled"
    outcome = "cancelled" if status == "failed" and (evt.payload or {}).get("reason") == "cancelled" else status
    values: dict = {"status": outcome}
    if status == "running":
        values["dispatched_at"] = _now()
    if status in ("done", "failed"):
        values["completed_at"] = _now()
        values["result"] = evt.payload or {}
    async with session_scope() as s:
        # the robot first, then its mission: the order everybody else locks them in
        await s.execute(select(Robot.id).where(Robot.id == evt.robot_id).with_for_update())
        m = await s.get(Mission, evt.mission_id, with_for_update=True)      # None: a robot's own trip to its dock
        withdrawn = m is not None and m.status == "cancelled"
        if withdrawn and status == "failed":
            outcome = values["status"] = "cancelled"
            values["result"] = m.result or values["result"]      # why it was withdrawn, not the robot's answer to that
        if m is not None and not (withdrawn and status == "running"):
            for k, v in values.items():
                setattr(m, k, v)
        if status in ("done", "failed") and evt.robot_id:
            await s.execute(update(Robot).where(Robot.id == evt.robot_id).values(current_mission_id=None))
    if withdrawn and status == "running":      # the order crossed with the operator's cancel: the cancel counts
        await fleet.send_command(Command(kind="cancel", robot_id=evt.robot_id, payload={"mission_id": evt.mission_id}))
        return
    if evt.robot_id:
        if status in ("done", "failed"):
            robot = await fleet.get_robot(evt.robot_id) or {}
            new_status = "idle" if robot.get("status") in (None, "active", "returning", "towing") else robot.get("status")
            await fleet.update_robot(evt.robot_id, current_mission_id=None, status=new_status)
            # A finished tow -> power the Logistics AGV back down to respect the active-robot cap. Not while it has
            # another order (a second tow, an operator's), and not after a tow that was cut short out in the field.
            if status == "done" and evt.payload.get("kind") == "tow" and robot.get("type") == "logistics_agv" and not await _has_orders(evt.robot_id):
                await fleet.send_command(Command(kind="set_active", robot_id=evt.robot_id, payload={"active": False}))
        else:
            await fleet.update_robot(evt.robot_id, current_mission_id=evt.mission_id, status="active")
    await fleet.publish_dashboard({"t": "mission", "id": evt.mission_id, "status": outcome, "robot_id": evt.robot_id,
                                   "result": evt.payload})


async def _fault_detected(evt: SimEvent, farm_id: str | None) -> None:
    if not evt.robot_id:
        return
    fault = evt.payload.get("fault", "unknown")
    requires_tow = bool(evt.payload.get("requires_tow", fault in TOW_REQUIRED))    # a real robot's adapter says so itself
    stops = requires_tow or fault == "geofence"     # other faults degrade the robot, but its mission carries on
    async with session_scope() as s:
        existing = await s.execute(
            select(Incident).where(Incident.robot_id == evt.robot_id, Incident.kind == fault,
                                   Incident.state.in_(("open", "acknowledged", "recovering")))
        )
        inc = existing.scalar_one_or_none()
        if inc is None:
            inc = Incident(
                farm_id=farm_id, robot_id=evt.robot_id, kind=fault,
                severity="ERROR" if requires_tow else "WARN", title=FAULT_TITLES.get(fault, f"Fault: {fault}"),
                detail=evt.payload, requires_tow=requires_tow,
            )
            s.add(inc)
            await s.flush()
        inc_id = inc.id
        await s.execute(update(Robot).where(Robot.id == evt.robot_id).values(
            status="stranded" if requires_tow else "fault", fault=evt.payload,
            current_mission_id=None if stops else Robot.current_mission_id))
        if evt.mission_id and stops:
            await s.execute(update(Mission).where(Mission.id == evt.mission_id, Mission.status.in_(("dispatched", "running")))
                            .values(status="failed", completed_at=_now(), result={"reason": fault}))
    if requires_tow:
        await fleet.update_robot(evt.robot_id, status="stranded", fault=evt.payload, current_mission_id=None)
    else:
        await fleet.update_robot(evt.robot_id, status="fault", fault=evt.payload, **({"current_mission_id": None} if stops else {}))
    await fleet.publish_dashboard({"t": "incident", "id": inc_id, "robot_id": evt.robot_id, "kind": fault,
                                   "requires_tow": requires_tow, "state": "open", "title": FAULT_TITLES.get(fault, fault),
                                   "detail": evt.payload})


async def _fault_cleared(evt: SimEvent) -> None:
    if not evt.robot_id:
        return
    async with session_scope() as s:
        await s.execute(update(Robot).where(Robot.id == evt.robot_id).values(status="idle", fault=None))
        await s.execute(update(Incident).where(Incident.robot_id == evt.robot_id,
                                               Incident.state.in_(("open", "acknowledged", "recovering")))
                        .values(state="resolved", resolved_at=_now()))
    await fleet.update_robot(evt.robot_id, status="idle", fault=None)
    await fleet.publish_dashboard({"t": "incident_resolved", "robot_id": evt.robot_id})


async def _has_orders(robot_id: str) -> bool:
    async with session_scope() as s:
        return (await s.execute(select(Mission.id).where(Mission.robot_id == robot_id,
                                                         Mission.status.in_(("queued", "dispatched", "running"))))).first() is not None


async def _tow_complete(evt: SimEvent) -> None:
    target = evt.payload.get("target")
    if target:
        # Repair at the dock: tell the sim to clear the fault and recharge.
        await fleet.send_command(Command(kind="clear_fault", robot_id=target, payload={"recharge": True}))
        await fleet.update_robot(target, status="charging")
