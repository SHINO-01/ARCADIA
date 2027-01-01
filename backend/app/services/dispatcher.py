"""Automated Dispatch on a controlled-traffic field.

Runs from a Celery beat tick. Agronomic state lives on bed *sections*:
  * the Scout UAV surveys sections whose last observation is stale (lawn-mower order, bed by bed);
  * ground units take the season's field work (seed, fertilise, weed, spray, harvest) from the
    world model's campaign queues, shared with the farm's virtual fleet; they work a section by
    driving the tramline beside it ("work pass"); they reach it,
    and every other destination, over the track network only - never across a bed;
  * harvest is the one exception: the harvester leaves the tramline at the section's end, drives
    down the bed's centre line cutting the crop, and steps back onto the same tramline.
Operator overrides (POST /fleet/{id}/dispatch|route) bypass this queue.
"""
from __future__ import annotations

import logging
import math
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Farm, FieldSection, Infrastructure, Mission, Robot
from app.services.track_network import TrackNetwork

log = logging.getLogger("arcadia.dispatch")

SURVEY_STALE_S = 300.0
SURVEY_BATCH = 24
MIN_BATTERY = 30.0
UGV_TYPES = ("seeder_ugv", "cropcare_ugv", "harvester_ugv")
UAV_ALT = 6.0

# Battery percent consumed per metre at cruise (compressed sim time), used for range checks.
PCT_PER_M = {"scout_uav": 0.04, "logistics_agv": 0.02}
DEFAULT_PCT_PER_M = 0.045

_net_cache: dict[tuple[str, float], TrackNetwork] = {}


ZONE_CLEARANCE_M = 1.0  # a lane ends this far before a keep-out zone, so a robot sent to its end stays outside
# How much further from the requested point a route may end because of a keep-out zone, before it counts as "no route"
MOVE_SLACK_M = 5.0     # an operator's click: the end of the open lane is what they meant
PICKUP_SLACK_M = 2.0   # a stranded unit: within reach of the winch
DOCK_SLACK_M = 1.5     # a dock or repair bay: on its pad


def _network_without(tracks: list[dict], keepouts: list) -> TrackNetwork:
    """The track network without the stretches inside a keep-out zone, so routes go round. A lane is often
    one line across the whole field: only the part in the zone goes, both ends stay reachable."""
    if not keepouts:
        return TrackNetwork(tracks)
    from shapely.geometry import LineString
    from shapely.ops import unary_union
    zones = unary_union(keepouts)
    blocked = zones.buffer(ZONE_CLEARANCE_M)
    kept = []
    for t in tracks:
        if len(t["coords"]) < 2:
            continue
        ln = LineString(t["coords"])
        if not ln.intersects(blocked):
            kept.append(t)
            continue
        rest = ln.difference(blocked)
        kept += [{**t, "coords": [list(c) for c in g.coords]} for g in getattr(rest, "geoms", [rest]) if g.length > 0.05]
    net = TrackNetwork(kept)
    net.full, net.keepouts = TrackNetwork(tracks), zones
    return net


def _no_go(farm: Farm):
    """The farm's keep-out zones with their clearance as one shape, or None without zones."""
    from shapely.ops import unary_union

    from app.services.zones import keepout_polygons, sync_zones
    zs = keepout_polygons(sync_zones(farm.id))
    return unary_union(zs).buffer(ZONE_CLEARANCE_M) if zs else None


def track_network(farm: Farm) -> TrackNetwork | None:
    """Cached per farm world revision and keep-out set (zones come from Redis, shared by API and workers)."""
    w = farm.world_config or {}
    if w.get("schema", 0) < 3:
        return None
    from app.services.zones import keepout_polygons, sync_zones
    zs = sync_zones(farm.id)
    keep = keepout_polygons(zs)
    key = (farm.id, float(w.get("farm", {}).get("revision", 0.0)), tuple(sorted(z["id"] for z in zs if z.get("kind") == "keepout")))
    net = _net_cache.get(key)
    if net is None:
        for k in [k for k in _net_cache if k[0] == farm.id]:
            del _net_cache[k]
        net = _net_cache[key] = _network_without(w["tracks"], keep)
    return net


