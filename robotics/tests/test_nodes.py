"""The Python ROS nodes without Webots or a robot: a stubbed controller API and direct callbacks.

    source /opt/ros/<distro>/setup.bash && source robotics/ros2_ws/install/setup.bash
    python3 -m pytest robotics/tests
"""
import json
import os
import sys
import types
from pathlib import Path
from unittest.mock import MagicMock

os.environ.setdefault("ROS_DOMAIN_ID", "77")      # away from a running fleet
SRC = Path(__file__).resolve().parents[1] / "ros2_ws" / "src"
for pkg in ("arcadia_sim", "arcadia_robot_adapter"):      # the sources, not an older installed copy
    sys.path.insert(0, str(SRC / pkg))

import pytest  # noqa: E402

rclpy = pytest.importorskip("rclpy")
from arcadia_msgs.msg import Command  # noqa: E402
from diagnostic_msgs.msg import DiagnosticArray, DiagnosticStatus  # noqa: E402
from nav_msgs.msg import Odometry  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def ros():
    rclpy.init()
    yield
    rclpy.try_shutdown()


def record(node, attr):
    """Replace a publisher by one that keeps what is published."""
    out = []
    setattr(node, attr, types.SimpleNamespace(publish=out.append))
    return out


# ------------------------------------------------------------------ Webots controller
@pytest.fixture
def rover(monkeypatch):
    wb = MagicMock()
    wb.getName.return_value, wb.getCustomData.return_value, wb.getBasicTimeStep.return_value = "ugv-1", "seeder_ugv", 32
    env = types.ModuleType("arcadia_sim.webots_env")
    env.setup_controller_path = lambda: ""
    env.webots_home = lambda: ""
    monkeypatch.setitem(sys.modules, "arcadia_sim.webots_env", env)
    ctl = types.ModuleType("controller")
    ctl.Supervisor = lambda: wb
    monkeypatch.setitem(sys.modules, "controller", ctl)
    monkeypatch.delitem(sys.modules, "arcadia_sim.robot_controller", raising=False)
    import arcadia_sim.robot_controller as rc
    node = rc.ArcadiaRobot()
    yield node
    node.destroy_node()


def test_rover_publishes_its_lidar_cloud(rover):
    pt = types.SimpleNamespace
    rover.lidar.getPointCloud.return_value = [pt(x=1.0, y=0.5, z=0.1), pt(x=float("inf"), y=0.0, z=0.0)]
    rover.b.sim_time, rover._last_points = 10.0, 0.0
    out = record(rover, "pub_points")
    rover._publish_points(Odometry().header)
    assert len(out) == 1 and out[0].header.frame_id == "ugv-1/base_link" and out[0].width == 1
    from sensor_msgs_py import point_cloud2
    x, y, z = next(iter(point_cloud2.read_points(out[0], field_names=("x", "y", "z"))))
    assert (round(float(x), 3), round(float(y), 3), round(float(z), 3)) == (1.5, 0.5, 0.42)      # robot frame: the sensor sits 0.5 m ahead, 0.32 m up


def test_an_emergency_stop_is_not_reported_as_an_operators_cancel(rover):
    out, rover.motors = [], []
    rover.b.emit = lambda event, severity="INFO", **payload: out.append((event, payload.get("reason")))
    for kind in ("cancel", "estop"):
        rover.b.mission = {"mission_id": "m1", "kind": "weed"}
        rover.on_command(Command(kind=kind, robot_id="ugv-1" if kind == "cancel" else "", payload_json="{}"))
    assert out == [("mission_failed", "cancelled"), ("mission_failed", "emergency stop")]


