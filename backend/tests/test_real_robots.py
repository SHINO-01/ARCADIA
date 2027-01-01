"""Real robots: stricter rules than for the simulated ones (services.fleet.why_not and its users)."""
import asyncio
import time
from contextlib import asynccontextmanager

import pytest

from app.services import chaos, fleet
from app.services.dispatcher import can_do

from .test_api import ADMIN_PW, ROOT, api, login, pytestmark as needs_stack, run


def test_a_real_robot_gets_no_orders_in_the_sandbox_or_while_it_is_silent():
    now = time.time()
    assert fleet.why_not({"real": True, "last_seen": now}, "realtime") == ""
    assert "sandbox" in fleet.why_not({"real": True, "last_seen": now}, "simulation")
    assert "not connected" in fleet.why_not({"real": True, "last_seen": now - 60}, "realtime")
    assert "not connected" in fleet.why_not({"real": True}, None)
    assert fleet.why_not({"last_seen": now - 60}, "simulation") == "", "the simulated fleet may do everything"


def test_real_machines_keep_to_their_tools():
    assert can_do("seeder_ugv", "seed", True) and not can_do("seeder_ugv", "harvest", True)
    assert can_do("harvester_ugv", "harvest", True) and not can_do("cropcare_ugv", "seed", True)
    assert can_do("seeder_ugv", "goto", True) and can_do("seeder_ugv", "charge", True) and can_do("scout_uav", "survey", True)
    assert can_do("seeder_ugv", "harvest", False)
    robots = {"a": {"status": "idle", "real": True}, "b": {"status": "idle"}}
    assert chaos.eligible_targets(robots) == ["b"]


@needs_stack
@pytest.mark.parametrize("paused", [True, False])
def test_releasing_the_emergency_stop_leaves_the_queue_as_it_was(paused):
    async def go():
        async with api():
            await fleet.set_dispatch_paused(paused)
            await fleet.set_estop(True)
            await fleet.set_estop(True)      # pressed twice
            assert await fleet.is_dispatch_paused()
            await fleet.set_estop(False)
            assert await fleet.is_dispatch_paused() is paused and not await fleet.is_estopped()
            await fleet.set_dispatch_paused(False)
    run(go)


@needs_stack
def test_automatic_work_can_be_switched_off(monkeypatch):
    from app.core.config import settings
    from app.workers import tasks
    monkeypatch.setattr(settings, "auto_dispatch", False)

    async def go():
        async with api() as client:
            await fleet.set_dispatch_paused(False)
            assert await fleet.is_dispatch_paused()
            assert (await asyncio.to_thread(tasks.auto_dispatch_tick)).get("skipped") == "paused"
            c = client()
            await login(c, ROOT, ADMIN_PW)
            assert (await c.post("/api/missions/queue/resume")).status_code == 409
    run(go)


@needs_stack
def test_the_queue_cannot_be_resumed_during_an_emergency_stop():
    async def go():
        async with api() as client:
            c = client()
            await login(c, ROOT, ADMIN_PW)
            await fleet.set_dispatch_paused(True)
            await fleet.set_estop(True)
            assert (await c.post("/api/missions/queue/resume")).status_code == 409
            await fleet.set_estop(False)
            assert await fleet.is_dispatch_paused()
            assert (await c.post("/api/missions/queue/resume")).status_code == 200 and not await fleet.is_dispatch_paused()
    run(go)


@asynccontextmanager
async def robots(*rows):
    """Robot rows `(id, active)` for a test, and a clean fleet afterwards."""
    from sqlalchemy import delete

    from app.core.db import session_scope
    from app.core.redis import KEY_REAL, get_redis
    from app.models import Mission, Robot
    ids = [r[0] for r in rows]
    async with session_scope() as s:
        s.add_all([Robot(id=i, type="seeder_ugv", name=i, status="idle" if on else "offline", active=on) for i, on in rows])
    try:
        yield session_scope
    finally:
        await fleet.set_fleet([])
        await get_redis().delete(KEY_REAL)
        async with session_scope() as s:
            await s.execute(delete(Mission).where(Mission.robot_id.in_(ids)))
            await s.execute(delete(Robot).where(Robot.id.in_(ids)))