def _wp(origin_lat: float, origin_lng: float, x: float, y: float, z: float = 0.0) -> dict:
    from app.services.geo import Origin
    lat, lng = Origin(origin_lat, origin_lng).to_latlng(x, y)
    return {"x": round(x, 3), "y": round(y, 3), "z": z, "lat": round(lat, 7), "lng": round(lng, 7)}


def ground_route(farm: Farm, sx: float, sy: float, tx: float, ty: float, slack: float = MOVE_SLACK_M) -> tuple[list[dict], float]:
    """On-track waypoints (turns only) from (sx,sy) to (tx,ty); the goal is snapped onto a track.
    No waypoints when keep-out zones leave no way: the route would end more than `slack` metres short of
    where it would without them, or the robot would have to cross one to get onto the first open track."""
    net = track_network(farm)
    if net is None:
        return [_wp(farm.centroid_lat, farm.centroid_lng, tx, ty)], math.dist((sx, sy), (tx, ty))
    pts, length = net.route(sx, sy, tx, ty)
    if not pts:
        return [], float("inf")
    if net.keepouts is not None:
        if math.dist(pts[-1], (tx, ty)) > net.full.snap(tx, ty)[2] + slack:
            return [], float("inf")
        from shapely.geometry import LineString, Point
        if math.dist(pts[0], (sx, sy)) > 0.01 and LineString([(sx, sy), pts[0]]).intersects(net.keepouts) \
                and not net.keepouts.covers(Point(sx, sy)):     # a robot already inside may leave
            return [], float("inf")
    pts = pts[1:] if len(pts) > 1 and math.dist(pts[0], (sx, sy)) < 0.6 else pts
    return [_wp(farm.centroid_lat, farm.centroid_lng, x, y) for x, y in pts], length


HARVEST_INSET_M = 0.6  # the harvester turns onto the bed just inside the section's end


def _bed_centre(sec: FieldSection, p: list[float], inset: float) -> tuple[float, float]:
    """Point on the section's centre line level with tramline point `p`, pulled `inset` metres
    towards the section's middle."""
    dx, dy = math.cos(sec.angle), math.sin(sec.angle)
    u = (p[0] - sec.x) * dx + (p[1] - sec.y) * dy
    u = max(-sec.length / 2 + inset, min(sec.length / 2 - inset, u))
    return sec.x + u * dx, sec.y + u * dy


def section_mission(farm: Farm, sec: FieldSection, sx: float, sy: float, kind: str = "weed") -> tuple[list[dict], int, float]:
    """Route over the tracks to the nearer end of the nearer tramline beside `sec`, then the work pass.
    seed/weed: the pass runs along the tramline, the tool reaching into the bed.
    harvest:   the pass turns onto the bed, runs down its centre line and returns to the tramline.
    Returns (waypoints, index where the pass starts, total length); no waypoints when the section cannot
    be reached, or when a keep-out zone lies on every pass that would work it."""
    best = None
    for work in _open_passes(sec, kind, _no_go(farm)):
        wps, length = ground_route(farm, sx, sy, *work[0])
        if wps and (best is None or length < best[2]):
            best = (wps, work, length)
    if best is None:
        return [], 0, float("inf")
    wps, work, length = best
    pass_from = len(wps) - 1
    wps += [_wp(farm.centroid_lat, farm.centroid_lng, *p) for p in work[1:]]
    return wps, pass_from, length + sum(math.dist(p, q) for p, q in zip(work, work[1:]))


