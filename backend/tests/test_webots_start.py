"""Webots coming up next to a running backend: which robots are on, and how the farm gets there."""
from datetime import datetime, timezone

from app.services import fleet

from .test_api import api, pytestmark as needs_stack, run
from .test_real_robots import online, robots


def bridge(monkeypatch):
    from app.bridge.manager import BridgeManager
    b = BridgeManager()
    b.mode, sent = "ros", []

    async def send(c):
        sent.append((c.kind, c.robot_id, c.payload.get("active")))

    async def publish(topic, msg):
        sent.append((msg["kind"], None, None))
    monkeypatch.setattr(b, "dispatch_command", send)
    monkeypatch.setattr(b.ros, "publish", publish)
    return b, sent


@needs_stack
def test_a_simulated_robot_comes_up_as_planned_or_as_the_operator_left_it(monkeypatch):
    async def go():
        from app.models import Mission, Robot
        async with api(), robots(("w-on", True), ("w-off", False), ("w-agv", True), ("w-agv2", True), ("w-real", False)) as db:
            b, sent = bridge(monkeypatch)
            async with db() as s:       # the AGVs had been woken for these tows; one was stopped
                s.add_all([Mission(robot_id=r, kind="tow", status=st, source="recovery", priority=0, dispatched_at=datetime.now(timezone.utc))
                           for r, st in (("w-agv", "running"), ("w-agv2", "cancelled"))])
            for rid in ("w-on", "w-off", "w-agv", "w-agv2", "w-real"):
                e = online(rid, real=rid == "w-real")
                e.payload["active"] = "agv" not in rid        # what the controllers start with
                await b._on_event(e)
            want = {"w-on": True, "w-off": False, "w-agv": False, "w-agv2": False, "w-real": False}
            async with db() as s:
                assert {r: (await s.get(Robot, r)).active for r in want} == want
            live = await fleet.get_fleet()
            assert {r: live[r]["active"] for r in want} == want and live["w-off"]["status"] == "offline"
            assert [c[1:] for c in sent if c[0] == "set_active"] == [("w-on", True), ("w-off", False), ("w-agv", False), ("w-agv2", False)], \
                "a real robot learns it from the heartbeat"
    run(go)


@needs_stack
def test_webots_gets_the_farm_when_it_asks(monkeypatch):
    async def go():
        async with api(), robots(("w-off", False)):
            b, sent = bridge(monkeypatch)
            seen = []

            async def on_event(e):
                seen.append(e)
            monkeypatch.setattr(b, "_on_event", on_event)
            await fleet.set_fleet([{"id": "w-off", "active": False}])
            await b._ros_event({"kind": "world_request"})
            assert not sent, "there is no farm yet"
            b.world = {"robots": []}
            await b._ros_event({"kind": "world_request"})
            assert sent == [("world_load", None, None), ("set_active", "w-off", False)] and not seen
    run(go)


@needs_stack
def test_an_agv_woken_in_the_twin_sleeps_when_webots_takes_over(monkeypatch):
    async def go():
        from app.models import Mission, Robot
        async with api(), robots(("w-agv", True), ("w-by-hand", True)) as db:
            b, sent = bridge(monkeypatch)
            b.mode = "headless"
            async with db() as s:
                s.add(Mission(robot_id="w-agv", kind="tow", status="running", source="recovery", priority=0, dispatched_at=datetime.now(timezone.utc)))
            await fleet.set_fleet([{"id": r, "type": "logistics_agv", "active": True} for r in ("w-agv", "w-by-hand")])

            async def quiet(*a, **k):
                pass
            for name in ("advertise", "subscribe"):
                monkeypatch.setattr(b.ros, name, quiet)
            await b._ros_connected()
            async with db() as s:
                assert [(await s.get(Robot, r)).active for r in ("w-agv", "w-by-hand")] == [False, True]
            assert not (await fleet.get_robot("w-agv"))["active"]
    run(go)


@needs_stack
def test_a_deleted_farm_is_not_sent_to_webots(monkeypatch):
    async def go():
        from app.api import farms
        from app.core.db import session_scope
        from app.models import Farm

        from .test_api import ADMIN_PW, ROOT, login
        async with api() as client:
            async with session_scope() as s:
                farm = Farm(name="Gone", boundary={}, centroid_lat=0.0, centroid_lng=0.0, area_m2=1.0)
                s.add(farm)
                await s.flush()
                fid = farm.id
            before = await fleet.get_active_farm_id()
            await fleet.set_active_farm_id(fid)
            monkeypatch.setattr(farms.bridge, "world", {"robots": []})
            monkeypatch.setattr(farms.bridge, "farm_id", fid)
            try:
                c = client()
                await login(c, ROOT, ADMIN_PW)
                assert (await c.delete(f"/api/farms/{fid}")).status_code == 204
                assert farms.bridge.world is None and farms.bridge.farm_id is None
            finally:
                await fleet.set_active_farm_id(before)
    run(go)