# ------------------------------------------------------------------ real-robot adapter
@pytest.fixture
def adapter():
    from arcadia_robot_adapter import standard_bridge as sb
    first = []
    real = sb.StandardBridge.sync_stop

    def spy(self):      # the stop state published while the node starts
        first.append(self.estop or bool(self.fault) or self.hold)
        real(self)
    sb.StandardBridge.sync_stop = spy
    try:
        node = sb.StandardBridge()
    finally:
        sb.StandardBridge.sync_stop = real
    node.first_stop = first[0]
    node.stops, node.plans, node.twists, node.events = (record(node, a) for a in ("pub_estop", "pub_plan", "pub_vel", "pub_event"))
    node.on_odom(Odometry())      # it stands at the farm origin
    beat(node)
    node.tick()                   # announces itself ...
    beat(node)                    # ... and ARCADIA has taken note
    yield node
    node.destroy_node()


def beat(node, **p):
    """ARCADIA's heartbeat, as it is when it knows this robot."""
    node.on_command(command("heartbeat", **{"estop": False, "off": [], "real": {node.robot_id: node.session}, **p}))


def command(kind, robot="", /, **payload):
    return Command(kind=kind, robot_id=robot, payload_json=json.dumps(payload))


MISSION = {"mission_id": "m1", "kind": "goto", "waypoints": [{"x": 5, "y": 0}, {"x": 9, "y": 0}]}


def test_adapter_starts_stopped_and_a_mission_releases_it(adapter):
    assert adapter.first_stop is True      # publishing false would release a stop engaged before a restart
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.stops[-1].data is False and len(adapter.plans[-1].poses) == 2


def test_operator_stop_halts_the_robot_and_clears_its_path(adapter):
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_command(command("cancel", "ugv-1"))
    assert adapter.stops[-1].data is True and adapter.plans[-1].poses == [] and adapter.twists and adapter.mission is None


def test_fleet_stop_blocks_missions_until_released(adapter):
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_command(command("estop"))
    adapter.on_command(command("cancel", "ugv-1"))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.stops[-1].data is True and adapter.mission is None and adapter.status == "estop"
    adapter.on_command(command("estop_release"))
    assert adapter.stops[-1].data is True      # released, but nothing to do yet
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.stops[-1].data is False


def test_diagnostics_fault_and_recovery(adapter):
    def diag(name, level):
        return DiagnosticArray(status=[DiagnosticStatus(name=name, level=level, message="x")])
    adapter.on_diag(diag("arcadia/ugv-1/motors", DiagnosticStatus.OK))
    adapter.on_diag(diag("arcadia/ugv-10/motors", DiagnosticStatus.ERROR))      # another robot
    assert adapter.fault == ""
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_diag(diag("arcadia/ugv_1/motors", DiagnosticStatus.ERROR))
    assert adapter.fault == "motors" and adapter.stops[-1].data is True and adapter.mission is None
    adapter.on_diag(diag("arcadia/ugv_1/motors", DiagnosticStatus.OK))
    assert adapter.fault == "" and adapter.status == "idle"


def test_a_fault_lasts_until_the_broken_part_recovers(adapter):
    def diag(name, level):
        adapter.on_diag(DiagnosticArray(status=[DiagnosticStatus(name=f"arcadia/ugv-1/{name}", level=level, message="x")]))
    diag("motors", DiagnosticStatus.ERROR)
    diag("battery", DiagnosticStatus.OK)      # another node, another message
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.fault == "motors" and adapter.status == "fault" and adapter.mission is None and adapter.stops[-1].data is True
    diag("motors", DiagnosticStatus.WARN)
    assert adapter.fault == "" and [e.kind for e in adapter.events].count("fault_cleared") == 1
    diag("motors", DiagnosticStatus.ERROR)
    adapter.on_command(command("clear_fault", "ugv-1"))
    diag("battery", DiagnosticStatus.OK)
    assert adapter.fault == ""
    diag("motors", DiagnosticStatus.ERROR)      # still broken
    assert adapter.fault == "motors"


