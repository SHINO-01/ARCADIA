"""BridgeManager: the single point where the backend meets the simulation.

Modes
  ros       - talk to the native ROS 2 stack through rosbridge (ws://host:9090)
  headless  - run the in-process kinematic twin
  auto      - probe rosbridge; use it if reachable, otherwise headless; keep probing and
              hot-swap to ROS when the native stack comes up.

Responsibilities
  * forward Commands published on Redis CH_COMMANDS to the active sim
  * ingest telemetry -> Redis fleet cache + CH_TELEMETRY fan-out + batched Postgres writes
  * ingest events -> services.events
  * ingest /diagnostics_agg -> fleet diagnostics
  * tell the robots every second that we are here (`heartbeat`); a real robot stops when that ends

Real robots (see services.fleet.is_real) are never stood in for: when their link drops, `auto` mode shows
them as lost instead of starting the twin, until they are back or the operator has switched them off.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import datetime, timezone

from sqlalchemy import select, update

from app.bridge.headless_sim import HeadlessTwin
from app.bridge.rosbridge_client import RosBridgeClient
from app.core.config import settings
from app.core.db import session_scope
from app.core.redis import CH_COMMANDS, CH_TELEMETRY, KEY_BRIDGE_STATUS, get_redis
from app.models import Farm, Mission, Telemetry
from app.schemas import Command, SimEvent, TelemetryFrame
from app.services import events, fleet
from app.services.geo import Origin

log = logging.getLogger("arcadia.bridge")

TOPIC_CMD = "/arcadia/command"
TOPIC_TELEMETRY = "/arcadia/telemetry"
TOPIC_EVENT = "/arcadia/event"
TOPIC_DIAG = "/diagnostics_agg"
MSG_CMD = "arcadia_msgs/msg/Command"
MSG_TELEMETRY = "arcadia_msgs/msg/Telemetry"
MSG_EVENT = "arcadia_msgs/msg/Event"
TOPIC_SCAN = "/arcadia/scan"
MSG_SCAN = "arcadia_msgs/msg/Scan"
MSG_DIAG = "diagnostic_msgs/msg/DiagnosticArray"
HEARTBEAT_S = 1.0       # the adapter gives up after link_timeout_s (5 s) without one


class BridgeManager:
    def __init__(self) -> None:
        self.mode = "starting"
        self.ros = RosBridgeClient(settings.rosbridge_url, settings.bridge_reconnect_s)
        self.twin = HeadlessTwin(self._on_telemetry, self._on_event, hz=settings.headless_tick_hz)
        self.farm_id: str | None = None
        self.origin: Origin | None = None
        self.world: dict | None = None
        self._tasks: list[asyncio.Task] = []
        self._buffer: list[dict] = []
        self._last_fleet_push: dict[str, float] = {}
        self._shown_status: dict[str, str] = {}
        self.stats = {"telemetry": 0, "events": 0, "commands": 0, "persisted": 0, "last_telemetry": 0.0}
        self._switching = asyncio.Lock()     # the heartbeat and the rosbridge client both change the mode
        self.towed: dict[str, str] = {}      # unit -> the AGV towing it
        self.ros.on_connect = self._ros_connected
        self.ros.on_disconnect = self._ros_disconnected

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        await self._load_active_farm()
        if settings.bridge_mode == "headless":
            await self._use_headless()
        else:
            reachable = await self.ros.try_connect(timeout=3.0)
            if reachable or settings.bridge_mode == "ros" or await self._real_in_use():
                self.mode = "ros" if reachable else "ros-connecting"
                self.ros.start()
                if not reachable:
                    log.warning("rosbridge unreachable; will keep retrying")
            else:
                await self._use_headless()
                self.ros.start()  # keep probing so we can hot-swap once Webots/ROS come up
        self._tasks = [
            asyncio.create_task(self._command_loop(), name="bridge-commands"),
            asyncio.create_task(self._persist_loop(), name="bridge-persist"),
            asyncio.create_task(self._heartbeat_loop(), name="bridge-heartbeat"),
        ]
        await self._publish_status()

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        await self.ros.stop()
        await self.twin.stop()
        await self._flush()

    async def _use_headless(self) -> None:
        async with self._switching:
            if self.ros.connected:      # it came back while we were waiting
                return
            self.mode = "headless"
            if self.world:
                self.twin.load_world(self.world)
                await self._reconcile_after_twin_reset()
                await self._send_safety()
            self.twin.start()
        log.info("Bridge running in HEADLESS twin mode")

    async def _reconcile_after_twin_reset(self) -> None:
        """The in-memory twin restarts from the world spawn state; bring the durable copies in line:
        reset fleet cache/rows, fail in-flight missions and close incidents that no longer exist."""
        from app.models import Incident, Mission, Robot

        self.towed.clear()
        robots = []
        for r in self.world.get("robots", []):  # type: ignore[union-attr]
            lat, lng = self.origin.to_latlng(r["x"], r["y"]) if self.origin else (None, None)
            robots.append({"id": r["id"], "type": r["type"], "name": r["name"], "status": "idle" if r["active"] else "offline",
                           "active": r["active"], "battery_pct": 100.0, "x": r["x"], "y": r["y"], "z": r["z"], "lat": lat, "lng": lng,
                           "heading": 0.0, "speed": 0.0, "home": r["home"], "spec": r["spec"], "fault": None,
                           "current_mission_id": None, "mission_id": None, "manual_override": False})
        await fleet.set_fleet(robots)
        now = datetime.now(timezone.utc)
        async with session_scope() as s:
            for r in robots:
                await s.execute(update(Robot).where(Robot.id == r["id"]).values(
                    status=r["status"], active=r["active"], battery_pct=100.0, x=r["x"], y=r["y"], z=r["z"], fault=None,
                    current_mission_id=None))
            await s.execute(update(Mission).where(Mission.status.in_(("queued", "dispatched", "running")))
                            .values(status="failed", completed_at=now, result={"reason": "simulation restarted"}))
            await s.execute(update(Incident).where(Incident.state.in_(("open", "acknowledged", "recovering")))
                            .values(state="resolved", resolved_at=now))
        await fleet.publish_dashboard({"t": "incident_resolved", "robot_id": None})
        log.info("Reconciled fleet/missions/incidents after twin reset")

    async def _ros_connected(self) -> None:
        async with self._switching:
            if self.mode == "headless":
                log.info("rosbridge became reachable - hot-swapping from headless twin to ROS 2")
                await self.twin.stop()
                live = await fleet.get_fleet()
                await self._mark_real(live, afresh=True)      # the twin played their part
                await self._end_twin_tows(live)
            self.mode = "ros"
        await self.ros.advertise(TOPIC_CMD, MSG_CMD)
        await self.ros.subscribe(TOPIC_TELEMETRY, MSG_TELEMETRY, self._ros_telemetry, queue_length=10)
        await self.ros.subscribe(TOPIC_EVENT, MSG_EVENT, self._ros_event, queue_length=50)
        await self.ros.subscribe(TOPIC_SCAN, MSG_SCAN, self._ros_scan, throttle_ms=400, queue_length=1)
        await self.ros.subscribe(TOPIC_DIAG, MSG_DIAG, self._ros_diag, throttle_ms=500)
        if self.world:
            await asyncio.sleep(0.5)
            await self._send_world_load()
        await self._publish_status()

    async def _end_twin_tows(self, live: dict[str, dict]) -> None:
        """An AGV woken for a tow in the twin has nothing to do in Webots."""
        from app.models import Robot

        for rid, st in live.items():
            if st.get("active") and st.get("type") == "logistics_agv" and not fleet.is_real(st):
                async with session_scope() as s:
                    if not await events.woken_for_a_tow(s, rid):
                        continue
                    await s.execute(update(Robot).where(Robot.id == rid).values(active=False, status="offline"))
                await fleet.update_robot(rid, active=False, status="offline")

    async def _real_in_use(self) -> list[str]:
        """Real robots that are switched on. Without a farm the fleet cache is empty: then the register alone knows them."""
        live = await fleet.get_fleet()
        known = {rid for rid, r in (await fleet.real_robots()).items() if r["on"] and (rid in live or not live)}
        return sorted(known | {rid for rid, st in live.items() if fleet.is_real(st) and st.get("active")})

    async def _ros_disconnected(self) -> None:
        if settings.bridge_mode == "auto" and not await self._real_in_use():
            log.warning("rosbridge lost - falling back to headless twin")
            await self._use_headless()
        else:
            self.mode = "ros-connecting"
        await self._publish_status()

    # ------------------------------------------------------------------ heartbeat
    async def _heartbeat_loop(self) -> None:
        n = 0
        while True:
            await asyncio.sleep(HEARTBEAT_S)
            n += 1
            try:
                await self._beat(settle=n % 2 == 0)
            except Exception as e:  # noqa: BLE001
                log.warning("heartbeat failed: %s", e)

    async def _beat(self, settle: bool) -> None:
        live = await fleet.get_fleet()
        if self.mode != "headless" and await self._mark_real(live):
            live = await fleet.get_fleet()
        if self.mode == "ros" and self.ros.connected:
            await self.ros.publish(TOPIC_CMD, self._cmd_to_ros(await self._heartbeat(live)))
        real = {rid: st for rid, st in live.items() if fleet.is_real(st)}
        if self.mode == "ros-connecting" and settings.bridge_mode == "auto" and not await self._real_in_use():
            await self._use_headless()      # the operator has switched the real robots off: the twin may play the fleet again
            await self._publish_status()
        elif real:
            await self._watch_real(real, settle=settle)

    async def _heartbeat(self, live: dict[str, dict]) -> Command:
        """What must be true on the robot side right now (see standard_bridge.heed_heartbeat)."""
        origin = {"lat": self.origin.lat, "lng": self.origin.lng} if self.origin else None
        real = await fleet.real_robots()
        return Command(kind="heartbeat", payload={"estop": await fleet.is_estopped(), "origin": origin,
                                                  "real": {rid: r["session"] for rid, r in real.items()},
                                                  "off": sorted({rid for rid, st in live.items() if st.get("active") is False}
                                                                | {rid for rid, r in real.items() if not r["on"]})})

    async def _mark_real(self, live: dict[str, dict], afresh: bool = False) -> bool:
        """Put the mark back on real robots whose fleet entry was rewritten: by the twin, a deleted farm or a new plan.
        `afresh`: have them announce themselves again, which closes whatever the twin had them do."""
        from app.models import Robot

        missing = {rid: r for rid, r in (await fleet.real_robots()).items() if rid in live and not fleet.is_real(live[rid])}
        for rid, r in missing.items():
            if afresh:
                await fleet.remember_real(rid, r["on"], "")
            fields = {"active": r["on"], "status": "idle" if r["on"] else "offline"}
            await fleet.update_robot(rid, real=True, manual_override=True, **fields)
            async with session_scope() as s:
                await s.execute(update(Robot).where(Robot.id == rid).values(**fields))
        return bool(missing)

    async def stand_down_real(self, reason: str) -> None:
        """The ground under their routes changes: real robots stop, and their orders end."""
        ids = [] if self.mode == "headless" else list(await fleet.real_robots())
        if not ids:
            return
        async with session_scope() as s:
            await s.execute(update(Mission).where(Mission.robot_id.in_(ids), Mission.status.in_(("queued", "dispatched", "running")))
                            .values(status="cancelled", completed_at=datetime.now(timezone.utc), result={"reason": reason}))
        for rid in ids:
            await self.dispatch_command(Command(kind="cancel", robot_id=rid))

    async def _watch_real(self, real: dict[str, dict], settle: bool) -> None:
        for rid, st in real.items():
            if fleet.is_silent(st, fleet.OFFLINE_S) and st.get("status") != "offline":
                log.warning("%s: nothing heard for %.0f s", rid, fleet.OFFLINE_S)
                self._shown_status.pop(rid, None)
                await fleet.update_robot(rid, status="offline", speed=0.0)
        doing = {st["mission_id"]: rid for rid, st in real.items() if st.get("mission_id") and not fleet.is_silent(st)}
        if settle and doing and self.mode == "ros":     # a Stop that got lost on the way: the robot still follows an order that has ended here
            async with session_scope() as s:
                ended = (await s.execute(select(Mission.id).where(Mission.id.in_(doing), Mission.status.in_(("cancelled", "failed"))))).scalars().all()
            for mid in ended:
                await self.dispatch_command(Command(kind="cancel", robot_id=doing[mid], payload={"mission_id": mid}))

    async def _publish_status(self) -> None:
        st = {"mode": self.mode, "ros_connected": self.ros.connected, "farm_id": self.farm_id, "t": time.time(), **self.stats}
        await get_redis().set(KEY_BRIDGE_STATUS, json.dumps(st))
        await fleet.publish_dashboard({"t": "bridge", **st})

    def status(self) -> dict:
        return {"mode": self.mode, "ros_connected": self.ros.connected, "rosbridge_url": settings.rosbridge_url,
                "farm_id": self.farm_id, **self.stats}

    # ------------------------------------------------------------------ world
    async def _load_active_farm(self) -> None:
        """Restore the live farm. Redis is the hot cache; the database is the source of truth, so a
        Redis restart (or `docker compose down`) must not lose the active twin."""
        from app.models import Robot

        fid = await fleet.get_active_farm_id()
        async with session_scope() as s:
            farm = None
            if fid:
                farm = (await s.execute(select(Farm).where(Farm.id == fid))).scalar_one_or_none()
            if farm is None:
                farm = (await s.execute(select(Farm).where(Farm.status == "active").order_by(Farm.updated_at.desc()))).scalars().first()
                if farm is not None:
                    log.info("Restoring active farm %s from the database (Redis had no active farm)", farm.id)
                    await fleet.set_active_farm_id(farm.id)
                    robots = (await s.execute(select(Robot).where(Robot.farm_id == farm.id))).scalars().all()
                    if robots and not await fleet.get_fleet():
                        await fleet.set_fleet([{"id": r.id, "type": r.type, "name": r.name, "status": r.status, "active": r.active,
                                                "battery_pct": r.battery_pct, "x": r.x, "y": r.y, "z": r.z, "lat": r.lat, "lng": r.lng,
                                                "heading": r.heading, "speed": 0.0, "home": r.home_dock} for r in robots])
        if farm and farm.world_config:
            self._set_world(farm)

    def _set_world(self, farm: Farm) -> None:
        self.farm_id = farm.id
        self.world = farm.world_config
        self.origin = Origin(farm.centroid_lat, farm.centroid_lng)

    async def activate_farm(self, farm: Farm, robots: list[dict]) -> None:
        await self.stand_down_real("the farm was changed")
        self._set_world(farm)
        await fleet.set_active_farm_id(farm.id)
        async with self._switching:     # rosbridge may come up meanwhile: the twin must not start next to it
            headless = self.mode == "headless"
            await self._place_fleet(robots, {} if headless else await fleet.real_robots())
            if headless:
                await self.twin.stop()      # nothing moves (or breaks down) until everything is in line again
                self.twin.load_world(self.world)  # type: ignore[arg-type]
                await self._reconcile_after_twin_reset()    # every robot starts afresh: so do its missions and incidents
                await self._send_safety()
                self.twin.start()
        if headless:
            await self._on_event(SimEvent(kind="world_loaded", payload={"source": "twin", "sections": len(self.world.get("sections") or [])}))
        elif self.ros.connected:
            await self._send_world_load()
        await self._publish_status()

    async def _place_fleet(self, robots: list[dict], real: dict[str, dict]) -> None:
        from app.models import Robot

        before = await fleet.get_fleet()
        for r in robots:        # the machines stay what they are on another farm, and one that was off stays off
            if r["id"] in real:
                on = bool(r["active"] and real[r["id"]]["on"])
                r.update(real=True, manual_override=True, active=on, status="idle" if on else "offline", last_seen=before.get(r["id"], {}).get("last_seen"))
                await fleet.remember_real(r["id"], on, "")      # it announces itself again, and with it a fault whose incident was closed
                async with session_scope() as s:
                    await s.execute(update(Robot).where(Robot.id == r["id"]).values(active=on, status=r["status"]))
        await fleet.set_fleet(robots)

    async def _send_safety(self) -> None:
        """The zones, and an emergency stop that is still engaged: a simulator or robot that has just come up knows neither."""
        if not self.farm_id:
            return
        from app.services.zones import restore
        await self.dispatch_command(Command(kind="zones", payload={"farm_id": self.farm_id, "zones": await restore(self.farm_id)}))
        if await fleet.is_estopped():
            await self.dispatch_command(Command(kind="estop", payload={"by": "still engaged"}))

    async def _send_world_load(self) -> None:
        cmd = Command(kind="world_load", payload={"farm_id": self.farm_id, "world": self.world})
        await self.ros.publish(TOPIC_CMD, self._cmd_to_ros(cmd))
        await self._send_safety()
        await self._send_power()

    async def _send_power(self, robot_id: str | None = None) -> None:
        """Tell simulated robots whether they are on: the operator may have changed what the farm plan says.
        `repeat`: no order of somebody's, so one that is at work carries on and reports its own state instead
        (Webots may have run on while the twin had taken over). Real robots learn it from the heartbeat."""
        for rid, st in (await fleet.get_fleet()).items():
            if robot_id in (None, rid) and not fleet.is_real(st) and st.get("active") is not None:
                await self.dispatch_command(Command(kind="set_active", robot_id=rid, payload={"active": bool(st["active"]), "repeat": True}))

    # ------------------------------------------------------------------ commands
    async def _command_loop(self) -> None:
        r = get_redis()
        while True:
            try:
                async with r.pubsub() as ps:
                    await ps.subscribe(CH_COMMANDS)
                    async for msg in ps.listen():
                        if msg.get("type") != "message":
                            continue
                        try:
                            cmd = Command.model_validate_json(msg["data"])
                        except Exception:  # noqa: BLE001
                            log.warning("bad command payload: %s", msg["data"][:200])
                            continue
                        await self.dispatch_command(cmd)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.warning("command loop error: %s; restarting", e)
                await asyncio.sleep(1.0)

    async def dispatch_command(self, cmd: Command) -> bool:
        self.stats["commands"] += 1
        if self.mode == "ros" and self.ros.connected:
            return await self.ros.publish(TOPIC_CMD, self._cmd_to_ros(cmd))
        if self.mode == "headless":
            await self.twin.handle_command(cmd)
            return True
        log.warning("command %s dropped: bridge not connected", cmd.kind)
        return False

    @staticmethod
    def _cmd_to_ros(cmd: Command) -> dict:
        return {"command_id": cmd.command_id or "", "robot_id": cmd.robot_id or "", "kind": cmd.kind,
                "payload_json": json.dumps(cmd.payload, separators=(",", ":"))}

    # ------------------------------------------------------------------ ROS ingress
    async def _ros_scan(self, msg: dict) -> None:
        """A thinned LiDAR scan (robot frame) straight to the dashboards; never persisted."""
        xyz = msg.get("xyz") or []
        if not msg.get("robot_id") or len(xyz) < 3:
            return
        await fleet.publish_dashboard({"t": "scan", "robot_id": msg["robot_id"], "xyz": [round(float(v), 2) for v in xyz[:1800]],
                                       "range": float(msg.get("range_max") or 0.0), "n": int(msg.get("source_points") or 0)})

    async def _ros_telemetry(self, msg: dict) -> None:
        try:
            frame = TelemetryFrame(
                robot_id=msg["robot_id"], type=msg.get("type") or None, status=msg.get("status") or "idle",
                x=msg["x"], y=msg["y"], z=msg.get("z", 0.0), heading=msg.get("heading", 0.0), speed=msg.get("speed", 0.0),
                battery_pct=msg.get("battery_pct", 0.0), battery_v=msg.get("battery_v", 0.0),
                motor_temp_c=msg.get("motor_temp_c", 0.0), cpu_load=msg.get("cpu_load", 0.0),
                mission_id=msg.get("mission_id") or None, stamp=_stamp(msg.get("stamp")), latency_ms=msg.get("latency_ms", 0.0),
            )
        except Exception as e:  # noqa: BLE001
            log.debug("bad telemetry: %s", e)
            return
        await self._on_telemetry(frame)

    async def _ros_event(self, msg: dict) -> None:
        if msg.get("kind") == "world_request":      # Webots came up after the farm was sent
            if self.world:
                await self._send_world_load()
            return
        try:
            payload = json.loads(msg.get("payload_json") or "{}")
        except json.JSONDecodeError:
            payload = {}
        evt = SimEvent(kind=msg.get("kind", "unknown"), robot_id=msg.get("robot_id") or None, section=msg.get("section") or None,
                       mission_id=msg.get("mission_id") or None, severity=msg.get("severity") or "INFO", payload=payload,
                       stamp=_stamp(msg.get("stamp")))
        await self._on_event(evt)

    async def _ros_diag(self, msg: dict) -> None:
        """diagnostic_aggregator output: /arcadia/<robot>/... -> per-robot OK|WARN|ERROR."""
        levels = {0: "OK", 1: "WARN", 2: "ERROR", 3: "STALE"}
        per_robot: dict[str, dict] = {}
        for st in msg.get("status", []):
            name = st.get("name", "")
            parts = [p for p in name.split("/") if p]
            if len(parts) < 2 or parts[0].lower() != "arcadia":
                continue
            robot = parts[1]
            entry = per_robot.setdefault(robot, {"level": "OK", "items": {}, "message": ""})
            lvl = levels.get(int(st.get("level", 0)) if isinstance(st.get("level"), (int, str, bytes)) else 0, "OK")
            if len(parts) == 2:
                entry["level"] = lvl
                entry["message"] = st.get("message", "")
            else:
                entry["items"][parts[-1]] = {"level": lvl, "message": st.get("message", ""),
                                             "values": {kv["key"]: kv["value"] for kv in st.get("values", [])}}
        for robot, diag in per_robot.items():
            await fleet.update_robot(robot, diagnostics=diag, broadcast=False)
        if per_robot:
            await fleet.publish_dashboard({"t": "diagnostics", "robots": per_robot})

    # ------------------------------------------------------------------ common ingress
    async def _on_telemetry(self, frame: TelemetryFrame) -> None:
        self.stats["telemetry"] += 1
        self.stats["last_telemetry"] = time.time()
        if self.origin is not None:
            frame.lat, frame.lng = self.origin.to_latlng(frame.x, frame.y)
            frame.lat, frame.lng = round(frame.lat, 7), round(frame.lng, 7)
        data = frame.model_dump()
        data["t"] = "telemetry"
        r = get_redis()
        await r.publish(CH_TELEMETRY, json.dumps(data, separators=(",", ":")))
        # fleet cache: at most ~2 Hz per robot to keep Redis + dashboards light
        now = time.time()
        if now - self._last_fleet_push.get(frame.robot_id, 0.0) > 0.5:
            self._last_fleet_push[frame.robot_id] = now
            status = frame.status
            # A towed robot does not know it is being towed: keep the backend's "towed" status until
            # the tow completes (tow_complete -> clear_fault resets it).
            if status in ("stranded", "fault") and frame.robot_id in self.towed:
                status = "towed"
            changed = self._shown_status.get(frame.robot_id) != status      # the dashboards' cards follow these messages
            self._shown_status[frame.robot_id] = status
            await fleet.update_robot(frame.robot_id, broadcast=changed, x=frame.x, y=frame.y, z=frame.z, lat=frame.lat,
                                     lng=frame.lng, heading=frame.heading, speed=frame.speed, battery_pct=frame.battery_pct,
                                     status=status, type=frame.type, latency_ms=frame.latency_ms,
                                     mission_id=frame.mission_id, last_seen=now)
        self._buffer.append(data)
        if len(self._buffer) >= settings.telemetry_persist_batch:
            await self._flush()

    async def _on_event(self, evt: SimEvent) -> None:
        self.stats["events"] += 1
        if evt.kind == "tow_attached" and evt.payload.get("target"):
            self.towed[evt.payload["target"]] = evt.robot_id or ""
        elif evt.kind in ("tow_complete", "tow_released", "fault_cleared", "robot_online"):
            self.towed.pop(evt.payload.get("target") or evt.robot_id or "", None)
            if evt.kind == "robot_online":      # an AGV that restarted has let go of its unit
                self.towed = {unit: agv for unit, agv in self.towed.items() if agv != evt.robot_id}
        await events.handle_event(evt, self.farm_id)
        if evt.kind == "robot_online" and self.mode == "ros":
            await self._send_safety()
            await self._send_power(evt.robot_id)

    async def _persist_loop(self) -> None:
        last_status = 0.0
        while True:
            await asyncio.sleep(settings.telemetry_persist_interval_s)
            try:
                await self._flush()
            except Exception as e:  # noqa: BLE001
                log.warning("telemetry persist failed: %s", e)
            if time.time() - last_status > 10.0:  # keep dashboard headers honest across reconnects
                last_status = time.time()
                try:
                    await self._publish_status()
                except Exception as e:  # noqa: BLE001
                    log.debug("status publish failed: %s", e)

    async def _flush(self) -> None:
        if not self._buffer:
            return
        batch, self._buffer = self._buffer, []
        rows = [Telemetry(time=datetime.fromtimestamp(d.get("stamp") or time.time(), tz=timezone.utc), robot_id=d["robot_id"],
                          lat=d.get("lat"), lng=d.get("lng"), x=d["x"], y=d["y"], z=d["z"], heading=d["heading"],
                          speed=d["speed"], battery_pct=d["battery_pct"], battery_v=d["battery_v"],
                          motor_temp_c=d["motor_temp_c"], cpu_load=d["cpu_load"], status=d.get("status"))
                for d in batch]
        # de-duplicate identical (time, robot) PKs from bursts
        seen: set[tuple] = set()
        uniq = []
        for row in rows:
            key = (row.time, row.robot_id)
            if key in seen:
                continue
            seen.add(key)
            uniq.append(row)
        async with session_scope() as s:
            s.add_all(uniq)
        self.stats["persisted"] += len(uniq)


def _stamp(v) -> float | None:
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, dict):  # builtin_interfaces/Time
        return float(v.get("sec", 0)) + float(v.get("nanosec", 0)) / 1e9
    return None


bridge = BridgeManager()
