"""Site suitability: is the drawn boundary actually farmland on flat ground?

Two checks, both from data the analysis already has or can get for free:
  land use  - buildings and roads inside the boundary from the imagery classification;
  terrain   - a grid of real elevations (Open-Meteo, Copernicus DEM 90 m) inside the boundary,
              fitted to a plane for the overall slope, plus the total relief.
The verdict is advisory: the planner still runs, but the dashboard shows the warning up front so a
field is not planned over a housing estate or a hillside by mistake.
"""
from __future__ import annotations

import json
import logging
import urllib.parse
import urllib.request

import numpy as np
from shapely.geometry import Point, Polygon, shape

from app.services.geo import Origin

log = logging.getLogger("arcadia.site")

ELEVATION_URL = "https://api.open-meteo.com/v1/elevation"
GRID_N = 7                      # 7 x 7 samples over the bounding box, kept where inside the polygon
FLAT_SLOPE_PCT = 2.0            # below this a field is flat for robots and drainage
GENTLE_SLOPE_PCT = 6.0          # up to this the layout still works (contour beds advised)


def elevation_grid(boundary: dict, lat: float, lon: float, n: int = GRID_N) -> list[dict]:
    """Real elevations on a grid inside the boundary: [{x, y, z}] in field metres."""
    poly: Polygon = shape(boundary["geometry"] if "geometry" in boundary else boundary)
    minx, miny, maxx, maxy = poly.bounds
    lons = np.linspace(minx, maxx, n)
    lats = np.linspace(miny, maxy, n)
    pts = [(la, lo) for la in lats for lo in lons if poly.buffer(1e-5).contains(Point(lo, la))]
    if len(pts) < 4:   # a thin or tiny polygon: fall back to the centroid and bbox corners
        pts = [(lat, lon)] + [(la, lo) for la in (miny, maxy) for lo in (minx, maxx)]
    q = urllib.parse.urlencode({"latitude": ",".join(f"{la:.5f}" for la, _ in pts), "longitude": ",".join(f"{lo:.5f}" for _, lo in pts)})
    with urllib.request.urlopen(f"{ELEVATION_URL}?{q}", timeout=20) as r:
        z = json.load(r)["elevation"]
    org = Origin(lat, lon)
    return [{"x": round(x, 1), "y": round(y, 1), "z": float(zz)} for (la, lo), zz in zip(pts, z) for x, y in [org.to_xy(la, lo)]]


def terrain_summary(grid: list[dict]) -> dict:
    """Overall slope from a least-squares plane and the relief inside the boundary."""
    if len(grid) < 3:
        return {"slope_pct": 0.0, "aspect_deg": 0.0, "relief_m": 0.0, "samples": len(grid)}
    x = np.array([g["x"] for g in grid]); y = np.array([g["y"] for g in grid]); z = np.array([g["z"] for g in grid])
    A = np.c_[x, y, np.ones_like(x)]
    (a, b, _), *_ = np.linalg.lstsq(A, z, rcond=None)
    slope = float(np.hypot(a, b) * 100)
    aspect = float((np.degrees(np.arctan2(-a, -b)) + 360) % 360)   # downhill direction, compass
    return {"slope_pct": round(slope, 2), "aspect_deg": round(aspect), "relief_m": round(float(z.max() - z.min()), 1),
            "z_min": float(z.min()), "z_max": float(z.max()), "samples": len(grid)}


def assess(boundary: dict, lat: float, lon: float, imagery: dict | None, area_m2: float) -> dict:
    """The verdict shown in the farm wizard: land use, terrain, warnings."""
    img = imagery or {}
    obstacles = img.get("obstacles") or []
    roads = img.get("roads") or []
    buildings_in = [o for o in obstacles if o.get("kind") == "building" and o.get("inside")]
    built_m2 = sum(float(o.get("area_m2") or 0) for o in buildings_in)
    built_pct = 100 * built_m2 / max(area_m2, 1)
    roads_in = [r for r in roads if r.get("inside")]
    road_km_in = sum(float(r.get("length_m") or 0) for r in roads_in) / 1000
    road_density = road_km_in / max(area_m2 / 1e6, 1e-6)     # km of road per km²; a street grid is > 10
    water_in = sum(1 for o in obstacles if o.get("kind") == "water" and o.get("inside"))
    trees_in = sum(1 for o in obstacles if o.get("kind") == "trees" and o.get("inside"))

    if img.get("error") or not obstacles and not roads and "veg_cover_pct" not in img:
        land_use = "unknown"
    elif len(buildings_in) >= 8 or built_pct >= 4 or road_density >= 10:
        land_use = "built_up"
    elif len(buildings_in) >= 3 or built_pct >= 1 or road_density >= 5:
        land_use = "mixed"
    else:
        land_use = "farmland"

    terrain: dict = {"source": "Open-Meteo elevation (Copernicus DEM 90 m)"}
    try:
        grid = elevation_grid(boundary, lat, lon)
        terrain |= terrain_summary(grid)
        terrain["grid"] = grid
    except Exception as e:  # noqa: BLE001
        log.warning("elevation lookup failed: %s", e)
        terrain |= {"error": str(e), "slope_pct": None, "relief_m": None}
    slope = terrain.get("slope_pct")
    relief = terrain.get("relief_m") or 0
    if slope is None:
        terrain_class = "unknown"
    elif slope < FLAT_SLOPE_PCT and relief < 8:
        terrain_class = "flat"
    elif slope < GENTLE_SLOPE_PCT and relief < 20:
        terrain_class = "gentle"
    else:
        terrain_class = "steep"

    warnings: list[str] = []
    if land_use == "built_up":
        warnings.append(f"Built-up area: {len(buildings_in)} buildings and {road_km_in:.1f} km of road inside the boundary. Draw the field over farmland.")
    elif land_use == "mixed":
        warnings.append(f"{len(buildings_in)} buildings and {len(roads_in)} roads inside the boundary; the layout will route around them.")
    if terrain_class == "steep":
        warnings.append(f"Steep ground: {slope:.1f}% slope, {relief:.0f} m of relief. Ground robots and drainage need flat land.")
    elif terrain_class == "gentle":
        warnings.append(f"Gentle slope ({slope:.1f}%): beds should follow the contour; the layout uses the downhill direction for drainage.")
    if water_in:
        warnings.append(f"{water_in} water body inside the boundary." if water_in == 1 else f"{water_in} water bodies inside the boundary.")
    ok = land_use in ("farmland", "unknown") and terrain_class in ("flat", "gentle", "unknown")
    summary = (f"{ {'farmland': 'Farmland', 'mixed': 'Mixed land use', 'built_up': 'Built-up area', 'unknown': 'Land use unknown'}[land_use] }, "
               f"{ {'flat': 'flat', 'gentle': 'gently sloping', 'steep': 'steep', 'unknown': 'terrain unknown'}[terrain_class] }"
               + (f" ({slope:.1f}% slope, {relief:.0f} m relief)" if slope is not None else ""))
    return {"ok": ok, "land_use": land_use, "terrain_class": terrain_class, "summary": summary, "warnings": warnings,
            "buildings_inside": len(buildings_in), "built_pct": round(built_pct, 2), "roads_inside": len(roads_in),
            "road_km_per_km2": round(road_density, 1), "water_inside": water_in, "trees_inside": trees_in,
            "terrain": {k: v for k, v in terrain.items() if k != "grid"}, "elevation_grid": terrain.get("grid", [])}