def _open_passes(sec: FieldSection, kind: str, no_go=None) -> list[list[tuple[float, float]]]:
    """The ways to work a section, both tramlines in both directions, without those that touch a keep-out zone."""
    from shapely.geometry import LineString
    out = []
    for ps in sec.passes or []:
        for a, b in ((ps["start"], ps["end"]), (ps["end"], ps["start"])):
            work = [tuple(a), tuple(b)]
            if kind == "harvest":
                work[1:1] = [_bed_centre(sec, a, HARVEST_INSET_M), _bed_centre(sec, b, HARVEST_INSET_M)]
            if no_go is None or not LineString(work).intersects(no_go):
                out.append(work)
    return out


def nearest_dock(s: Session, farm: Farm, robot_type: str, x: float, y: float) -> tuple[Infrastructure, list[dict], float] | None:
    """Charging dock with the shortest *travel* distance (tracks for ground units, straight for UAVs)."""
    docks = s.execute(select(Infrastructure).where(Infrastructure.farm_id == farm.id, Infrastructure.kind.like("%dock"))).scalars().all()
    best = None
    if robot_type == "scout_uav" and (no_go := _no_go(farm)) is not None:     # it may fly over a zone, not land in one
        from shapely.geometry import Point
        docks = [d for d in docks if not no_go.covers(Point(d.x, d.y))]
    for d in docks:
        if robot_type == "scout_uav":
            wps, length = [_wp(farm.centroid_lat, farm.centroid_lng, d.x, d.y, 0.0)], math.dist((x, y), (d.x, d.y))
        else:
            wps, length = ground_route(farm, x, y, d.x, d.y, DOCK_SLACK_M)
        if wps and (best is None or length < best[2]):
            best = (d, wps, length)
    return best


def _lawnmower(secs: list[FieldSection], start_xy: tuple[float, float]) -> list[FieldSection]:
    """Bed-by-bed boustrophedon: alternate direction per bed so the UAV sweeps in long rows."""
    by_bed: dict[str, list[FieldSection]] = {}
    for s in secs:
        by_bed.setdefault(s.bed_id, []).append(s)
    beds = sorted(by_bed, key=lambda b: (len(b), b))
    out: list[FieldSection] = []
    for i, b in enumerate(beds):
        row = sorted(by_bed[b], key=lambda s: s.id, reverse=bool(i % 2))
        out.extend(row)
    return out


# What each field robot has a tool for. Held to for real machines; the simulated ones share all the work.
JOBS = {"seeder_ugv": ("seed", "fertilise"), "cropcare_ugv": ("weed", "spray", "fertilise"), "harvester_ugv": ("harvest",)}


def can_do(robot_type: str, kind: str, real: bool) -> bool:
    return not real or robot_type not in JOBS or kind not in ("seed", "fertilise", "weed", "spray", "harvest") or kind in JOBS[robot_type]


