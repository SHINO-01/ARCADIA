"""Keep-out zones change routes; a robot inside one is stopped by the twin."""
import math
from types import SimpleNamespace

import numpy as np
from shapely.geometry import LineString, Polygon

from app.services.dispatcher import _network_without
from app.services.track_network import TrackNetwork
from app.services.zones import inside_keepout, keepout_polygons

from .farmkit import demo


def test_routes_go_round_a_keepout():
    d = demo()
    net = TrackNetwork(d.world["tracks"])
    a, b = d.plan.layout.sections[0], d.plan.layout.sections[-1]
    sx, sy = a.passes[0]["start"]
    tx, ty = b.passes[1]["end"]
    pts, length = net.route(sx, sy, tx, ty)
    assert np.isfinite(length) and len(pts) >= 2
    # a keep-out square on the middle of that route
    mid = LineString(pts).interpolate(0.5, normalized=True)
    zone = {"kind": "keepout", "xy": [[mid.x - 12, mid.y - 12], [mid.x + 12, mid.y - 12], [mid.x + 12, mid.y + 12], [mid.x - 12, mid.y + 12]]}
    poly = keepout_polygons([zone])[0]
    assert LineString(pts).intersects(poly)
    net2 = _network_without(d.world["tracks"], [poly])
    pts2, length2 = net2.route(sx, sy, tx, ty)
    assert np.isfinite(length2) and length2 > length - 1e-6
    assert not LineString(pts2).intersects(poly), "the new route still crosses the keep-out"
    assert inside_keepout([zone], mid.x, mid.y) is zone
    assert inside_keepout([zone], mid.x + 50, mid.y) is None


def test_keepout_polygon_needs_three_points():
    assert keepout_polygons([{"kind": "keepout", "xy": [[0, 0], [1, 1]]}]) == []
    assert isinstance(keepout_polygons([{"kind": "keepout", "xy": [[0, 0], [10, 0], [10, 10]]}])[0], Polygon)
    assert math.isclose(keepout_polygons([{"kind": "keepout", "xy": [[0, 0], [10, 0], [10, 10], [0, 10]]}])[0].area, 100.0)


def test_a_lane_with_a_keepout_stays_usable_on_both_sides():
    """A lane is one line across the field. A zone on it once removed all of it: an order to its far side
    ended on another lane, and a robot standing on it was routed from the wrong place."""
    d = demo()
    checked = 0
    for sec in d.plan.layout.sections[::7]:
        a, b = np.array(sec.passes[0]["start"]), np.array(sec.passes[0]["end"])
        if math.dist(a, b) < 28:
            continue
        along = (b - a) / math.dist(a, b)
        across = np.array([-along[1], along[0]])
        zone = Polygon([a + along * u + across * v for u, v in ((8, -4), (18, -4), (18, 4), (8, 4))])
        here, there = a + along * 24, a + along * 3
        pts, length = _network_without(d.world["tracks"], [zone]).route(*here, *there)
        assert np.isfinite(length), "no way round"
        assert math.dist(pts[0], here) < 0.1 and math.dist(pts[-1], there) < 0.1
        assert not LineString(pts).intersects(zone)
        checked += 1
    assert checked >= 3


def _mission_with_zone(monkeypatch, d, sec, kind, start, ring):
    from app.services import dispatcher, zones
    monkeypatch.setattr(zones, "sync_zones", lambda farm_id: [{"id": f"{sec.id}-{ring}", "kind": "keepout", "xy": ring}])
    dispatcher._net_cache.clear()
    wps, _, length = dispatcher.section_mission(d.farm, sec, *start, kind)
    dispatcher._net_cache.clear()
    return wps, length


def _square(at, r):
    return [[at[0] - r, at[1] - r], [at[0] + r, at[1] - r], [at[0] + r, at[1] + r], [at[0] - r, at[1] + r]]


def test_no_work_pass_runs_through_a_keepout(monkeypatch):
    """The approach goes round a zone; the pass itself once did not look, and drove straight through."""
    d = demo()
    yard = (d.plan.storage[0].x, d.plan.storage[0].y)
    for sec in list(d.secs.values())[::23]:
        lane = np.mean([sec.passes[0]["start"], sec.passes[0]["end"]], axis=0).tolist()
        for kind in ("seed", "weed", "harvest"):
            wps, length = _mission_with_zone(monkeypatch, d, sec, kind, yard, _square((sec.x, sec.y), 6))
            assert wps == [] and length == math.inf, (sec.id, kind, "the whole width is closed")
            ring = _square(lane, 1.5)      # one tramline closed: the other one still serves the bed
            wps, _ = _mission_with_zone(monkeypatch, d, sec, kind, yard, ring)
            assert wps, (sec.id, kind)
            assert not LineString([(w["x"], w["y"]) for w in wps]).intersects(Polygon(ring)), (sec.id, kind)


def _with_zones(monkeypatch, *rings):
    from app.services import dispatcher, zones
    monkeypatch.setattr(zones, "sync_zones", lambda farm_id: [{"id": f"z-{r}", "kind": "keepout", "xy": r} for r in rings])
    dispatcher._net_cache.clear()
    return dispatcher


def test_no_route_when_the_way_onto_the_track_or_the_goal_is_closed(monkeypatch):
    """A route snaps both ends to the nearest open track: neither the way to the first one nor the gap
    left at the end may hide a keep-out zone."""
    d = demo()
    dock = next(SimpleNamespace(**i) for i in d.world["infrastructure"] if i["kind"].endswith("dock"))
    sec = d.plan.layout.sections[len(d.plan.layout.sections) // 2]
    here = tuple(sec.passes[0]["start"])
    dispatcher = _with_zones(monkeypatch)
    try:
        assert dispatcher.ground_route(d.farm, *here, dock.x, dock.y, dispatcher.DOCK_SLACK_M)[0]
        assert dispatcher.ground_route(d.farm, dock.x, dock.y, *here)[0]
        _with_zones(monkeypatch, _square((dock.x, dock.y), 6))      # the dock itself is closed
        assert not dispatcher.ground_route(d.farm, *here, dock.x, dock.y, dispatcher.DOCK_SLACK_M)[0]
        # a robot beside its lane with a zone between the two
        a, b = np.array(sec.passes[0]["start"]), np.array(sec.passes[0]["end"])
        along = (b - a) / math.dist(a, b)
        across = np.array([-along[1], along[0]])
        mid = (a + b) / 2
        robot = mid + across * 1.2
        strip = [list(mid + along * u + across * v) for u, v in ((-9, -0.4), (9, -0.4), (9, 0.6), (-9, 0.6))]
        _with_zones(monkeypatch, strip)
        wps, _ = dispatcher.ground_route(d.farm, *robot, dock.x, dock.y)
        if wps:
            path = LineString([tuple(robot)] + [(w["x"], w["y"]) for w in wps])
            assert not path.intersects(Polygon(strip))
    finally:
        dispatcher._net_cache.clear()


def test_a_zone_that_crosses_itself_still_counts():
    bow = {"kind": "keepout", "xy": [[0, 0], [10, 10], [10, 0], [0, 10]]}
    assert math.isclose(sum(p.area for p in keepout_polygons([bow])), 50.0)
    assert inside_keepout([bow], 9, 5) is bow
