"""The headless twin on its own (no database): patrol laps, tows cut short, cancels, docking round a keep-out."""
import asyncio
import math

from shapely.geometry import LineString, Polygon

from app.bridge.headless_sim import HeadlessTwin
from app.schemas import Command

from .farmkit import demo


def _twin():
    events = []

    async def on_event(e):
        events.append(e)

    async def on_frame(_):
        pass
    twin = HeadlessTwin(on_frame, on_event)
    twin.load_world(demo().world)
    return twin, events


async def _drive(twin, r, until, limit=20000):
    path = [(r.x, r.y)]
    for _ in range(limit):
        twin.sim_time += 0.2
        r.battery_pct = 90.0
        await twin._step_robot(r, 0.2)
        path.append((r.x, r.y))
        if until():
            return path
    raise AssertionError("the robot never got there")


def _ground(twin):
    return next(r for r in twin.robots.values() if r.type == "seeder_ugv")


def test_a_patrol_repeats_its_lap_not_the_way_to_it():
    d = demo()

    async def go():
        twin, _ = _twin()
        r = _ground(twin)
        far = d.plan.layout.sections[-1]
        (ax, ay), (bx, by) = far.passes[0]["start"], far.passes[0]["end"]
        lead = twin.net.route(r.x, r.y, ax, ay)[0][1:]
        lap = [{"x": bx, "y": by, "z": 0.0}, {"x": ax, "y": ay, "z": 0.0}]
        await twin.handle_command(Command(kind="mission", robot_id=r.id, payload={
            "mission_id": "p", "kind": "patrol", "loop": True, "loop_from": len(lead) - 1,
            "waypoints": [{"x": x, "y": y, "z": 0.0} for x, y in lead] + lap}))
        await _drive(twin, r, lambda: r.mission.get("_laps", 0) >= 1)
        path = await _drive(twin, r, lambda: r.mission["_laps"] >= 3)
        lane = LineString([(ax, ay), (bx, by)])
        assert LineString(path).hausdorff_distance(lane) < 1.0, "a later lap left the lane"
    asyncio.run(go())


def test_a_tow_cut_short_leaves_the_unit_and_a_stray_cancel_changes_nothing():
    async def go():
        twin, events = _twin()
        unit = _ground(twin)
        agv = next(r for r in twin.robots.values() if r.type == "logistics_agv")
        agv.active, agv.status = True, "idle"
        await twin.handle_command(Command(kind="tow", robot_id=agv.id, payload={
            "mission_id": "t1", "target_robot": unit.id, "pickup_index": 0,
            "waypoints": [{"x": agv.x, "y": agv.y, "z": 0.0}, {"x": agv.x + 500, "y": agv.y, "z": 0.0}]}))
        await _drive(twin, agv, lambda: agv.towing == unit.id)
        agv.heading, unit.heading = 1.0, -2.0
        twin._frame(unit)
        assert unit.heading == 1.0 and 2.3 < math.hypot(unit.x - agv.x, unit.y - agv.y) < 3, "towed sideways or inside the tow vehicle"
        await twin.handle_command(Command(kind="cancel", robot_id=agv.id, payload={"mission_id": "another"}))
        assert agv.mission and agv.towing == unit.id
        await twin.handle_command(Command(kind="cancel", robot_id=agv.id, payload={"mission_id": "t1"}))
        assert agv.mission is None and agv.towing is None
        assert [e.kind for e in events][-2:] == ["tow_released", "mission_failed"]
    asyncio.run(go())


