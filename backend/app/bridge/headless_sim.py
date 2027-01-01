"""Headless digital twin: a lightweight kinematic fleet simulator.

When the native ROS 2 / Webots stack is not running (e.g. developing the dashboard on a
laptop, CI, or the hardware is busy), the BridgeManager falls back to this module so the
entire platform still behaves end-to-end. It speaks the *same* wire protocol as the Webots
stack (TelemetryFrame / SimEvent / Command) so nothing downstream knows the difference.

Crop ground truth lives in the backend's agronomic world model (app.services.world_engine), as it
does for the Webots stack: this twin only moves robots, decides when the scout UAV has a section in
view (`section_seen`) and reports field work (seeded/fertilised/weeded/sprayed/harvested).
"""
from __future__ import annotations

import asyncio
import logging
import math
import random
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from app.schemas import Command, SimEvent, TelemetryFrame

log = logging.getLogger("arcadia.twin")

TelemetrySink = Callable[[TelemetryFrame], Awaitable[None]]
EventSink = Callable[[SimEvent], Awaitable[None]]

TIME_COMPRESSION = 12.0  # battery minutes pass 12x faster than wall-clock so energy matters in a demo
WORK_SPEED = 0.5  # m/s while a tool is engaged on a work pass
WORK_KINDS = ("seed", "fertilise", "weed", "spray", "harvest")
WORK_EVENT = {"seed": "seeded", "fertilise": "fertilised", "weed": "weeded", "spray": "sprayed", "harvest": "harvested"}
SEEN_COOLDOWN_S = 20.0
BROADCAST = ("field_state", "weather", "set_irradiance", "set_view", "world_load", "zones", "estop", "estop_release")


@dataclass
class Section:
    """Geometry of one bed section (the world model owns its agronomic state)."""
    id: str
    bed: str
    crop: str
    x: float
    y: float
    length: float
    width: float
    seen_t: float = -1e9


@dataclass
class Fault:
    kind: str
    params: dict
    t0: float


@dataclass
class RobotSim:
    id: str
    type: str
    x: float
    y: float
    z: float
    home: str
    spec: dict
    active: bool = True
    leaving: set = field(default_factory=set)     # keep-out zones it was reset in: it may drive out of them
    heading: float = 0.0
    speed: float = 0.0
    battery_pct: float = 100.0
    status: str = "idle"
    mission: dict | None = None
    wp_i: int = 0
    work_until: float = 0.0
    fault: Fault | None = None
    towing: str | None = None
    tow_phase: int = 0
    motor_temp: float = 34.0
    cpu: float = 0.18
    odometer: float = 0.0
    latency_ms: float = 0.0
    visited: set = field(default_factory=set)

    @property
    def is_uav(self) -> bool:
        return self.type == "scout_uav"


TOW_GAP = 2.6      # metres between the centres of the tow vehicle and its unit (the same in the Webots supervisor)


