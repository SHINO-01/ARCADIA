"""The API against a real PostgreSQL/TimescaleDB and Redis: sign-in, sessions, audit log, export.

Needs ARCADIA_TEST_STACK=1 and ARCADIA_DATABASE_URL / ARCADIA_REDIS_URL pointing at a disposable, migrated
stack (CI does this): the tests delete all users and audit rows.
"""
import asyncio
import json
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timezone

import httpx
import pytest

pytestmark = pytest.mark.skipif(os.environ.get("ARCADIA_TEST_STACK") != "1", reason="needs a disposable Postgres and Redis (ARCADIA_TEST_STACK=1)")
ADMIN_PW, ROOT = "test-" + secrets.token_hex(6), "root"


@asynccontextmanager
async def api():
    from sqlalchemy import delete

    from app.core import auth
    from app.core.db import async_engine, session_scope
    from app.core.redis import get_redis
    from app.main import app
    from app.models import AuditLog, User
    auth.settings.auth_required = True
    for t in (auth.login_by_address, auth.password_by_user):
        t._tries.clear()
    auth.forget_sessions()
    async with session_scope() as s:
        await s.execute(delete(AuditLog))
        await s.execute(delete(User))
        s.add(User(username=ROOT, password_hash=auth.hash_password(ADMIN_PW), role="admin"))
    clients = []

    def client(address="10.0.0.1", **kw):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(address, 1234)), base_url="http://test", **kw)
        clients.append(c)
        return c
    try:
        yield client
    finally:
        for c in clients:
            await c.aclose()
        await get_redis().aclose()
        import app.core.redis as r
        for name, v in list(vars(r).items()):      # a new event loop per test needs a new client
            if type(v).__module__.startswith("redis.asyncio"):
                setattr(r, name, None)
        await async_engine.dispose()


async def login(c, user, pw):
    return await c.post("/api/auth/login", json={"username": user, "password": pw})


def run(coro):
    asyncio.run(coro())


def test_passwords_never_reach_the_audit_log_or_the_live_channel():
    async def go():
        from app.core.redis import CH_DASHBOARD, get_redis
        async with api() as client:
            ps = get_redis().pubsub()
            await ps.subscribe(CH_DASHBOARD)
            admin, viewer = client(), client()
            new_pw, wrong = "viewer-" + secrets.token_hex(6), "typo-" + secrets.token_hex(6)
            assert (await login(admin, ROOT, wrong)).status_code == 401
            assert (await login(admin, ROOT, ADMIN_PW)).status_code == 200
            assert (await admin.post("/api/auth/users", json={"username": "vera", "password": new_pw, "role": "viewer"})).status_code == 201
            assert (await login(viewer, "vera", new_pw)).status_code == 200
            r = await viewer.get("/api/audit")
            assert r.status_code == 200 and any(x["action"] == "POST /api/auth/users" for x in r.json())
            live = ""
            while m := await ps.get_message(timeout=0.5):
                live += json.dumps(m, default=str)
            assert "audit" in live
            for text in (r.text, live):
                assert not any(p in text for p in (ADMIN_PW, new_pw, wrong))
            await ps.aclose()
    run(go)


def test_sessions_end_when_they_should():
    async def go():
        from app.core.auth import COOKIE
        async with api() as client:
            admin, op = client(), client()
            await login(admin, ROOT, ADMIN_PW)
            uid = (await admin.post("/api/auth/users", json={"username": "olga", "password": "first-password", "role": "operator"})).json()["id"]

            async def works(token):
                return (await client(cookies={COOKIE: token}).get("/api/farms")).status_code == 200
            assert (await login(op, "olga", "first-password")).status_code == 200
            old = op.cookies[COOKIE]
            assert await works(old)
            assert (await op.post("/api/auth/logout")).status_code == 200
            assert not await works(old)                                        # signing out ends the session itself
            await login(op, "olga", "first-password")
            old, r = op.cookies[COOKIE], await op.post("/api/auth/password", json={"current": "first-password", "new": "second-password"})
            assert r.status_code == 200 and not await works(old) and await works(op.cookies[COOKIE])
            assert (await op.post("/api/auth/password", json={"current": "nope", "new": "third-password"})).status_code == 403
            assert (await login(client(), "olga", "first-password")).status_code == 401
            assert (await admin.patch(f"/api/auth/users/{uid}", json={"role": "viewer"})).status_code == 200
            assert not await works(op.cookies[COOKIE])                         # a new role needs a new sign-in
            await login(op, "olga", "second-password")
            assert (await op.post("/api/missions/queue/pause")).status_code == 403
            assert (await admin.delete(f"/api/auth/users/{uid}")).status_code == 200
            assert not await works(op.cookies[COOKIE])
            me = (await admin.get("/api/auth/session")).json()["user"]["id"]
            assert (await admin.patch(f"/api/auth/users/{me}", json={"role": "viewer"})).status_code == 409
    run(go)