def test_a_finished_mission_leaves_nothing_to_drive(adapter):
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    for x in (5.0, 9.0):
        odom = Odometry()
        odom.pose.pose.position.x = x
        adapter.on_odom(odom)
        adapter.tick()
    assert adapter.events[-1].kind == "mission_complete" and adapter.events[-1].mission_id == "m1" and adapter.mission is None
    assert adapter.stops[-1].data is True and adapter.plans[-1].poses == [] and adapter.status == "idle"      # both topics are latched
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.stops[-1].data is False and len(adapter.plans[-1].poses) == 2


def test_track_graph_without_a_zone_and_the_lap_of_a_patrol():
    from arcadia_sim.behaviour import TrackGraph, join_tracks
    # a 20 x 10 m loop of tracks, nodes 0..3
    g = TrackGraph({"nodes": [[0, 0], [20, 0], [20, 10], [0, 10]], "edges": [[0, 1], [1, 2], [2, 3], [3, 0]]})
    ring = [[8, -2], [12, -2], [12, 2], [8, 2]]
    cut = g.without([ring])
    way = cut.route(1, 0, 19, 0)
    assert way and max(y for _, y in way) > 9        # round the far side
    assert g.without([]) is g
    m = join_tracks({"kind": "patrol", "loop": True, "loop_from": 0, "waypoints": [{"x": 20, "y": 10}, {"x": 0, "y": 10}]}, g, 0.0, 0.0)
    assert m["loop_from"] == len(m["waypoints"]) - 2  # the way to the route is not part of the lap


def test_a_tow_cut_short_lets_go_of_its_unit():
    from arcadia_sim.behaviour import Behaviour
    import inspect
    args = {n: p.default for n, p in inspect.signature(Behaviour.__init__).parameters.items() if n != "self"}
    fill = {"robot_id": "agv-1", "robot_type": "logistics_agv", "type": "logistics_agv", "is_uav": False}
    b = Behaviour(**{n: fill.get(n, {}) for n, d in args.items() if d is inspect.Parameter.empty})
    b.mission = {"mission_id": "t1", "kind": "tow"}
    b.towing, b.tow_phase = "ugv-1", 1
    b.cancel("cancelled")
    kinds = [e["kind"] for e in b.drain_events()]
    assert b.towing is None and "tow_released" in kinds and "mission_failed" in kinds


def drive(adapter, *spots):
    from nav_msgs.msg import Odometry as Odom
    for x, y in spots:
        o = Odom()
        o.pose.pose.position.x, o.pose.pose.position.y = float(x), float(y)
        o.pose.pose.orientation.w = 1.0
        adapter.on_odom(o)
        adapter.tick()


def test_a_real_tow_waits_for_the_hook(adapter):
    from std_msgs.msg import Bool
    adapter.on_command(command("tow", "ugv-1", mission_id="t1", target_robot="ugv-2", pickup_index=0, waypoints=[{"x": 5, "y": 0}, {"x": 9, "y": 0}]))
    assert len(adapter.plans[-1].poses) == 1       # as far as the unit, not past it
    drive(adapter, (5, 0), (9, 0))
    kinds = lambda: [e.kind for e in adapter.events]     # noqa: E731
    assert adapter.stops[-1].data is True and "tow_attached" not in kinds() and "tow_complete" not in kinds()
    adapter.on_hitched(Bool(data=True))
    assert adapter.stops[-1].data is False and adapter.plans[-1].poses[-1].pose.position.x == 9.0
    drive(adapter, (9, 0))
    assert [k for k in kinds() if k.startswith("tow")] == ["tow_attached", "tow_complete"]


def test_a_real_patrol_goes_round(adapter):
    adapter.on_command(command("mission", "ugv-1", mission_id="p", kind="patrol", loop=True, loop_from=1,
                               waypoints=[{"x": 0, "y": 0}, {"x": 5, "y": 0}, {"x": 9, "y": 0}]))
    drive(adapter, (0, 0), (5, 0), (9, 0))
    assert adapter.mission and adapter.wp_i == 1 and [p.pose.position.x for p in adapter.plans[-1].poses] == [5.0, 9.0]