def online(rid, real=True, session="s1"):
    from app.schemas import SimEvent
    return SimEvent(kind="robot_online", robot_id=rid, payload={"active": True, "x": 1.0, "y": 2.0, "real": real, "session": session})


@needs_stack
def test_a_real_robot_comes_up_under_manual_control_and_stays_switched_off():
    async def go():
        from app.services import events
        async with api(), robots(("r-on", True), ("r-off", False), ("r-sim", True)):
            for rid, real in (("r-on", True), ("r-off", True), ("r-sim", False)):
                await events._robot_online(online(rid, real))
            on, off, sim = [await fleet.get_robot(r) for r in ("r-on", "r-off", "r-sim")]
            assert on["real"] and on["manual_override"] and on["active"]
            assert off["real"] and not off["active"] and off["status"] == "offline"
            assert not sim["real"] and not sim["manual_override"]
            assert await fleet.real_robots() == {"r-on": {"on": True, "session": "s1"}, "r-off": {"on": False, "session": "s1"}}
            await events._robot_online(online("r-on", real=False))      # back to Webots with the same id
            assert "r-on" not in await fleet.real_robots() and not (await fleet.get_robot("r-on"))["real"]
    run(go)


@needs_stack
def test_real_robots_survive_the_twin_and_a_deleted_farm(monkeypatch):
    """Both rewrite the fleet cache: a machine that was switched off was on, automatic and 'simulated' afterwards."""
    async def go():
        from app.bridge.manager import BridgeManager
        from app.models import Robot
        from app.services import events
        async with api() as client, robots(("r-1", True)) as db:
            b = BridgeManager()
            b.twin.start = lambda: None
            b.world = {"robots": [{"id": "r-1", "type": "seeder_ugv", "name": "x", "active": True, "x": 0.0, "y": 0.0, "z": 0.0, "home": "dock-1", "spec": {}}]}
            b.twin.load_world = lambda w: None
            await events._robot_online(online("r-1"))
            c = client()
            await login(c, ROOT, ADMIN_PW)
            assert (await c.post("/api/fleet/r-1/power?active=false")).status_code == 200
            await b._ros_disconnected()
            r = await fleet.get_robot("r-1")
            assert b.mode == "headless" and r["active"] and not r.get("real"), "the twin plays the fleet"

            async def quiet(*a, **k):
                pass
            for name in ("advertise", "subscribe", "publish"):
                monkeypatch.setattr(b.ros, name, quiet)
            monkeypatch.setattr(b, "_send_world_load", quiet)
            await b._ros_connected()
            r = await fleet.get_robot("r-1")
            assert r["real"] and r["manual_override"] and not r["active"]
            async with db() as s:
                assert (await s.get(Robot, "r-1")).active is False
            beat = (await b._heartbeat(await fleet.get_fleet())).payload
            assert beat["real"] == {"r-1": ""} and beat["off"] == ["r-1"], "it has to announce itself again"
            await fleet.set_fleet([])       # the farm is deleted; the next telemetry makes a bare entry
            await fleet.update_robot("r-1", status="idle")
            await b._beat(settle=False)
            r = await fleet.get_robot("r-1")
            assert r["real"] and r["manual_override"] and not r["active"]
    run(go)