def test_the_way_home_goes_round_a_keepout_or_is_not_taken():
    async def go():
        twin, _ = _twin()
        r = _ground(twin)
        sec = demo().plan.layout.sections[len(demo().plan.layout.sections) // 2]
        r.x, r.y = sec.passes[0]["start"]
        way = LineString([(r.x, r.y)] + [(w["x"], w["y"]) for w in twin._dock_route(r)])
        mid = way.interpolate(0.5, normalized=True)
        ring = [[mid.x - 4, mid.y - 4], [mid.x + 4, mid.y - 4], [mid.x + 4, mid.y + 4], [mid.x - 4, mid.y + 4]]
        await twin.handle_command(Command(kind="zones", payload={"zones": [{"id": "z", "kind": "keepout", "xy": ring}]}))
        round_it = twin._dock_route(r)
        assert round_it and not LineString([(r.x, r.y)] + [(w["x"], w["y"]) for w in round_it]).intersects(Polygon(ring))
        # every dock closed: stay rather than drive in
        docks = [i for i in twin.infra.values() if i["kind"].endswith("dock")]
        zones = [{"id": i["id"], "kind": "keepout", "xy": [[i["x"] - 7, i["y"] - 7], [i["x"] + 7, i["y"] - 7], [i["x"] + 7, i["y"] + 7], [i["x"] - 7, i["y"] + 7]]} for i in docks]
        await twin.handle_command(Command(kind="zones", payload={"zones": zones}))
        assert all(math.hypot(i["x"] - r.x, i["y"] - r.y) > 8 for i in docks)
        assert twin._dock_route(r) == []
    asyncio.run(go())


def test_a_robot_reset_inside_a_keepout_can_leave_it_once():
    async def go():
        twin, events = _twin()
        r = _ground(twin)
        ring = [[r.x - 3, r.y - 3], [r.x + 3, r.y - 3], [r.x + 3, r.y + 3], [r.x - 3, r.y + 3]]
        await twin.handle_command(Command(kind="zones", payload={"zones": [{"id": "z", "kind": "keepout", "xy": ring}]}))
        faults = lambda: [e.payload["fault"] for e in events if e.kind == "fault_detected"]     # noqa: E731
        await twin._step_robot(r, 0.2)
        assert faults() == ["geofence"]
        await twin.handle_command(Command(kind="clear_fault", robot_id=r.id, payload={"recharge": False}))
        sx, sy = r.x, r.y
        sec = max(demo().plan.layout.sections, key=lambda s: math.hypot(s.x - sx, s.y - sy))
        ax, ay = sec.passes[0]["start"]
        lead = twin.net.route(sx, sy, ax, ay)[0][1:]
        await twin.handle_command(Command(kind="mission", robot_id=r.id, payload={
            "mission_id": "out", "kind": "goto", "waypoints": [{"x": x, "y": y, "z": 0.0} for x, y in lead]}))
        assert r.mission, [e.payload for e in events][-1]
        await _drive(twin, r, lambda: math.hypot(r.x - sx, r.y - sy) > 8)
        assert faults() == ["geofence"] and not r.leaving
        r.x, r.y = sx, sy       # back in: that is a new breach
        await twin._step_robot(r, 0.2)
        assert faults() == ["geofence", "geofence"]
    asyncio.run(go())


def test_the_scout_does_not_land_in_a_keepout():
    async def go():
        twin, _ = _twin()
        r = next(r for r in twin.robots.values() if r.is_uav)
        d = twin._dock_route(r)[0]
        ring = [[d["x"] - 3, d["y"] - 3], [d["x"] + 3, d["y"] - 3], [d["x"] + 3, d["y"] + 3], [d["x"] - 3, d["y"] + 3]]
        await twin.handle_command(Command(kind="zones", payload={"zones": [{"id": "z", "kind": "keepout", "xy": ring}]}))
        assert [(w["x"], w["y"]) for w in twin._dock_route(r)] != [(d["x"], d["y"])]
    asyncio.run(go())


def test_a_new_keepout_ends_only_the_missions_that_still_have_to_cross_it():
    async def go():
        async def after_zone(at, **mission):
            """The rover `at` metres along, a zone drawn 15..25 m along: is its mission over?"""
            twin, events = _twin()
            r = _ground(twin)
            x, y = r.x, r.y
            r.wp_i, r.status = mission.pop("wp_i", 0), "active"
            r.mission = {"mission_id": "m", "kind": "goto", **mission, "waypoints": [{"x": x + d, "y": y} for d in mission["waypoints"]]}
            r.x += at
            ring = [[x + 15, y - 3], [x + 25, y - 3], [x + 25, y + 3], [x + 15, y + 3]]
            await twin.handle_command(Command(kind="zones", payload={"zones": [{"id": "z", "kind": "keepout", "xy": ring}]}))
            assert [e.payload["reason"] for e in events] == ([] if r.mission else ["a keep-out zone lies on the way"])
            return r.mission is None
        assert await after_zone(0, waypoints=[40, 80])
        assert not await after_zone(40, waypoints=[40, 80], wp_i=1)
        assert await after_zone(40, waypoints=[40, 80, 0], wp_i=1, kind="patrol", loop=True)        # it comes round again
        # a tow drives the same lane out and back: only what is left of it counts
        tow = {"kind": "tow", "pickup_index": 0, "waypoints": [80, 0]}
        assert await after_zone(10, **tow, wp_i=0) and not await after_zone(10, **tow, wp_i=1)
    asyncio.run(go())


def test_a_robot_going_home_on_a_low_battery_goes_round_a_new_keepout():
    async def go():
        twin, events = _twin()
        r = _ground(twin)
        sec = demo().plan.layout.sections[len(demo().plan.layout.sections) // 2]
        r.x, r.y = sec.passes[0]["start"]
        way = twin._dock_route(r)
        await twin._start_mission(r, {"mission_id": "rth-1", "kind": "charge", "waypoints": way})
        mid = LineString([(r.x, r.y)] + [(w["x"], w["y"]) for w in way]).interpolate(0.5, normalized=True)
        ring = [[mid.x - 4, mid.y - 4], [mid.x + 4, mid.y - 4], [mid.x + 4, mid.y + 4], [mid.x - 4, mid.y + 4]]
        await twin.handle_command(Command(kind="zones", payload={"zones": [{"id": "z", "kind": "keepout", "xy": ring}]}))
        assert r.mission and r.status == "returning"
        assert not LineString([(r.x, r.y)] + [(w["x"], w["y"]) for w in r.mission["waypoints"]]).intersects(Polygon(ring))
    asyncio.run(go())