def test_a_robot_switched_off_stops_and_takes_no_missions(adapter):
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_command(command("set_active", "ugv-1", active=False))
    assert adapter.stops[-1].data is True and adapter.mission is None
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is None and adapter.status == "offline"
    adapter.on_command(command("set_active", "ugv-1", active=True))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is not None


def test_a_repaired_robot_does_not_stay_charging(adapter):
    from sensor_msgs.msg import BatteryState
    adapter.on_command(command("clear_fault", "ugv-1", recharge=True))
    assert adapter.status == "idle"                # not on a charger
    adapter.on_battery(BatteryState(percentage=0.5, power_supply_status=BatteryState.POWER_SUPPLY_STATUS_CHARGING))
    adapter.on_command(command("clear_fault", "ugv-1", recharge=True))
    assert adapter.status == "charging"
    adapter.on_battery(BatteryState(percentage=1.0, power_supply_status=BatteryState.POWER_SUPPLY_STATUS_FULL))
    assert adapter.status == "idle" and adapter.events[-1].kind == "charged"


ZONE = [{"id": "z", "kind": "keepout", "xy": [[6, -1], [8, -1], [8, 1], [6, 1]]}]


def test_a_new_keepout_ends_a_mission_that_still_has_to_cross_it(adapter, rover):
    drive(adapter, (0, 0))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_command(command("zones", zones=ZONE))
    assert adapter.mission is None and adapter.stops[-1].data is True and "keep-out" in adapter.events[-1].payload_json
    drive(adapter, (9, 0))
    adapter.on_command(command("mission", "ugv-1", mission_id="m2", kind="goto", waypoints=[{"x": 12, "y": 0}]))
    adapter.on_command(command("zones", zones=ZONE))
    assert adapter.mission is not None        # the zone is behind it
    # the simulated rover keeps the same rule: a tow on its way out ends, one on its way back does not
    rover.position = lambda: (2.0, 0.0, 0.0)
    for i, ends in ((0, True), (1, False)):
        rover.b.mission, rover.b.wp_i = {"mission_id": "t", "kind": "tow", "waypoints": [{"x": 9, "y": 0}, {"x": 0, "y": 0}]}, i
        rover.on_command(command("zones", zones=ZONE))
        assert (rover.b.mission is None) == ends


def test_a_new_farm_does_not_switch_a_real_robot_on(adapter):
    adapter.on_command(command("set_active", "ugv-1", active=False))
    adapter.on_command(command("world_load", world={"robots": [{"id": "ugv-1", "active": True}]}))
    assert not adapter.active and adapter.status == "offline"


# ------------------------------------------------------------------ real robots: silence, heartbeats, charging
@pytest.fixture
def clock(monkeypatch):
    from arcadia_robot_adapter import standard_bridge as sb
    now = types.SimpleNamespace(t=sb.time.monotonic())
    monkeypatch.setattr(sb.time, "monotonic", lambda: now.t)
    return now


def reasons(adapter):
    return [json.loads(e.payload_json).get("reason") for e in adapter.events if e.kind == "mission_failed"]


def test_a_robot_stops_when_arcadia_goes_silent_and_waits_for_a_new_order(adapter, clock):
    drive(adapter, (0, 0))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    for _ in range(8):      # two robot seconds at a time, with a heartbeat each
        clock.t += 2
        beat(adapter)
        drive(adapter, (1, 0))
    assert adapter.mission and adapter.stops[-1].data is False
    for _ in range(6):
        clock.t += 1
        drive(adapter, (2, 0))
    assert adapter.mission is None and adapter.stops[-1].data is True and adapter.plans[-1].poses == []
    assert reasons(adapter) == ["the link to ARCADIA was lost"]
    online = [e.kind for e in adapter.events].count("robot_online")
    clock.t += 30
    beat(adapter)
    drive(adapter, (2, 0))
    assert adapter.mission is None and adapter.stops[-1].data is True, "it must not drive off again by itself"
    again = [e for e in adapter.events if e.kind == "robot_online"]
    assert len(again) == online + 1 and json.loads(again[-1].payload_json)["real"] is True
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is None and "repeat the order" in reasons(adapter)[-1], "an order from before the dropout"
    beat(adapter)
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.stops[-1].data is False