@needs_stack
def test_changing_the_farm_stops_a_real_robot(monkeypatch):
    async def go():
        from app.bridge.manager import BridgeManager
        from app.models import Mission
        from app.services import events
        async with api(), robots(("r-1", True), ("r-2", True)) as db:
            b = BridgeManager()
            b.mode, sent = "ros", []

            async def send(c):
                sent.append((c.kind, c.robot_id))
            monkeypatch.setattr(b, "dispatch_command", send)
            await events._robot_online(online("r-1"))
            async with db() as s:
                ms = [Mission(robot_id=r, kind="goto", status="running", source="operator", priority=1) for r in ("r-1", "r-2")]
                s.add_all(ms)
                await s.flush()
                ids = [m.id for m in ms]
            await b.stand_down_real("the farm was changed")
            async with db() as s:
                assert [(await s.get(Mission, i)).status for i in ids] == ["cancelled", "running"]
            assert sent == [("cancel", "r-1")]
    run(go)


@needs_stack
def test_releasing_the_emergency_stop_sets_no_real_robot_in_motion(monkeypatch):
    from app.workers import tasks
    monkeypatch.setattr(tasks, "sync_send_command", lambda c: None)

    async def go():
        from app.models import Mission
        from app.services import events
        async with api() as client, robots(("r-1", True), ("r-2", True)) as db:
            for rid, real in (("r-1", True), ("r-2", False)):
                await events._robot_online(online(rid, real))
                await fleet.update_robot(rid, manual_override=False)     # somebody pressed Auto
            add = []

            async def waiting():
                async with db() as s:
                    ms = [Mission(robot_id=r, kind="charge", status="queued", source="operator", priority=1) for r in ("r-1", "r-2")]
                    s.add_all(ms)
                    await s.flush()
                    add.extend(m.id for m in ms)
            c = client()
            await login(c, ROOT, ADMIN_PW)
            await waiting()
            try:
                assert (await c.post("/api/fleet/estop")).status_code == 200
                await waiting()         # ... and an order that slipped in just after
                for i in add[2:]:
                    await asyncio.to_thread(tasks.dispatch_mission.run, i)
                async with db() as s:
                    assert [(await s.get(Mission, i)).status for i in add] == ["cancelled", "queued", "failed", "queued"]
                assert (await fleet.get_robot("r-1"))["manual_override"] and not (await fleet.get_robot("r-2"))["manual_override"]
            finally:
                await c.post("/api/fleet/estop/release")
    run(go)


@needs_stack
def test_a_lost_real_robot_is_shown_as_lost_not_replaced(monkeypatch):
    """`auto` once put a simulated robot, idle at its dock, in the place of a real one that was still driving."""
    async def go():
        from app.bridge.manager import BridgeManager
        async with api():
            b = BridgeManager()
            b.mode, started = "ros", []

            async def headless():
                started.append(1)
                b.mode = "headless"
            monkeypatch.setattr(b, "_use_headless", headless)
            old = {"id": "r-1", "active": True, "status": "active", "speed": 1.2, "last_seen": time.time() - 30}
            try:
                await fleet.set_fleet([{**old, "real": True}])
                await b._ros_disconnected()
                await b._beat(settle=False)
                r = await fleet.get_robot("r-1")
                assert b.mode == "ros-connecting" and not started and r["status"] == "offline" and r["speed"] == 0.0
                await fleet.update_robot("r-1", active=False)       # the operator gives it up
                await b._beat(settle=False)
                assert started and b.mode == "headless"
                b.mode = "ros"
                await fleet.set_fleet([old])        # a simulated fleet falls back to the twin as before
                await b._ros_disconnected()
                assert len(started) == 2
                b.mode = "ros-connecting"
                await fleet.set_fleet([])           # the farm was deleted meanwhile
                await b._beat(settle=False)
                assert len(started) == 3
            finally:
                await fleet.set_fleet([])
    run(go)


