"""Keep-out zones change routes; a robot inside one is stopped by the twin."""
import math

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