def test_guessing_is_throttled_and_forged_cookies_fail():
    async def go():
        import base64
        import hashlib
        import hmac
        from app.core.auth import COOKIE
        async with api() as client:
            c = client()
            for i in range(15):
                assert (await login(c, ROOT, f"guess-{i}")).status_code == 401
            assert (await login(c, ROOT, ADMIN_PW)).status_code == 200           # guesses at an account do not lock its owner out
            codes = [r.status_code for r in await asyncio.gather(*(login(c, ROOT, f"guess-{i}") for i in range(30)))]
            assert codes.count(401) == 5 and codes.count(429) == 25              # parallel ones count too, and signing in reset nothing
            assert (await login(c, ROOT, ADMIN_PW)).status_code == 429
            assert (await login(client("10.0.0.2"), ROOT, ADMIN_PW)).status_code == 200      # only the guessing address waits

            changes = [r.status_code for r in await asyncio.gather(*(
                c.post("/api/auth/password", json={"current": f"guess-{i}", "new": "new-password"}) for i in range(20)))]
            assert changes.count(403) == 10 and changes.count(429) == 10

            def b64(b):
                return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
            body = b64(json.dumps({"sub": "ghost", "name": "ghost", "role": "admin", "ver": 0, "jti": "x", "exp": 9999999999}).encode())
            sig = b64(hmac.new(b"change-me-arcadia-dev-secret", body.encode(), hashlib.sha256).digest())
            forged = client(cookies={COOKIE: f"{body}.{sig}"})
            assert (await forged.get("/api/auth/users")).status_code == 401
            assert (await forged.get("/api/auth/check")).status_code == 401
            assert (await client().get("/api/health")).status_code == 200
    run(go)


def test_every_action_leaves_an_audit_row():
    async def go():
        async with api() as client:
            admin = client()
            await login(admin, ROOT, ADMIN_PW)
            bodies = [b'{"x":"\\u0000"}', b'{"x":"\\ud800"}', b'{"x":NaN}', b"[" * 100_000, b'{"x":1}']      # PostgreSQL refuses the first three
            for n, body in enumerate(bodies, 1):
                assert (await admin.post("/api/missions/queue/resume", content=body)).status_code == 200
                rows = [x for x in (await admin.get("/api/audit")).json() if x["action"].endswith("/queue/resume")]
                assert len(rows) == n and all(x["actor"] == ROOT and x["ok"] for x in rows), body
    run(go)


def test_records_csv_lists_completed_work():
    async def go():
        from sqlalchemy import delete

        from app.core.db import session_scope
        from app.models import Farm, Mission
        async with api() as client:
            admin = client()
            await login(admin, ROOT, ADMIN_PW)
            ring = [[-120.2553, 36.9245], [-120.2514, 36.9245], [-120.2514, 36.9287], [-120.2553, 36.9287], [-120.2553, 36.9245]]
            fid = (await admin.post("/api/farms", json={"name": "Export test", "boundary": {"type": "Polygon", "coordinates": [ring]}})).json()["id"]
            try:
                async with session_scope() as s:
                    for kind, status in (("seed", "done"), ("weed", "failed"), ("spray", "running")):
                        s.add(Mission(farm_id=fid, kind=kind, status=status, source="auto", priority=5, completed_at=datetime.now(timezone.utc)))
                lines = (await admin.get(f"/api/farms/{fid}/records.csv")).text.splitlines()
                assert len(lines) == 3 and any(",seed," in x and ",done," in x for x in lines) and any(",weed," in x for x in lines)
            finally:
                async with session_scope() as s:
                    await s.execute(delete(Mission).where(Mission.farm_id == fid))
                    await s.execute(delete(Farm).where(Farm.id == fid))
    run(go)