@needs_stack
def test_an_order_that_ended_here_is_cancelled_on_the_robot(monkeypatch):
    async def go():
        from sqlalchemy import delete

        from app.bridge.manager import BridgeManager
        from app.core.db import session_scope
        from app.models import Mission
        async with api():
            b = BridgeManager()
            b.mode, sent = "ros", []

            async def send(c):
                sent.append((c.kind, c.robot_id, c.payload.get("mission_id")))
            monkeypatch.setattr(b, "dispatch_command", send)
            async with session_scope() as s:
                ms = [Mission(kind="goto", status=st, source="operator", priority=1) for st in ("cancelled", "running")]
                s.add_all(ms)
                await s.flush()
                ids = [m.id for m in ms]
            try:
                now = time.time()
                await b._watch_real({f"r-{i}": {"real": True, "active": True, "last_seen": now, "mission_id": mid} for i, mid in enumerate(ids)}, settle=True)
                assert sent == [("cancel", "r-0", ids[0])]
            finally:
                async with session_scope() as s:
                    await s.execute(delete(Mission).where(Mission.id.in_(ids)))
    run(go)


def test_a_reconnect_subscribes_once():
    async def go():
        from app.bridge.rosbridge_client import RosBridgeClient
        c, sent = RosBridgeClient("ws://x"), []

        async def send(m):
            sent.append(m["topic"])
        c._send = send
        c._connected.set()
        for _ in range(2):
            await c.subscribe("/arcadia/event", "t", lambda m: None, queue_length=50)
        assert sent == ["/arcadia/event"]
        await c.subscribe("/arcadia/event", "t", lambda m: None, queue_length=1)
        assert len(sent) == 2
    run(go)


@needs_stack
def test_a_confirmed_tow_leaves_the_charger_but_not_during_an_emergency_stop(monkeypatch):
    from app.workers import tasks
    sent = []
    monkeypatch.setattr(tasks, "_refresh_tow", lambda s, m, fleet: "")
    monkeypatch.setattr(tasks.dispatch_mission, "apply_async", lambda args, countdown=0: sent.extend(args))

    async def go():
        from app.models import Mission
        from app.services import events
        async with api(), robots(("r-agv", True)) as db:
            await events._robot_online(online("r-agv"))
            await fleet.update_robot("r-agv", status="charging")

            async def queue(kind, source):
                async with db() as s:
                    m = Mission(robot_id="r-agv", kind=kind, status="queued", source=source, priority=1)
                    s.add(m)
                    await s.flush()
                    return m.id

            async def status(i):
                async with db() as s:
                    return (await s.get(Mission, i)).status
            auto = await queue("seed", "auto")
            await asyncio.to_thread(tasks._release_queued_missions)
            assert auto not in sent, "automatic work stays away from the charger"
            tow = await queue("tow", "recovery")
            await asyncio.to_thread(tasks._release_queued_missions)
            assert tow in sent and auto not in sent
            await fleet.set_estop(True)
            try:
                await asyncio.to_thread(tasks._release_queued_missions)
                assert [await status(i) for i in (auto, tow)] == ["failed", "failed"], "nothing waits for the release"
            finally:
                await fleet.set_estop(False)
    run(go)


@needs_stack
def test_a_tow_confirmed_just_before_the_emergency_stop_goes_back_to_the_operator():
    from app.workers import tasks

    async def go():
        from sqlalchemy import delete, select

        from app.models import Incident, Mission
        async with api() as client, robots(("r-1", True)) as db:
            async with db() as s:
                hard = Incident(robot_id="r-1", kind="motor_jam", title="jam", state="recovering", requires_tow=True)
                soft = Incident(robot_id="r-2", kind="sensor_glitch", title="glitch", state="open", requires_tow=False)
                s.add_all([hard, soft])
                await s.flush()
                ids = [hard.id, soft.id]
            c = client()
            await login(c, ROOT, ADMIN_PW)
            await fleet.set_estop(True)
            try:
                assert "emergency stop" in (await asyncio.to_thread(tasks.recovery_protocol.run, ids[0]))["error"]
                async with db() as s:
                    assert (await s.get(Incident, ids[0])).state == "acknowledged"
                    assert not (await s.execute(select(Mission.id).where(Mission.kind == "tow", Mission.status == "queued"))).first()
                assert (await c.post(f"/api/incidents/{ids[0]}/recover")).status_code == 409
                assert (await c.post(f"/api/incidents/{ids[1]}/recover")).status_code == 200, "a remote reset moves nothing"
            finally:
                await fleet.set_estop(False)
                async with db() as s:
                    await s.execute(delete(Incident).where(Incident.id.in_(ids)))
    run(go)


