"""Pre-flight check of a planned farm: a 0-100 scene quality score before it goes live.

Each check earns its weight (partially, for fractions). The farm passes at PASS_SCORE. The checks
are the things that have actually gone wrong in layouts: fragmented tracks, unreachable beds,
tracks over crop, overlapping beds, yard pads too close, robots spawned off their pad.
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

from app.services.layout import Track, components
from app.services.track_network import _key

PASS_SCORE = 85
MIN_LANE_WIDTH = 2.0      # m, the widest vehicle plus margin
MIN_HEADLAND_WIDTH = 6.0  # m, room to turn
PAD_GAP_M = 6.0           # m between yard pad centres


def section_polygon(s: dict) -> Polygon:
    """A section's rectangle from its centre, length, width and bed angle (world-config sections carry no ring)."""
    if len(s.get("polygon", [])) >= 4:
        return Polygon(s["polygon"])
    c, sn = math.cos(float(s["angle"])), math.sin(float(s["angle"]))
    hl, hw, x, y = float(s["length"]) / 2, float(s["width"]) / 2, float(s["x"]), float(s["y"])
    return Polygon([(x + u * c - v * sn, y + u * sn + v * c) for u, v in ((-hl, -hw), (hl, -hw), (hl, hw), (-hl, hw))])


def _check(cid: str, label: str, weight: int, frac: float, detail: str) -> dict:
    frac = max(0.0, min(1.0, frac))
    return {"id": cid, "label": label, "weight": weight, "earned": round(weight * frac, 1), "ok": frac >= 0.999, "detail": detail}


def validate_world(world: dict) -> dict:
    tracks = [Track(id=t["id"], kind=t["kind"], width=float(t.get("width", 2.4)), coords=t["coords"]) for t in world.get("tracks", [])]
    sections = world.get("sections", [])
    infra = world.get("infrastructure", [])
    hazards = world.get("hazards", [])
    robots = world.get("robots", [])
    checks: list[dict] = []
    if not tracks or not sections:
        return {"score": 0, "passed": False, "checks": [_check("layout", "A planned layout", 100, 0.0, "No tracks or sections: plan the farm first.")]}

    net, comp = components(tracks)
    farm_comps = {comp.get(_key(*t.coords[0])) for t in tracks if t.kind != "road"} - {None}
    checks.append(_check("connected", "One connected track network", 25, 1.0 if len(farm_comps) == 1 else 1.0 / max(1, len(farm_comps)),
                         "Every farm track joins the headland." if len(farm_comps) == 1 else f"Farm tracks fall into {len(farm_comps)} separate networks."))

    docks = [i for i in infra if str(i.get("kind", "")).endswith("dock")]
    start = docks[0] if docks else (infra[0] if infra else None)
    if start is not None:
        sx, sy = float(start["x"]), float(start["y"])
        reach = sum(1 for s in sections if net.route(sx, sy, *s["passes"][0]["start"])[1] != float("inf")) if sections and sections[0].get("passes") else \
            sum(1 for s in sections if net.route(sx, sy, float(s["x"]), float(s["y"]))[1] != float("inf"))
        checks.append(_check("beds", "Every bed section reachable by a ground robot", 20, reach / len(sections),
                             f"{reach} of {len(sections)} sections reachable from {start.get('id', 'the yard')}."))
        pads = [i for i in infra if i is not start]
        okp = sum(1 for i in pads if net.route(sx, sy, float(i["x"]), float(i["y"]))[1] != float("inf"))
        checks.append(_check("yard", "Docks, storage and repair station connected", 10, okp / max(1, len(pads)),
                             f"{okp} of {len(pads)} other yard pads reachable."))
        if hazards:
            okh = sum(1 for h in hazards if net.route(sx, sy, float(h["x"]), float(h["y"]))[1] != float("inf"))
            checks.append(_check("hazards", "Waterlogged spots on reachable tracks", 5, okh / len(hazards), f"{okh} of {len(hazards)} hazards reachable."))
        else:
            checks.append(_check("hazards", "Waterlogged spots on reachable tracks", 5, 1.0, "No hazards placed."))
    else:
        checks.append(_check("beds", "Every bed section reachable by a ground robot", 20, 0.0, "No yard pad to start from."))
        checks.append(_check("yard", "Docks, storage and repair station connected", 10, 0.0, "No yard pads planned."))
        checks.append(_check("hazards", "Waterlogged spots on reachable tracks", 5, 1.0, "No hazards placed."))

    polys = [section_polygon(s) for s in sections]
    crop = unary_union(polys).buffer(-0.05) if polys else Polygon()
    on_crop = [t.id for t in tracks if not crop.is_empty and LineString(t.coords).intersection(crop).length > 0.0]
    checks.append(_check("no_crop_driving", "No track crosses a crop bed", 15, 1.0 if not on_crop else 0.0,
                         "Tracks stay off the beds." if not on_crop else f"{len(on_crop)} track(s) cross beds: {', '.join(on_crop[:4])}."))

    area_sum = sum(p.area for p in polys)
    overlap = max(0.0, area_sum - unary_union(polys).area) if polys else 0.0
    checks.append(_check("no_overlap", "Bed sections do not overlap", 5, 1.0 if overlap < 1.0 else max(0.0, 1 - overlap / max(1.0, area_sum)),
                         "No overlapping sections." if overlap < 1.0 else f"{overlap:.0f} m² of sections overlap."))

    lanes = [t for t in tracks if t.kind == "lane"]
    heads = [t for t in tracks if t.kind == "headland"]
    narrow = [t.id for t in lanes if t.width < MIN_LANE_WIDTH] + [t.id for t in heads if t.width < MIN_HEADLAND_WIDTH]
    checks.append(_check("widths", "Tramlines and headland wide enough for the fleet", 5, 1.0 if not narrow else 0.0,
                         "Track widths fit the vehicles." if not narrow else f"{len(narrow)} track(s) too narrow."))

    close = 0
    for i, a in enumerate(infra):
        for b in infra[i + 1:]:
            if Point(a["x"], a["y"]).distance(Point(b["x"], b["y"])) < PAD_GAP_M:
                close += 1
    on_beds = sum(1 for i in infra if not crop.is_empty and crop.contains(Point(i["x"], i["y"])))
    checks.append(_check("pads", "Yard pads clear of beds and of each other", 10, 1.0 if not close and not on_beds else 0.0,
                         "Pads are spaced and off the crop." if not close and not on_beds else f"{close} pad pair(s) too close, {on_beds} on crop."))

    by_id = {i.get("id"): i for i in infra}
    spawned_ok = sum(1 for r in robots if (h := by_id.get(r.get("home"))) and Point(r["x"], r["y"]).distance(Point(h["x"], h["y"])) < 5.0)
    checks.append(_check("spawn", "Robots start on their home pad", 5, spawned_ok / max(1, len(robots)),
                         f"{spawned_ok} of {len(robots)} robots parked at their pad."))

    score = round(sum(c["earned"] for c in checks))
    return {"score": score, "passed": score >= PASS_SCORE, "pass_score": PASS_SCORE, "checks": checks}