def test_a_robot_without_a_position_stops_and_takes_no_orders(adapter, clock):
    drive(adapter, (0, 0))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    for _ in range(4):
        clock.t += 1
        beat(adapter)
        adapter.tick()
    assert adapter.mission is None and adapter.stops[-1].data is True and reasons(adapter) == ["the robot lost its position"]
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is None and adapter.stops[-1].data is True
    drive(adapter, (0, 0))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is not None


def test_the_heartbeat_repairs_what_a_lost_message_left_behind(adapter):
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    beat(adapter, estop=True)        # the stop itself never arrived
    assert adapter.estop and adapter.mission is None and adapter.stops[-1].data is True and adapter.status == "estop"
    beat(adapter)
    assert adapter.estop, "one heartbeat may be older than the stop"
    beat(adapter)
    assert not adapter.estop and adapter.stops[-1].data is True and adapter.status == "idle"
    beat(adapter, off=["ugv-1", "agv-1"])
    assert not adapter.active and adapter.status == "offline"
    beat(adapter); beat(adapter)
    assert adapter.active and adapter.status == "idle"
    assert "robot_power" not in [e.kind for e in adapter.events], "ARCADIA knows: an echo could overwrite a newer switch"
    beat(adapter, origin={"lat": 10.0, "lng": 20.0})     # after a restart of the adapter nobody sends the world again
    assert adapter.origin == (10.0, 20.0)


def test_speed_and_heading_from_gps_alone(adapter, clock):
    from sensor_msgs.msg import NavSatFix
    beat(adapter, origin={"lat": 0.0, "lng": 0.0})
    for i in range(40):     # 10 Hz, 1.4 m/s to the west: 0.14 m a fix
        clock.t += 0.1
        m = NavSatFix(latitude=0.0, longitude=-0.14 * i / 111_320.0)
        m.status.status = 0
        adapter.on_fix(m)
    assert abs(adapter.speed - 1.4) < 0.1 and abs(abs(adapter.pose[3]) - 3.14159) < 0.05
    for _ in range(25):
        clock.t += 0.1
        adapter.on_fix(m)
    assert adapter.speed == 0.0


def test_a_robot_on_its_charger_is_not_free_for_work(adapter):
    from sensor_msgs.msg import BatteryState
    on, off = BatteryState.POWER_SUPPLY_STATUS_CHARGING, BatteryState.POWER_SUPPLY_STATUS_DISCHARGING
    adapter.on_battery(BatteryState(percentage=0.5, power_supply_status=on))
    assert adapter.status == "charging" and adapter.events[-1].kind == "charging_started"
    adapter.on_battery(BatteryState(percentage=0.6, power_supply_status=off))
    assert adapter.status == "idle"
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    adapter.on_battery(BatteryState(percentage=0.6, power_supply_status=on))        # a solar roof, say
    assert adapter.status == "active"


def test_a_robot_arcadia_does_not_know_announces_itself_again_and_waits(adapter):
    online = lambda: [e.kind for e in adapter.events].count("robot_online")     # noqa: E731
    drive(adapter, (0, 0))
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    n, old = online(), adapter.session
    for real in ({}, {}, None, {}, {}):     # the announcement may still be on its way
        beat(adapter, **({} if real is None else {"real": real}))
        drive(adapter, (0, 0))
    assert online() == n and adapter.mission
    beat(adapter, real={"agv-1": "x"})
    drive(adapter, (0, 0))
    assert online() == n + 1 and adapter.mission is None and adapter.stops[-1].data is True
    beat(adapter, real={"ugv-1": old})      # an answer to the announcement before
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission is None
    beat(adapter)
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    assert adapter.mission


