"""Keep-out and slow zones: operator-drawn polygons the robots must respect.

  keepout  nothing drives inside; routes go round it (its track legs leave the routing graph) and a
           robot that finds itself inside stops with a `geofence` fault
  slow     a speed cap (m/s) inside the polygon

Zones live in Postgres per farm and are mirrored to Redis (`arcadia:zones:<farm_id>`) so the API,
the Celery dispatcher and the simulation bridge all read the same set without a database round
trip, and are broadcast to the robots as a `zones` command whenever they change.
"""
from __future__ import annotations

import json
import logging

from redis.exceptions import RedisError

from shapely.geometry import Polygon
from sqlalchemy import select

from app.core.db import session_scope
from app.core.redis import KEY_ZONES, get_redis, get_sync_redis
from app.models import Farm, Zone
from app.schemas import Command
from app.services import fleet
from app.services.geo import Origin


log = logging.getLogger("arcadia.zones")


def zone_dict(z: Zone, origin: Origin) -> dict:
    xy = [[round(x, 3), round(y, 3)] for x, y in (origin.to_xy(lat, lng) for lng, lat in z.polygon)]
    return {"id": z.id, "kind": z.kind, "name": z.name, "speed_mps": z.speed_mps, "lnglat": z.polygon, "xy": xy}


async def publish(farm: Farm) -> list[dict]:
    """Mirror the farm's zones to Redis and tell the robots. Returns the zones as sent."""
    origin = Origin(farm.centroid_lat, farm.centroid_lng)
    async with session_scope() as s:
        rows = (await s.execute(select(Zone).where(Zone.farm_id == farm.id).order_by(Zone.created_at))).scalars().all()
        zones = [zone_dict(z, origin) for z in rows]
    await get_redis().set(KEY_ZONES.format(farm_id=farm.id), json.dumps(zones))
    await fleet.send_command(Command(kind="zones", payload={"farm_id": farm.id, "zones": zones}))
    await fleet.publish_dashboard({"t": "zones", "farm_id": farm.id, "zones": zones})
    return zones


def sync_zones(farm_id: str) -> list[dict]:
    """Zones from the Redis cache; none when Redis is unreachable (routing then uses the full network,
    the API/robots still enforce keep-outs when they can) - keeps planning usable in tests and outages."""
    try:
        raw = get_sync_redis().get(KEY_ZONES.format(farm_id=farm_id))
    except RedisError as e:
        log.warning("zones cache unavailable (%s): routing without keep-outs", e)
        return []
    return json.loads(raw) if raw else []


async def zones(farm_id: str) -> list[dict]:
    raw = await get_redis().get(KEY_ZONES.format(farm_id=farm_id))
    return json.loads(raw) if raw else []


def keepout_polygons(zs: list[dict]) -> list[Polygon]:
    out = []
    for z in zs:
        if z.get("kind") == "keepout" and len(z.get("xy", [])) >= 3:
            p = Polygon(z["xy"])
            if p.is_valid and not p.is_empty:
                out.append(p)
    return out


def inside_keepout(zs: list[dict], x: float, y: float) -> dict | None:
    for z in zs:
        if z.get("kind") == "keepout" and len(z.get("xy", [])) >= 3 and Polygon(z["xy"]).covers(__import__("shapely.geometry", fromlist=["Point"]).Point(x, y)):
            return z
    return None
