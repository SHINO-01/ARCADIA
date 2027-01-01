"""Keep-out and slow zones of the active farm."""
from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from shapely.geometry import Polygon
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import get_session
from app.models import Farm, Zone
from app.services import fleet
from app.services import zones as zone_svc
from app.services.geo import Origin

router = APIRouter(prefix="/zones", tags=["zones"])


class ZoneIn(BaseModel):
    kind: Literal["keepout", "slow"] = "keepout"
    name: str = Field(default="", max_length=64)
    polygon: list[Annotated[list[float], Field(min_length=2, max_length=3)]] = Field(min_length=3, max_length=200, description="[[lng, lat], ...] ring")
    speed_mps: float | None = Field(default=None, ge=0.1, le=10.0)


async def _active_farm(s: AsyncSession) -> Farm:
    fid = await fleet.get_active_farm_id()
    farm = await s.get(Farm, fid) if fid else None
    if farm is None:
        raise HTTPException(409, "no active farm")
    return farm


@router.get("")
async def list_zones(s: AsyncSession = Depends(get_session)):
    farm = await _active_farm(s)
    return await zone_svc.zones(farm.id) or await zone_svc.publish(farm)


@router.post("", status_code=201)
async def create_zone(body: ZoneIn, s: AsyncSession = Depends(get_session)):
    farm = await _active_farm(s)
    ring = [[float(p[0]), float(p[1])] for p in body.polygon]
    if ring[0] != ring[-1]:
        ring.append(ring[0])
    shape = Polygon([Origin(farm.centroid_lat, farm.centroid_lng).to_xy(lat, lng) for lng, lat in ring])
    if not shape.is_valid:
        raise HTTPException(422, "the outline crosses itself: place the corners in order round the area")
    if shape.area < 0.25:
        raise HTTPException(422, "the zone has no area")
    z = Zone(farm_id=farm.id, kind=body.kind, name=body.name or f"{body.kind} zone", polygon=ring,
             speed_mps=body.speed_mps if body.kind == "slow" else None)
    s.add(z)
    await s.commit()
    await s.refresh(z)
    zs = await zone_svc.publish(farm)
    return next(x for x in zs if x["id"] == z.id)


@router.delete("/{zone_id}")
async def delete_zone(zone_id: str, s: AsyncSession = Depends(get_session)):
    farm = await _active_farm(s)
    z = (await s.execute(select(Zone).where(Zone.id == zone_id, Zone.farm_id == farm.id))).scalar_one_or_none()
    if z is None:
        raise HTTPException(404, "zone not found")
    await s.delete(z)
    await s.commit()
    await zone_svc.publish(farm)
    return {"ok": True}