def test_nothing_is_announced_before_arcadia_is_there():
    from arcadia_robot_adapter import standard_bridge as sb
    node = sb.StandardBridge()
    try:
        events = record(node, "pub_event")
        node.on_odom(Odometry())
        node.on_command(command("world_load", world={"farm": {"origin": {"lat": 1.0, "lng": 2.0}}}))      # from the world_fetcher next door
        node.tick()
        assert not events and node.origin == (1.0, 2.0)
        beat(node)
        node.tick()
        assert [e.kind for e in events] == ["robot_online"]
    finally:
        node.destroy_node()


def test_a_breakdown_is_reported_again_after_a_dropout(adapter, clock):
    s = DiagnosticStatus(name="ugv-1/motors", level=DiagnosticStatus.ERROR, message="hot")
    adapter.on_diag(DiagnosticArray(status=[s]))
    assert adapter.fault == "motors"
    clock.t += 30
    drive(adapter, (0, 0))
    beat(adapter)
    drive(adapter, (0, 0))
    assert [e.kind for e in adapter.events][-2:] == ["robot_online", "fault_detected"] and "hot" in adapter.events[-1].payload_json


def test_a_new_farm_origin_ends_the_mission(adapter):
    beat(adapter, origin={"lat": 1.0, "lng": 2.0})
    adapter.on_command(command("mission", "ugv-1", **MISSION))
    beat(adapter, origin={"lat": 1.0, "lng": 2.0})
    assert adapter.mission
    beat(adapter, origin={"lat": 1.1, "lng": 2.0})
    assert adapter.mission is None and adapter.stops[-1].data is True and reasons(adapter) == ["the farm origin changed"]


def test_a_simulated_robot_taken_for_a_real_one_announces_itself_again(rover):
    rover._announced = True
    for real in ({"ugv-1": "x"}, {"ugv-1": "x"}, {}, {"ugv-1": "x"}, {"ugv-1": "x"}):
        rover.on_command(command("heartbeat", real=real))
    assert rover._announced
    rover.on_command(command("heartbeat", real={"ugv-1": "x"}))
    assert not rover._announced


def test_the_backend_decides_whether_a_simulated_robot_is_on(rover):
    """Four robots counted as switched on although the plan had two: each came up as "on" and nobody corrected it."""
    out, world = [], {"robots": [{"id": "ugv-1", "active": True}], "infrastructure": []}
    rover.emit = out.append
    power = lambda on: rover.on_command(command("set_active", "ugv-1", active=on))     # noqa: E731
    power(False)
    assert not rover.active and rover.b.status == "offline" and [e["payload"] for e in out] == [{"active": False}]
    rover.on_command(command("world_load", world=world))        # the supervisor repeats the plan when any robot starts
    assert not rover.active, "the plan undid what the operator had set"
    power(True)
    rover.b.mission, rover.b.status = {"mission_id": "m1", "kind": "weed"}, "active"
    power(True)
    assert rover.b.mission and rover.b.status == "active" and len(out) == 2
    rover.on_command(command("set_active", "ugv-1", active=False, repeat=True))     # after a dropout: the twin had reset the state
    assert rover.active and rover.b.mission and out[-1]["payload"] == {"active": True}, "a reconnect ended a running mission"
    rover.b.cancel()
    power(False)
    rover.estop = True
    power(True)
    assert rover.b.status == "estop"


def test_a_repeated_power_state_is_not_for_a_real_robot(adapter):
    adapter.on_command(command("set_active", adapter.robot_id, active=False, repeat=True))
    assert adapter.active


def test_the_plan_counts_until_the_backend_has_spoken(rover):
    rover.on_command(command("world_load", world={"robots": [{"id": "ugv-1", "active": False}], "infrastructure": []}))
    assert not rover.active and rover.b.status == "offline"
