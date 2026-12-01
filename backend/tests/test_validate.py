import copy

from app.services.validate import PASS_SCORE, validate_world

from .farmkit import demo


def test_planned_demo_farm_passes():
    r = validate_world(demo().world)
    assert r["passed"] and r["score"] >= PASS_SCORE, r
    assert all(c["ok"] for c in r["checks"]), [c for c in r["checks"] if not c["ok"]]


def test_broken_layout_fails():
    world = copy.deepcopy(demo().world)
    world["tracks"] = [t for t in world["tracks"] if t["kind"] != "headland"]   # tramlines no longer join up
    world["tracks"].append({"id": "bad", "kind": "alley", "width": 2.4,            # a track straight across the beds
                            "coords": [[world["sections"][0]["x"], world["sections"][0]["y"]], [world["sections"][-1]["x"], world["sections"][-1]["y"]]]})
    r = validate_world(world)
    assert not r["passed"] and r["score"] < PASS_SCORE, r["score"]
    failed = {c["id"] for c in r["checks"] if not c["ok"]}
    assert {"connected", "no_crop_driving"} <= failed, failed
