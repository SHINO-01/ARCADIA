"""Fleet state cache (Redis) and dashboard fan-out. Async flavour for the API process,
sync flavour for Celery workers. Postgres holds the durable copy (see persistence)."""
from __future__ import annotations

import json
import time
import uuid
from typing import Any

from redis.exceptions import WatchError

from app.core.redis import (
    CH_COMMANDS, CH_DASHBOARD, KEY_ACTIVE_FARM, KEY_DISPATCH_PAUSED, KEY_ESTOP, KEY_FLEET, KEY_PAUSED_BEFORE_STOP, KEY_REAL, KEY_WORLD_MODE,
    get_redis, get_sync_redis,
)
from app.core.config import settings
from app.schemas import Command

# ------------------------------------------------------------------ real robots
# The real-robot adapter announces itself with `real: true` (robot_online). KEY_REAL remembers it, whether the
# operator has it switched on, and the `session` of its last announcement; the fleet entry carries the flag `real`
# while the robot itself (not the headless twin) is in charge of that entry. Deleting a farm, a new plan or the
# twin taking over rewrite the fleet cache, never KEY_REAL.
# The rules below hold for real robots only: a simulated one may do everything.
SILENT_S = 5.0          # no telemetry for this long: no orders for it
OFFLINE_S = 10.0        # ... and for this long: shown as offline


def is_real(st: dict) -> bool:
    return bool(st.get("real"))


def is_silent(st: dict, after: float = SILENT_S) -> bool:
    return time.time() - float(st.get("last_seen") or 0) > after


def why_not(st: dict, world_mode: str | None) -> str:
    """Why a real robot must not be given an order now ('' when it may)."""
    if not is_real(st):
        return ""
    if world_mode == "simulation":
        return "the Simulation sandbox is open: go back to Real-time before sending a real robot anywhere"
    if is_silent(st):
        return "the robot is not connected: nothing has been heard from it for a while"
    return ""


async def real_robots() -> dict[str, dict]:
    return {k: json.loads(v) for k, v in (await get_redis().hgetall(KEY_REAL)).items()}


async def remember_real(robot_id: str, on: bool, session: str | None = None) -> None:
    """`session` None keeps the one that is stored."""
    if session is None:
        session = (await real_robots()).get(robot_id, {}).get("session", "")
    await get_redis().hset(KEY_REAL, robot_id, _dumps({"on": on, "session": session}))


async def forget_real(robot_id: str) -> None:
    await get_redis().hdel(KEY_REAL, robot_id)


def _dumps(o: Any) -> str:
    return json.dumps(o, separators=(",", ":"), default=str)


# ------------------------------------------------------------------ async (API process)
async def get_fleet() -> dict[str, dict]:
    raw = await get_redis().hgetall(KEY_FLEET)
    return {k: json.loads(v) for k, v in raw.items()}


async def get_robot(robot_id: str) -> dict | None:
    raw = await get_redis().hget(KEY_FLEET, robot_id)
    return json.loads(raw) if raw else None


async def update_robot(robot_id: str, broadcast: bool = True, **fields) -> dict:
    """Merge `fields` into the robot's entry. Tried again when somebody else wrote in between: telemetry
    once put a fault back that had just been cleared."""
    async with get_redis().pipeline() as p:
        while True:
            try:
                await p.watch(KEY_FLEET)
                state = _merged(robot_id, await p.hget(KEY_FLEET, robot_id), fields)
                p.multi()
                p.hset(KEY_FLEET, robot_id, _dumps(state))
                await p.execute()
                break
            except WatchError:
                continue
    if broadcast:
        await publish_dashboard({"t": "fleet", "robot": state})
    return state


def _merged(robot_id: str, raw: str | None, fields: dict) -> dict:
    return {**(json.loads(raw) if raw else {"id": robot_id}), **fields, "updated": time.time()}


async def set_fleet(robots: list[dict]) -> None:
    r = get_redis()
    await r.delete(KEY_FLEET)
    if robots:
        await r.hset(KEY_FLEET, mapping={rb["id"]: _dumps(rb) for rb in robots})
    await publish_dashboard({"t": "fleet_reset", "robots": robots})