@needs_stack
def test_a_deleted_farm_does_not_hand_a_real_robot_to_the_twin(monkeypatch):
    async def go():
        from app.bridge.manager import BridgeManager
        async with api(), robots(("r-1", True)):
            b = BridgeManager()
            b.mode, started = "ros-connecting", []

            async def headless():
                started.append(1)
            monkeypatch.setattr(b, "_use_headless", headless)
            await fleet.remember_real("r-1", True, "s1")
            await fleet.set_fleet([])
            await b._beat(settle=False)
            assert not started and await b._real_in_use() == ["r-1"]
            await fleet.remember_real("r-1", False)
            await b._beat(settle=False)
            assert started
            await fleet.remember_real("r-1", True)
            await fleet.set_fleet([{"id": "r-9", "active": True}])      # this farm has no such robot: nobody could switch it off
            assert await b._real_in_use() == []
    run(go)


@needs_stack
def test_a_new_farm_has_a_real_robot_announce_itself_again(monkeypatch):
    """Activating a farm closes the incidents: a fault the robot still has must be reported again."""
    async def go():
        from types import SimpleNamespace

        from app.bridge.manager import BridgeManager
        from app.services import events
        async with api(), robots(("r-1", True)):
            before = await fleet.get_active_farm_id()
            b = BridgeManager()

            async def quiet(*a, **k):
                pass
            for name in ("dispatch_command", "_publish_status", "_reconcile_after_twin_reset", "_on_event"):
                monkeypatch.setattr(b, name, quiet)
            farm = SimpleNamespace(id="f-x", world_config={"robots": []}, centroid_lat=0.0, centroid_lng=0.0)
            row = {"id": "r-1", "active": True, "status": "idle"}
            try:
                await events._robot_online(online("r-1"))
                b.mode = "ros"
                await b.activate_farm(farm, [dict(row)])
                assert (await fleet.real_robots())["r-1"] == {"on": True, "session": ""}
                assert (await fleet.get_robot("r-1"))["manual_override"]

                # rosbridge comes up while the twin is being restarted: only one of them may run
                running = []

                async def stop():
                    running.clear()
                    await asyncio.sleep(0.05)
                b.twin.load_world, b.twin.stop, b.twin.start = lambda w: None, stop, lambda: running.append(1)
                for name in ("advertise", "subscribe", "publish"):
                    monkeypatch.setattr(b.ros, name, quiet)
                b.mode = "headless"
                job = asyncio.create_task(b.activate_farm(farm, [dict(row)]))
                while not b._switching.locked():
                    await asyncio.sleep(0)
                await asyncio.gather(job, b._ros_connected())
                assert b.mode == "ros" and not running
            finally:
                await fleet.set_active_farm_id(before)
    run(go)


def test_work_finished_while_the_world_loads_is_booked_afterwards(monkeypatch):
    from app.services.world_engine import KIND_OF_EVENT, WorldEngine

    async def go():
        w, booked = WorldEngine(), []

        async def work(kind, idx, robot_id, mission_id):
            booked.append(idx)
            return [{}]
        monkeypatch.setattr(w, "apply_work", work)
        async with w._lock:
            w.ready = False
            job = asyncio.create_task(w.on_work_event(next(iter(KIND_OF_EVENT)), "S-1", "r-1", None))
            await asyncio.sleep(0.01)
            assert not job.done()
            w.ready, w.idx = True, {"S-1": 0}
        assert await job == [{}] and booked == [[0]]
    asyncio.run(go())