def test_an_order_the_operator_replaced_is_cancelled_not_failed():
    async def go():
        from sqlalchemy import delete, select

        from app.core.db import session_scope
        from app.models import Mission
        from app.schemas import SimEvent
        from app.services.events import _mission_status
        async with api():
            ids = {}
            async with session_scope() as s:
                for reason in ("cancelled", "stuck"):
                    m = Mission(kind="goto", status="running", source="operator", priority=1)
                    s.add(m)
                    await s.flush()
                    ids[reason] = m.id
            try:
                for reason, mid in ids.items():
                    await _mission_status(SimEvent(kind="mission_failed", mission_id=mid, payload={"reason": reason}), "failed")
                async with session_scope() as s:
                    got = {m.id: m for m in (await s.execute(select(Mission).where(Mission.id.in_(ids.values())))).scalars()}
                    assert got[ids["cancelled"]].status == "cancelled" and got[ids["cancelled"]].completed_at
                    assert got[ids["stuck"]].status == "failed"
            finally:
                async with session_scope() as s:
                    await s.execute(delete(Mission).where(Mission.id.in_(ids.values())))
    run(go)


def test_a_second_breakdown_is_towed_too(monkeypatch):
    """The AGV powers down after a tow: once it did so with another tow waiting, and that unit stayed stranded."""
    from app.workers import tasks
    sent, started = [], []
    monkeypatch.setattr(tasks, "sync_send_command", lambda c: sent.append((c.kind, c.robot_id, c.payload)))
    monkeypatch.setattr(tasks.dispatch_mission, "apply_async", lambda args, countdown=0: started.append(args[0]))
    monkeypatch.setattr(tasks, "sync_update_robot", lambda *a, **k: None)
    monkeypatch.setattr(tasks, "sync_estopped", lambda: False)
    monkeypatch.setattr(tasks, "_refresh_tow", lambda s, m, fleet: "")

    async def go():
        from sqlalchemy import delete

        from app.core.db import session_scope
        from app.models import Mission
        from app.schemas import SimEvent
        from app.services import events
        powered, rid = [], "agv-test"

        async def send(c):
            powered.append(c.kind)

        async def robot(_):
            return {"type": "logistics_agv", "status": "towing"}

        async def quiet(*a, **k):
            pass
        monkeypatch.setattr(events.fleet, "send_command", send)
        monkeypatch.setattr(events.fleet, "get_robot", robot)
        monkeypatch.setattr(events.fleet, "update_robot", quiet)
        async with api():
            async with session_scope() as s:
                ms = [Mission(robot_id=rid, kind="tow", status=st, source="recovery", priority=0) for st in ("running", "queued", "queued")]
                s.add_all(ms)
                await s.flush()
                ids = [m.id for m in ms]
            try:
                done = SimEvent(kind="mission_complete", robot_id=rid, mission_id=ids[0], payload={"kind": "tow"})
                await events._mission_status(done, "done")
                assert "set_active" not in powered, "powered off with two tows waiting"
                monkeypatch.setattr(tasks, "sync_get_fleet", lambda: {rid: {"status": "offline"}})
                out = await asyncio.to_thread(tasks._release_queued_missions)
                assert len(out) == 1 and started == out, "one tow at a time"
                assert sent == [("set_active", rid, {"active": True})]
            finally:
                async with session_scope() as s:
                    await s.execute(delete(Mission).where(Mission.id.in_(ids)))
    run(go)