async def publish_dashboard(msg: dict) -> None:
    await get_redis().publish(CH_DASHBOARD, _dumps(msg))


async def send_command(cmd: Command) -> str:
    cmd.command_id = cmd.command_id or uuid.uuid4().hex[:12]
    await get_redis().publish(CH_COMMANDS, cmd.model_dump_json())
    return cmd.command_id


async def get_active_farm_id() -> str | None:
    return await get_redis().get(KEY_ACTIVE_FARM)


async def set_active_farm_id(farm_id: str | None) -> None:
    r = get_redis()
    if farm_id:
        await r.set(KEY_ACTIVE_FARM, farm_id)
    else:
        await r.delete(KEY_ACTIVE_FARM)


async def is_dispatch_paused() -> bool:
    return not settings.auto_dispatch or (await get_redis().get(KEY_DISPATCH_PAUSED)) == "1"


async def is_estopped() -> bool:
    return (await get_redis().get(KEY_ESTOP)) == "1"


async def set_estop(engaged: bool, actor: str = "operator") -> None:
    """Fleet emergency stop: every robot halts and drops its mission, dispatch pauses, nothing moves
    until the stop is released. The `estop` command goes straight to the robots, not through the queue."""
    r = get_redis()
    if engaged:
        if not await is_estopped():     # pressed twice: the pause is our own by then
            await r.set(KEY_PAUSED_BEFORE_STOP, await r.get(KEY_DISPATCH_PAUSED) or "0")
        await r.set(KEY_ESTOP, "1")
        await r.set(KEY_DISPATCH_PAUSED, "1")
        await send_command(Command(kind="estop", payload={"by": actor}))
    else:
        if await is_estopped():
            await r.set(KEY_DISPATCH_PAUSED, await r.get(KEY_PAUSED_BEFORE_STOP) or "0")     # a queue paused before the stop stays paused
            await r.delete(KEY_ESTOP, KEY_PAUSED_BEFORE_STOP)
        await send_command(Command(kind="estop_release", payload={"by": actor}))
    await publish_dashboard({"t": "estop", "engaged": engaged, "by": actor})
    await publish_dashboard({"t": "dispatch", "paused": await is_dispatch_paused()})


def sync_estopped() -> bool:
    return get_sync_redis().get(KEY_ESTOP) == "1"


async def set_dispatch_paused(paused: bool) -> None:
    await get_redis().set(KEY_PAUSED_BEFORE_STOP if await is_estopped() else KEY_DISPATCH_PAUSED, "1" if paused else "0")
    await publish_dashboard({"t": "dispatch", "paused": await is_dispatch_paused()})


async def world_mode() -> str | None:
    return await get_redis().get(KEY_WORLD_MODE)


# ------------------------------------------------------------------ sync (Celery workers)
def sync_get_fleet() -> dict[str, dict]:
    raw = get_sync_redis().hgetall(KEY_FLEET)
    return {k: json.loads(v) for k, v in raw.items()}


def sync_update_robot(robot_id: str, broadcast: bool = True, **fields) -> dict:
    with get_sync_redis().pipeline() as p:
        while True:
            try:
                p.watch(KEY_FLEET)
                state = _merged(robot_id, p.hget(KEY_FLEET, robot_id), fields)
                p.multi()
                p.hset(KEY_FLEET, robot_id, _dumps(state))
                p.execute()
                break
            except WatchError:
                continue
    if broadcast:
        sync_publish_dashboard({"t": "fleet", "robot": state})
    return state


def sync_publish_dashboard(msg: dict) -> None:
    get_sync_redis().publish(CH_DASHBOARD, _dumps(msg))


def sync_send_command(cmd: Command) -> str:
    cmd.command_id = cmd.command_id or uuid.uuid4().hex[:12]
    get_sync_redis().publish(CH_COMMANDS, cmd.model_dump_json())
    return cmd.command_id


def sync_active_farm_id() -> str | None:
    return get_sync_redis().get(KEY_ACTIVE_FARM)


def sync_dispatch_paused() -> bool:
    return not settings.auto_dispatch or get_sync_redis().get(KEY_DISPATCH_PAUSED) == "1"


def sync_world_mode() -> str | None:
    return get_sync_redis().get(KEY_WORLD_MODE)