class HeadlessTwin:
    def __init__(self, on_telemetry: TelemetrySink, on_event: EventSink, hz: float = 10.0, telemetry_hz: float = 5.0):
        self.on_telemetry = on_telemetry
        self.on_event = on_event
        self.dt = 1.0 / hz
        self.telemetry_every = max(1, int(round(hz / telemetry_hz)))
        self.world: dict | None = None
        self.sections: dict[str, Section] = {}
        self.hazards: list[dict] = []
        self.net = None
        self.infra: dict[str, dict] = {}
        self.robots: dict[str, RobotSim] = {}
        self.rng = random.Random(7)
        self._task: asyncio.Task | None = None
        self._tick = 0
        self._paused = False
        self.sim_time = 0.0
        self.speed_factor = 1.0
        self.estop = False
        self.zones: list[dict] = []

    # ------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._loop(), name="headless-twin")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    def load_world(self, world: dict) -> None:
        self.world = world
        self.rng = random.Random(world.get("farm", {}).get("seed", 7))
        self.sections = {c["id"]: Section(id=c["id"], bed=c.get("bed", ""), crop=c["crop"], x=c["x"], y=c["y"],
                                          length=c.get("length", 10.0), width=c.get("width", 4.0)) for c in world.get("sections", [])}
        self.wet_tracks = False
        self.hazards = list(world.get("hazards", []))
        self._plan_net()
        self.infra = {i["id"]: i for i in world["infrastructure"]}
        self.robots = {
            r["id"]: RobotSim(id=r["id"], type=r["type"], x=r["x"], y=r["y"], z=r["z"], home=r["home"],
                              spec=r["spec"], active=r.get("active", True),
                              status="idle" if r.get("active", True) else "offline")
            for r in world["robots"]
        }
        self.sim_time = 0.0
        log.info("Headless twin loaded world: %d sections, %d hazards, %d robots", len(self.sections), len(self.hazards),
                 len(self.robots))

    def _plan_net(self) -> None:
        """The tracks a robot may use when it finds its own way: without the stretches in a keep-out zone."""
        from app.services.dispatcher import _network_without
        from app.services.zones import keepout_polygons
        tracks = (self.world or {}).get("tracks")
        self.net = _network_without(tracks, keepout_polygons(self.zones)) if tracks else None

    # ------------------------------------------------------------- commands
    async def handle_command(self, cmd: Command) -> None:
        if cmd.kind == "world_load":
            if cmd.payload.get("world"):
                self.load_world(cmd.payload["world"])
                await self.on_event(SimEvent(kind="world_loaded", payload={"sections": len(self.sections), "source": "twin"}))
            return
        if cmd.kind == "pause":
            self._paused = True
            return
        if cmd.kind == "resume":
            self._paused = False
            return
        if cmd.kind == "set_speed":
            self.speed_factor = float(cmd.payload.get("factor", 1.0))
            return
        if cmd.kind == "weather":
            self.wet_tracks = bool(cmd.payload.get("wet_tracks", False))
            return
        if cmd.kind == "zones":
            from shapely.ops import unary_union

            from app.services.zones import outline
            self.zones = [{**z, "poly": unary_union(outline(z["xy"]))} for z in cmd.payload.get("zones", []) if outline(z.get("xy", []))]
            self._plan_net()
            for rb in self.robots.values():
                own = str((rb.mission or {}).get("mission_id", "")).startswith("rth-")
                if await self._heed_zones(rb) and own and (way := self._dock_route(rb)):   # on its low-battery trip home: go round
                    await self._start_mission(rb, {"mission_id": f"rth-{rb.id}-{int(self.sim_time)}", "kind": "charge", "waypoints": way})
            return
        if cmd.kind == "estop":
            self.estop = True
            for rb in self.robots.values():
                if rb.mission is not None:
                    await self._end_mission(rb, ok=False, reason="emergency stop")
                rb.speed = 0.0
                if rb.active and rb.status in ("idle", "active", "returning", "towing"):
                    rb.status = "estop"
            log.warning("EMERGENCY STOP engaged by %s", cmd.payload.get("by", "?"))
            return
        if cmd.kind == "estop_release":
            self.estop = False
            for rb in self.robots.values():
                if rb.status == "estop":
                    rb.status = "idle"
            log.info("emergency stop released by %s", cmd.payload.get("by", "?"))
            return
        if cmd.kind in BROADCAST and not cmd.robot_id:
            return
        r = self.robots.get(cmd.robot_id or "")
        if r is None:
            log.warning("command for unknown robot %s", cmd.robot_id)
            return
        if cmd.kind == "mission":
            await self._start_mission(r, cmd.payload)
        elif cmd.kind == "cancel":
            meant = cmd.payload.get("mission_id")
            if meant and r.mission and r.mission.get("mission_id") != meant:
                return      # that one is not running here; what is running goes on
            await self._end_mission(r, ok=False, reason="cancelled")
        elif cmd.kind == "return_home":
            if way := self._dock_route(r):
                await self._start_mission(r, {"mission_id": cmd.payload.get("mission_id"), "kind": "charge", "waypoints": way})
        elif cmd.kind == "chaos":
            await self._inject(r, cmd.payload)
        elif cmd.kind == "clear_fault":
            await self._clear_fault(r, recharge=cmd.payload.get("recharge", False))
        elif cmd.kind == "set_active":
            r.active = bool(cmd.payload.get("active", True))
            r.status = "idle" if r.active else "offline"
            if not r.active:
                await self._end_mission(r, ok=False, reason="powered down")
                r.status = "offline"
                home = self.infra.get(r.home)
                if home:
                    r.x, r.y = home["x"], home["y"]
            await self.on_event(SimEvent(kind="robot_power", robot_id=r.id, payload={"active": r.active}))
        elif cmd.kind == "tow":
            await self._start_mission(r, {**cmd.payload, "kind": "tow"})

    def _dock_route(self, r: RobotSim) -> list[dict]:
        """Way to the nearest dock: ground units over the tracks, the UAV straight. Empty when keep-out
        zones close every way (mirrors the controllers)."""
        docks = [{"x": i["x"], "y": i["y"], "z": 0.0} for i in self.infra.values() if str(i.get("kind", "")).endswith("dock")] or [self._home_wp(r)]
        if r.is_uav:
            from app.services.zones import inside_keepout
            docks = [d for d in docks if not inside_keepout(self.zones, d["x"], d["y"])]
        if r.is_uav or self.net is None:
            return sorted(docks, key=lambda d: math.hypot(d["x"] - r.x, d["y"] - r.y))[:1]
        best, shortest = [], math.inf
        for d in docks:
            pts, length = self.net.route(r.x, r.y, d["x"], d["y"])
            if pts and length < shortest and math.dist(pts[-1], (d["x"], d["y"])) <= self.net.full.snap(d["x"], d["y"])[2] + 1.5:
                best, shortest = [{"x": x, "y": y, "z": 0.0} for x, y in pts[1:]] or [d], length
        return best

    def _join_tracks(self, r: RobotSim, m: dict) -> dict | None:
        """Ground units never cut across beds to reach a mission's first waypoint: if it is not right
        here, prepend an on-track route from where the unit actually is (mirrors the controllers).
        None when keep-out zones leave no way there."""
        wps = list(m.get("waypoints") or [])
        if not wps or self.net is None or math.hypot(wps[0]["x"] - r.x, wps[0]["y"] - r.y) < 1.5:
            return m
        pts, _ = self.net.route(r.x, r.y, wps[0]["x"], wps[0]["y"])
        if not pts:
            return None
        lead = [{"x": x, "y": y, "z": 0.0} for x, y in pts[:-1]]
        if not lead:
            return m
        m = {**m, "waypoints": lead + wps}
        for k in ("pass_from", "pickup_index", "loop_from"):
            if k in m:
                m[k] = int(m[k]) + len(lead)
        return m

    def _home_wp(self, r: RobotSim) -> dict:
        home = self.infra.get(r.home) or next(iter(self.infra.values()))
        return {"x": home["x"], "y": home["y"], "z": 0.0}

    async def _heed_zones(self, r: RobotSim) -> bool:
        """End a ground mission whose way ahead runs through a keep-out, before the robot gets there."""
        if r.mission is None or r.is_uav:
            return False
        from shapely.geometry import LineString, Point
        here, wps = Point(r.x, r.y), r.mission.get("waypoints") or []
        ahead = wps[r.wp_i:] + (wps[int(r.mission.get("loop_from", 0)):] if r.mission.get("loop") else [])
        way = LineString([(r.x, r.y), *((w["x"], w["y"]) for w in ahead)]) if ahead else here
        if not any(z["kind"] == "keepout" and way.intersects(z["poly"]) and not z["poly"].covers(here) for z in self.zones):
            return False
        await self._end_mission(r, ok=False, reason="a keep-out zone lies on the way")
        return True

    async def _start_mission(self, r: RobotSim, m: dict) -> None:
        joined = m if r.is_uav else self._join_tracks(r, m)
        if not r.active or r.fault is not None or joined is None:
            why = "no track route to the first waypoint" if joined is None else "robot unavailable"
            await self.on_event(SimEvent(kind="mission_failed", robot_id=r.id, mission_id=m.get("mission_id"),
                                         severity="WARN", payload={"reason": why, "kind": m.get("kind")}))
            return
        m = joined
        await self._let_go(r)
        r.mission = m
        r.wp_i = 0
        r.work_until = 0.0
        r.visited = set()
        r.tow_phase = 0
        r.status = "towing" if m.get("kind") == "tow" else "returning" if m.get("kind") == "charge" else "active"
        if m.get("kind") == "tow":
            target = self.robots.get(m.get("target_robot", ""))
            if target is None:
                await self._end_mission(r, ok=False, reason="tow target missing")
                return
            if not m.get("waypoints"):
                m["waypoints"] = [{"x": target.x, "y": target.y, "z": 0.0}, self._home_wp(target)]
                m["pickup_index"] = 0
            m.setdefault("pickup_index", 0)
        await self.on_event(SimEvent(kind="mission_started", robot_id=r.id, mission_id=m.get("mission_id"),
                                     payload={"kind": m.get("kind")}))
        await self._heed_zones(r)       # planned just before a zone was drawn

    async def _let_go(self, r: RobotSim) -> None:
        """A tow cut short leaves its unit where it is."""
        target, r.towing, r.tow_phase = r.towing, None, 0
        if target:
            await self.on_event(SimEvent(kind="tow_released", robot_id=r.id, severity="WARN", payload={"target": target}))

    async def _end_mission(self, r: RobotSim, ok: bool, reason: str = "", extra: dict | None = None) -> None:
        m = r.mission
        r.mission = None
        await self._let_go(r)       # a finished tow has already put its unit down
        if r.status not in ("fault", "stranded", "offline", "charging"):
            r.status = "idle"
        if m is None:
            return
        payload = {"kind": m.get("kind"), "reason": reason, **(extra or {})}
        await self.on_event(SimEvent(kind="mission_complete" if ok else "mission_failed", robot_id=r.id,
                                     mission_id=m.get("mission_id"), severity="INFO" if ok else "WARN", payload=payload))

    async def _inject(self, r: RobotSim, p: dict) -> None:
        kind = p.get("fault", "motor_jam")
        r.fault = Fault(kind=kind, params=p.get("params", {}), t0=self.sim_time)
        detail = {"fault": kind, "params": r.fault.params, "x": r.x, "y": r.y, "battery_pct": r.battery_pct}
        if kind == "motor_jam":
            r.status = "stranded"
            r.speed = 0.0
            r.motor_temp = 92.0
            detail["motor_temp_c"] = r.motor_temp
        elif kind == "battery_drop":
            r.battery_pct = min(r.battery_pct, float(r.fault.params.get("level_pct", 4.0)))
            r.status = "stranded"
            r.speed = 0.0
            detail["battery_pct"] = r.battery_pct
        elif kind == "network_latency":
            r.latency_ms = float(r.fault.params.get("latency_ms", 1800.0))
            r.status = "fault"
            detail["latency_ms"] = r.latency_ms
        elif kind == "stuck_terrain":
            r.status = "stranded"
            r.speed = 0.0
            r.motor_temp = 70.0
        elif kind == "sensor_glitch":
            r.status = "fault"
        elif kind == "geofence":
            r.status = "fault"
            r.speed = 0.0
        mission_id = r.mission.get("mission_id") if r.mission else None
        if kind in ("motor_jam", "battery_drop", "stuck_terrain", "geofence"):
            r.mission = None
            await self._let_go(r)
        await self.on_event(SimEvent(kind="fault_detected", robot_id=r.id, mission_id=mission_id, severity="ERROR",
                                     payload=detail))

    async def _clear_fault(self, r: RobotSim, recharge: bool) -> None:
        if r.fault is not None and r.fault.kind == "geofence":
            from shapely.geometry import Point
            r.leaving = {z["id"] for z in self.zones if z["kind"] == "keepout" and z["poly"].covers(Point(r.x, r.y))}
        r.fault = None
        r.latency_ms = 0.0
        r.motor_temp = 40.0
        if recharge:
            r.status = "charging"
            # Serviced where it was delivered (repair station / dock pad); only units recovered
            # somewhere else are parked at their home dock - mirrors the Webots supervisor.
            if not any((i["x"] - r.x) ** 2 + (i["y"] - r.y) ** 2 < 64.0 for i in self.infra.values()):
                home = self.infra.get(r.home)
                if home:
                    r.x, r.y = home["x"], home["y"]
            await self.on_event(SimEvent(kind="charging_started", robot_id=r.id))
        else:
            r.status = "idle"
        await self.on_event(SimEvent(kind="fault_cleared", robot_id=r.id, payload={"recharged": recharge}))

    # ------------------------------------------------------------- physics-lite loop
    async def _loop(self) -> None:
        last = time.monotonic()
        while True:
            now = time.monotonic()
            real_dt = now - last
            last = now
            try:
                if self.world and not self._paused:
                    dt = min(real_dt, 0.25) * self.speed_factor
                    self.sim_time += dt
                    for r in self.robots.values():
                        if r.active:
                            await self._step_robot(r, dt)
                    self._tick += 1
                    if self._tick % self.telemetry_every == 0:
                        for r in self.robots.values():  # parked units report too: routes start from real poses
                            if r.active or self._tick % (self.telemetry_every * 5) == 0:
                                await self.on_telemetry(self._frame(r))
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad tick must not stop the fleet (and must be seen)
                log.exception("headless twin tick failed")
                await asyncio.sleep(1.0)
            await asyncio.sleep(self.dt)

    async def _step_robot(self, r: RobotSim, dt: float) -> None:
        spec = r.spec
        idle_w = 25.0 if r.is_uav else 60.0
        wh = spec.get("battery_wh", 1000)
        if r.status == "charging":
            r.battery_pct = min(100.0, r.battery_pct + dt * (100.0 / 45.0))  # full charge in 45 s sim
            r.speed = 0.0
            if r.battery_pct >= 99.5:
                r.status = "idle"
                await self.on_event(SimEvent(kind="charged", robot_id=r.id, payload={"battery_pct": 100.0}))
            return
        if r.fault and r.fault.kind in ("motor_jam", "battery_drop", "stuck_terrain", "geofence"):
            r.speed = 0.0
            return
        if self.estop:
            r.speed = 0.0
            return
        if not r.is_uav and r.fault is None:  # keep-out: a ground robot inside one stops with a geofence fault
            from shapely.geometry import Point
            here = Point(r.x, r.y)
            inside = [z for z in self.zones if z["kind"] == "keepout" and z["poly"].covers(here)]
            r.leaving &= {z["id"] for z in inside}
            for z in inside:
                if z["id"] not in r.leaving:
                    await self._inject(r, {"fault": "geofence", "params": {"zone": z.get("name") or z["id"]}, "source": "geofence"})
                    return
        if r.mission is None:
            r.speed = 0.0
            r.battery_pct = max(0.0, r.battery_pct - dt * idle_w / wh * 100 / 3600 * TIME_COMPRESSION)  # trickle drain
            if not r.is_uav or spec.get("solar_skin_w", 0) == 0:
                return
            r.battery_pct = min(100.0, r.battery_pct + dt * spec["solar_skin_w"] / wh * 100 / 3600 * TIME_COMPRESSION)  # solar skin
            return

        m = r.mission
        if r.battery_pct < 22.0 and m.get("kind") not in ("charge", "tow") and r.status != "returning" and (way := self._dock_route(r)):
            mid = m.get("mission_id")
            r.mission = None
            await self.on_event(SimEvent(kind="mission_failed", robot_id=r.id, mission_id=mid, severity="WARN",
                                         payload={"reason": "low battery - returning to dock", "kind": m.get("kind")}))
            await self._start_mission(r, {"mission_id": f"rth-{r.id}-{int(self.sim_time)}", "kind": "charge", "waypoints": way})
            return
        wps = m.get("waypoints") or []
        if r.work_until > self.sim_time:
            r.speed = 0.0
            r.cpu = 0.55
            return
        if r.wp_i >= len(wps):
            await self._complete(r)
            return
        wp = wps[r.wp_i]
        tx, ty, tz = wp["x"], wp["y"], wp.get("z", 0.0)
        dx, dy = tx - r.x, ty - r.y
        dist = math.hypot(dx, dy)
        vmax = spec.get("max_speed", 1.0)
        if not r.is_uav and self.zones:  # slow zones cap the speed
            from shapely.geometry import Point
            here = Point(r.x, r.y)
            for z in self.zones:
                if z["kind"] == "slow" and z.get("speed_mps") and z["poly"].covers(here):
                    vmax = min(vmax, float(z["speed_mps"]))
        if r.fault and r.fault.kind == "sensor_glitch":
            dx += self.rng.gauss(0, 0.6)
            dy += self.rng.gauss(0, 0.6)
        if dist < 0.4:
            r.x, r.y = tx, ty
            await self._reached(r, wp)
            return
        if m.get("kind") in WORK_KINDS and r.wp_i > int(m.get("pass_from", 10 ** 6)):
            vmax = min(vmax, WORK_SPEED)  # tool engaged on the work pass
        v = min(vmax, dist / max(dt, 1e-3))
        r.heading = math.atan2(dy, dx)
        r.x += math.cos(r.heading) * v * dt
        r.y += math.sin(r.heading) * v * dt
        r.z += (tz - r.z) * min(1.0, dt * 1.5)
        r.speed = v
        r.odometer += v * dt
        # torque-coupled drain (compressed timeline so a mission visibly costs energy)
        drain_w = idle_w + (380.0 if r.is_uav else 330.0) * (v / vmax) ** 1.3  # mirrors the Webots controller
        r.battery_pct = max(0.0, r.battery_pct - dt * drain_w / wh * 100 / 3600 * TIME_COMPRESSION)
        r.motor_temp = min(85.0, r.motor_temp + dt * 0.9 * (v / vmax)) if v > 0 else max(34.0, r.motor_temp - dt * 0.6)
        r.cpu = 0.3 + 0.2 * (v / vmax)
        if r.is_uav and (m.get("kind") == "survey" or m.get("observe")):
            self._observe(r)
        if not r.is_uav and v > 0.2 and r.fault is None and self.wet_tracks:
            for hz in self.hazards:  # waterlogged low spots on the tramlines / headland
                if (hz["x"] - r.x) ** 2 + (hz["y"] - r.y) ** 2 < hz.get("r", 3.5) ** 2 and self.rng.random() < 0.04 * dt:
                    await self._inject(r, {"fault": "stuck_terrain", "params": {"terrain": "waterlogged track", "hazard": hz["id"],
                                                                               "wheel_slip": 0.85}, "source": "terrain"})
                    return
        if r.battery_pct <= 0.5:
            r.fault = Fault(kind="battery_drop", params={"natural": True}, t0=self.sim_time)
            r.status = "stranded"
            mid = m.get("mission_id")
            r.mission = None
            await self._let_go(r)
            await self.on_event(SimEvent(kind="fault_detected", robot_id=r.id, mission_id=mid, severity="ERROR",
                                         payload={"fault": "battery_drop", "params": {"natural": True}, "x": r.x, "y": r.y,
                                                  "battery_pct": 0.0}))

    def _observe(self, r: RobotSim) -> None:
        """Proximity mock CV: the section is in the scout's footprint -> `section_seen`."""
        rad = r.spec.get("sensor_radius_m", 8.0)
        for c in self.sections.values():
            if (c.x - r.x) ** 2 + (c.y - r.y) ** 2 > (rad + c.length / 2) ** 2:
                continue
            r.visited.add(c.id)
            if self.sim_time - c.seen_t < SEEN_COOLDOWN_S:
                continue
            c.seen_t = self.sim_time
            self._queue_event(SimEvent(kind="section_seen", robot_id=r.id, section=c.id,
                                       mission_id=r.mission.get("mission_id") if r.mission else None,
                                       payload={"section": c.id, "altitude_m": round(r.z, 1)}))

    _pending_events: list[SimEvent] = []

    def _queue_event(self, e: SimEvent) -> None:
        self._pending_events.append(e)
        if len(self._pending_events) == 1:
            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self._flush_events()))

    async def _flush_events(self) -> None:
        pend, self._pending_events = self._pending_events, []
        for e in pend:
            await self.on_event(e)

    async def _reached(self, r: RobotSim, wp: dict) -> None:
        m = r.mission
        kind = m.get("kind")
        if kind == "tow":
            if r.tow_phase == 0 and r.wp_i >= int(m.get("pickup_index", 0)):
                target = self.robots.get(m.get("target_robot", ""))
                r.towing = target.id if target else None
                r.tow_phase = 1
                r.wp_i += 1
                await self.on_event(SimEvent(kind="tow_attached", robot_id=r.id, mission_id=m.get("mission_id"),
                                             payload={"target": r.towing}))
                r.work_until = self.sim_time + 3.0  # winch time
                return
            r.wp_i += 1
            return
        if kind == "patrol":
            r.wp_i += 1
            if r.wp_i >= len(m.get("waypoints") or []) and m.get("loop"):
                r.wp_i = min(int(m.get("loop_from", 0)), r.wp_i - 1)  # loop the route (not the way to it) until cancelled or the battery reflex kicks in
                m["_laps"] = int(m.get("_laps", 0)) + 1
            return
        if kind == "charge" and r.wp_i == len(m["waypoints"]) - 1:
            r.wp_i += 1
            return
        r.wp_i += 1

    async def _complete(self, r: RobotSim) -> None:
        m = r.mission
        kind = m.get("kind")
        extra: dict = {}
        if kind in WORK_KINDS:
            c = self.sections.get(m.get("section", "")) or self._nearest_section(r.x, r.y)
            if c:
                await self.on_event(SimEvent(kind=WORK_EVENT[kind], robot_id=r.id, section=c.id, mission_id=m.get("mission_id"),
                                             payload={"section": c.id, "crop": c.crop}))
                extra["section"] = c.id
        elif kind == "tow":
            target = self.robots.get(r.towing or "")
            if target:
                target.x, target.y = r.x, r.y
                await self.on_event(SimEvent(kind="tow_complete", robot_id=r.id, mission_id=m.get("mission_id"),
                                             payload={"target": target.id}))
            r.towing = None
        elif kind == "charge":
            r.status = "charging"
            await self.on_event(SimEvent(kind="charging_started", robot_id=r.id))
        elif kind in ("survey", "patrol"):
            extra["sections_observed"] = len(r.visited)
            if kind == "patrol":
                extra["laps"] = int(m.get("_laps", 0))
        await self._end_mission(r, ok=True, extra=extra)
        if kind == "charge":
            r.status = "charging"

    def _nearest_section(self, x: float, y: float) -> Section | None:
        if not self.sections:
            return None
        return min(self.sections.values(), key=lambda c: (c.x - x) ** 2 + (c.y - y) ** 2)

    def _frame(self, r: RobotSim) -> TelemetryFrame:
        # Towed robot follows the tow vehicle
        for other in self.robots.values():
            if other.towing == r.id and other.tow_phase == 1:
                r.x, r.y, r.heading = other.x - TOW_GAP * math.cos(other.heading), other.y - TOW_GAP * math.sin(other.heading), other.heading
        v = 48.0 * (0.85 + 0.15 * r.battery_pct / 100.0) if not r.is_uav else 22.2 * (0.8 + 0.2 * r.battery_pct / 100)
        return TelemetryFrame(
            robot_id=r.id, type=r.type, status=r.status, x=round(r.x, 3), y=round(r.y, 3), z=round(r.z, 3),
            heading=round(r.heading, 4), speed=round(r.speed, 3), battery_pct=round(r.battery_pct, 2),
            battery_v=round(v, 2), motor_temp_c=round(r.motor_temp, 1), cpu_load=round(r.cpu, 2),
            mission_id=r.mission.get("mission_id") if r.mission else None, stamp=time.time(), latency_ms=r.latency_ms,
        )