def plan_for_robot(s: Session, farm: Farm, robot: Robot, state: dict) -> Mission | None:
    """Return a new (unsaved) Mission for an idle robot, or None if nothing to do."""
    battery = float(state.get("battery_pct", robot.battery_pct or 100.0))
    rx, ry = float(state.get("x", robot.x or 0.0)), float(state.get("y", robot.y or 0.0))
    dock = nearest_dock(s, farm, robot.type, rx, ry)
    if dock is not None:
        d, wps, length = dock
        needed = length * PCT_PER_M.get(robot.type, DEFAULT_PCT_PER_M)
        if battery < MIN_BATTERY or battery < needed * 1.5 + 12.0:
            return Mission(farm_id=farm.id, robot_id=robot.id, kind="charge", source="auto", priority=0, waypoints=wps,
                           payload={"dock": d.slug, "distance_m": round(length)},
                           note=f"Battery {battery:.0f}% · nearest dock {d.slug} ({length:.0f} m by track)")
    elif battery < MIN_BATTERY:  # every dock is cut off: stand still rather than work until the battery is flat
        log.warning("%s: battery %.0f%% and no charging dock can be reached", robot.id, battery)
        return None

    secs = s.execute(select(FieldSection).where(FieldSection.farm_id == farm.id)).scalars().all()
    if not secs:
        return None
    now = datetime.now(timezone.utc)

    if robot.type == "scout_uav":
        stale = [c for c in secs if c.last_survey_at is None or (now - c.last_survey_at) > timedelta(seconds=SURVEY_STALE_S)]
        no_go = _no_go(farm)
        if no_go is not None:       # like an operator's order: never sent to a point inside a zone
            from shapely.geometry import Point
            stale = [c for c in stale if not no_go.covers(Point(c.x, c.y))]
        if not stale:
            return None
        oldest = min(stale, key=lambda c: (c.last_survey_at or datetime.min.replace(tzinfo=timezone.utc), c.id))
        stale.sort(key=lambda c: (c.x - oldest.x) ** 2 + (c.y - oldest.y) ** 2)
        batch = _lawnmower(stale[:SURVEY_BATCH], (rx, ry))
        wps = [{**_wp(farm.centroid_lat, farm.centroid_lng, c.x, c.y, UAV_ALT), "section": c.id} for c in batch]
        return Mission(farm_id=farm.id, robot_id=robot.id, kind="survey", source="auto", priority=3, waypoints=wps,
                       payload={"sections": [c.id for c in batch]}, note=f"Aerial survey of {len(batch)} bed sections")

    if robot.type in UGV_TYPES:
        # Field work comes from the season's campaigns (world model): the virtual fleet works the same
        # queues; a claim keeps it off the section this robot is heading for.
        import json as _json
        import time as _time

        from app.core.redis import get_sync_redis
        from app.services.operations import KINDS
        r = get_sync_redis()
        raw = r.get("arcadia:ops:pending")
        if not raw:
            return None
        ops = _json.loads(raw)
        if ops.get("farm_id") != farm.id or not ops.get("workable", True):
            return None
        real = bool(state.get("real"))
        if real and ops.get("mode") == "simulation":      # the sandbox's work is not the field's
            return None
        claims = {k.decode() if isinstance(k, bytes) else k for k in r.hkeys("arcadia:ops:claims")}
        by_id = {c.id: c for c in secs}
        no_go, net = _no_go(farm), track_network(farm)
        here = net.part(rx, ry) if net is not None and no_go is not None else None
        for task in KINDS:
            if not can_do(robot.type, task, real):
                continue
            if task == "harvest" and not ops.get("harvest_ok", True):
                continue
            cand = [by_id[sid] for sid in ops["pending"].get(task, []) if sid in by_id and sid not in claims]
            if here is not None:  # beds under a keep-out zone, or behind one, wait until it is lifted
                cand = [c for c in cand if any(net.part(*work[0]) == here for work in _open_passes(c, task, no_go))]
            if not cand:
                continue
            cand.sort(key=lambda c: (c.x - rx) ** 2 + (c.y - ry) ** 2)
            best = None
            for c in cand[:6]:
                wps, pass_from, length = section_mission(farm, c, rx, ry, task)
                if wps and (best is None or length < best[3]):
                    best = (c, wps, pass_from, length)
            if best is None:
                continue
            c, wps, pass_from, length = best
            prio = {"harvest": 1, "spray": 2, "weed": 2, "fertilise": 3, "seed": 4}[task]
            r.hset("arcadia:ops:claims", c.id, _json.dumps({"kind": task, "robot": robot.id, "ts": _time.time()}))
            return Mission(farm_id=farm.id, robot_id=robot.id, kind=task, source="auto", priority=prio, target_section=c.id,
                           waypoints=wps, payload={"section": c.id, "bed": c.bed_id, "crop": c.crop, "pass_from": pass_from},
                           note=f"{task.title()} section {c.id} ({c.crop}) · " +
                                (f"bed pass {c.length:.0f} m" if task == "harvest" else f"tramline pass {c.length:.0f} m"))
    return None