def test_tows_queue_up_and_a_lost_one_returns_to_the_operator(monkeypatch):
    """Two confirmed breakdowns: one tow at a time, none twice, a waiting tow is cancelled without stopping the
    running one, and a tow that ends early makes its incident confirmable again."""
    from app.workers import tasks
    fleet_state, sent, told = {}, [], []
    monkeypatch.setattr(tasks, "sync_get_fleet", lambda: fleet_state)
    monkeypatch.setattr(tasks, "sync_send_command", lambda c: sent.append(c))
    monkeypatch.setattr(tasks, "sync_publish_dashboard", told.append)
    monkeypatch.setattr(tasks, "sync_update_robot", lambda rid, **k: fleet_state.setdefault(rid, {}).update(k))
    monkeypatch.setattr(tasks, "sync_estopped", lambda: False)
    monkeypatch.setattr(tasks, "sync_dispatch_paused", lambda: False)
    monkeypatch.setattr(tasks.dispatch_mission, "apply_async", lambda args, countdown=0: tasks.dispatch_mission.run(*args))
    monkeypatch.setattr(tasks.dispatcher, "ground_route",
                        lambda farm, sx, sy, tx, ty, slack=5.0: ([{"x": tx, "y": ty, "z": 0.0}], 1.0))

    async def go():
        from sqlalchemy import delete, select

        from app.core.db import session_scope
        from app.models import Farm, Incident, Infrastructure, Mission, Robot
        cancels = []

        async def send(c):
            cancels.append(c)

        async def quiet(*a, **k):
            pass
        async with api() as client:
            from app.api import missions as missions_api
            monkeypatch.setattr(missions_api.fleet, "send_command", send)
            monkeypatch.setattr(missions_api.fleet, "update_robot", quiet)
            async with session_scope() as s:
                farm = Farm(name="Tow test", boundary={}, centroid_lat=0.0, centroid_lng=0.0, area_m2=1.0)
                s.add(farm)
                await s.flush()
                fid = farm.id
                s.add_all([Robot(id="t-agv", farm_id=fid, type="logistics_agv", name="Atlas", status="offline", active=False),
                           Robot(id="t-1", farm_id=fid, type="seeder_ugv", name="Gaia", x=10.0, home_dock="dock-1"),
                           Robot(id="t-2", farm_id=fid, type="cropcare_ugv", name="Aegis", x=20.0, home_dock="dock-1"),
                           Infrastructure(farm_id=fid, kind="repair_station", slug="repair-1", lat=0.0, lng=0.0, x=5.0, y=0.0)])
                incs = [Incident(farm_id=fid, robot_id=r, kind="motor_jam", title="jam", state="recovering", requires_tow=True) for r in ("t-1", "t-2")]
                s.add_all(incs)
                await s.flush()
                first, second = [i.id for i in incs]
            fleet_state.update({"t-agv": {"status": "offline", "x": 0.0, "y": 0.0}, "t-1": {"x": 10.0, "y": 0.0}, "t-2": {"x": 20.0, "y": 0.0}})

            async def recover(i):
                return await asyncio.to_thread(tasks.recovery_protocol.run, i)

            async def tows():
                async with session_scope() as s:
                    ms = (await s.execute(select(Mission).where(Mission.farm_id == fid).order_by(Mission.created_at))).scalars().all()
                    states = dict((await s.execute(select(Incident.id, Incident.state).where(Incident.farm_id == fid))).all())
                    return {m.payload["incident_id"]: m for m in ms}, len(ms), states
            try:
                assert (await recover(first))["started"] and not (await recover(second))["started"]
                assert "skipped" in await recover(first), "the same breakdown was given a second tow"
                by, n, _ = await tows()
                assert n == 2 and by[first].status == "dispatched" and by[second].status == "queued"
                assert [c.payload["mission_id"] for c in sent if c.kind == "tow"] == [by[first].id], "two tows went out at once"
                p = by[first].payload
                assert p["dropoff"] == "repair-1" and by[first].waypoints[p["pickup_index"]]["x"] == 10.0
                # even when asked directly, a busy robot is not given a second order
                assert (await asyncio.to_thread(tasks.dispatch_mission.run, by[second].id)) == {"skipped": "busy"}
                # cancelling the waiting tow leaves the running one alone ...
                c = client()
                await login(c, ROOT, ADMIN_PW)
                assert (await c.post(f"/api/missions/{by[second].id}/cancel")).status_code == 200
                assert not cancels
                # ... and its breakdown can be confirmed again, as can one whose running tow fails
                async with session_scope() as s:
                    (await s.get(Mission, by[first].id)).status = "failed"
                await asyncio.to_thread(tasks._release_queued_missions)
                assert set((await tows())[2].values()) == {"acknowledged"}
                assert {t["id"] for t in told if t["t"] == "incident" and t["state"] == "acknowledged"} == {first, second}
                # a tow whose unit runs again before its turn is dropped
                fleet_state["t-agv"].update(status="towing")
                await recover(first)
                async with session_scope() as s:
                    (await s.get(Incident, first)).state = "resolved"
                fleet_state["t-agv"].update(status="idle")
                assert await asyncio.to_thread(tasks._release_queued_missions) == []
                # an AGV with a fault of its own is not sent
                fleet_state["t-agv"]["fault"] = {"kind": "motor_jam"}
                assert "error" in await recover(second)
                assert (await tows())[2][second] == "acknowledged"
            finally:
                async with session_scope() as s:
                    for model in (Mission, Incident, Robot, Infrastructure):
                        await s.execute(delete(model).where(model.farm_id == fid))
                    await s.execute(delete(Farm).where(Farm.id == fid))
    run(go)


def test_zones_reach_a_twin_that_has_just_started(monkeypatch):
    """After a restart (or a lost Redis) the robots drove through zones that were still on the map."""
    from .farmkit import demo

    async def go():
        from sqlalchemy import delete

        from app.bridge.manager import BridgeManager
        from app.core.db import session_scope
        from app.core.redis import KEY_ZONES, get_redis
        from app.models import Farm, Zone
        from app.services import fleet
        from app.services import zones as zone_svc
        async with api():
            d = demo()
            async with session_scope() as s:
                farm = Farm(name="Zone test", boundary={}, centroid_lat=0.0, centroid_lng=0.0, area_m2=1.0, status="active", world_config=d.world)
                s.add(farm)
                await s.flush()
                fid = farm.id
                deg = 1 / 111_320
                s.add(Zone(farm_id=fid, kind="keepout", name="z", polygon=[[4 * deg, -deg], [6 * deg, -deg], [6 * deg, deg], [4 * deg, deg], [4 * deg, -deg]]))
            try:
                b = BridgeManager()
                b.twin.start = lambda: None
                await get_redis().delete(KEY_ZONES.format(farm_id=fid))
                await fleet.set_active_farm_id(fid)
                await b._load_active_farm()
                monkeypatch.setattr(b, "_reconcile_after_twin_reset", lambda: asyncio.sleep(0))
                await b._use_headless()
                assert [z["name"] for z in b.twin.zones] == ["z"] and await zone_svc.zones(fid)
            finally:
                await fleet.set_active_farm_id(None)
                async with session_scope() as s:
                    await s.execute(delete(Zone).where(Zone.farm_id == fid))
                    await s.execute(delete(Farm).where(Farm.id == fid))
    run(go)


def test_a_breakdown_is_not_reset_away_and_a_cancel_beats_the_start(monkeypatch):
    async def go():
        from sqlalchemy import delete

        from app.core.db import session_scope
        from app.models import Incident, Mission, Robot
        from app.schemas import SimEvent
        from app.services import events, fleet
        sent = []

        async def send(c):
            sent.append((c.kind, c.robot_id))
        monkeypatch.setattr(fleet, "send_command", send)
        async with api() as client:
            async with session_scope() as s:
                s.add(Robot(id="b-1", type="logistics_agv", name="Atlas", status="idle", active=True))
                soft = Incident(robot_id="b-1", kind="sensor_glitch", title="glitch", state="open", requires_tow=False)
                hard = Incident(robot_id="b-1", kind="motor_jam", title="jam", state="open", requires_tow=True)
                m = Mission(robot_id="b-1", kind="goto", status="cancelled", source="operator", priority=1, result={"reason": "a new zone"})
                waiting = Mission(robot_id="b-1", kind="tow", status="queued", source="recovery", priority=0)
                s.add_all([soft, hard, m, waiting])
                await s.flush()
                ids = soft.id, hard.id, m.id, waiting.id
            try:
                c = client()
                await login(c, ROOT, ADMIN_PW)
                assert (await c.post(f"/api/incidents/{ids[0]}/recover")).status_code == 409 and not sent
                async with session_scope() as s:
                    (await s.get(Incident, ids[1])).state = "resolved"
                assert (await c.post(f"/api/incidents/{ids[0]}/recover")).status_code == 200 and sent == [("clear_fault", "b-1")]
                # the robot reports the start of an order that was cancelled meanwhile: it is told again
                await events._mission_status(SimEvent(kind="mission_started", robot_id="b-1", mission_id=ids[2]), "running")
                assert sent[-1] == ("cancel", "b-1")
                await events._mission_status(SimEvent(kind="mission_failed", robot_id="b-1", mission_id=ids[2], payload={"reason": "cancelled"}), "failed")
                async with session_scope() as s:
                    assert (await s.get(Mission, ids[2])).result == {"reason": "a new zone"}
                # switched off by hand: the waiting tow must not wake it
                assert (await c.post("/api/fleet/b-1/power?active=false")).status_code == 200
                async with session_scope() as s:
                    assert (await s.get(Mission, ids[2])).status == "cancelled" and (await s.get(Mission, ids[3])).status == "cancelled"
            finally:
                async with session_scope() as s:
                    await s.execute(delete(Mission).where(Mission.robot_id == "b-1"))
                    await s.execute(delete(Incident).where(Incident.robot_id == "b-1"))
                    await s.execute(delete(Robot).where(Robot.id == "b-1"))
    run(go)


def test_two_writers_do_not_undo_each_other_in_the_fleet_cache():
    async def go():
        from app.services import fleet
        async with api():
            await fleet.set_fleet([{"id": "c-1", "fault": {"kind": "motor_jam"}}])
            try:
                await asyncio.gather(*(fleet.update_robot("c-1", broadcast=False, **{f"k{i}": i}) for i in range(20)),
                                     asyncio.to_thread(fleet.sync_update_robot, "c-1", False, fault=None))
                got = await fleet.get_robot("c-1")
                assert got["fault"] is None and all(got[f"k{i}"] == i for i in range(20))
            finally:
                await fleet.set_fleet([])
    run(go)
