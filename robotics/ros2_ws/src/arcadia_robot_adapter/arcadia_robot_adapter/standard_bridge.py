"""standard_bridge: the ARCADIA fleet contract on standard ROS 2 interfaces, for a real robot.

One instance per robot. It replaces the simulation's `robot_controller`: the rest of the stack
(`telemetry_throttle`, rosbridge, the backend) is unchanged, so a real machine and a simulated one
look the same to the dashboard.

  ARCADIA -> robot (what the vendor's navigation stack consumes)
    <ns>/plan              nav_msgs/Path              the whole mission as a path in the farm's ENU frame
    <ns>/goal_pose         geometry_msgs/PoseStamped  the current waypoint; re-published as the robot reaches each one
    <ns>/estop             std_msgs/Bool              True while the fleet e-stop is engaged (or on cancel) - stop now
    <ns>/cmd_vel           geometry_msgs/Twist        a zero twist on stop / cancel, for stacks without an e-stop input
    /arcadia/keepout       geometry_msgs/PolygonStamped  every keep-out zone (one message per zone, latched)
    /arcadia/zones_json    std_msgs/String            all zones as JSON, for stacks that keep their own costmap

  robot -> ARCADIA (what the vendor's stack already publishes)
    <ns>/odom              nav_msgs/Odometry          pose in the ENU frame (or any frame + NavSatFix below)
    <ns>/fix               sensor_msgs/NavSatFix      optional: converted to ENU with the farm origin from world_load
    <ns>/battery_state     sensor_msgs/BatteryState   percentage (0..1 or 0..100), voltage, current
    <ns>/reached           std_msgs/Bool              optional: the nav stack says the current goal is reached
    <ns>/hitched           std_msgs/Bool              logistics AGV: true once the broken-down unit is on the hook
    /diagnostics           diagnostic_msgs/DiagnosticArray  an ERROR entry becomes an ARCADIA fault

  The adapter publishes arcadia_msgs/State, Battery and Event on the same topics the simulation
  uses, and republishes a standard Odometry on <ns>/odom when the pose came from NavSatFix.

A waypoint counts as reached when the robot is within `goal_tolerance_m` of it or the stack
reports `reached`; after the last waypoint the mission is complete. Work passes (seed, weed,
harvest ...) are reported as done when the robot leaves the last waypoint of the pass: real
implements should publish their own completion on <ns>/reached per pass if they want finer control.
A tow stops at the unit to fetch and goes on only when <ns>/hitched says it is on the hook.
"""
from __future__ import annotations

import json
import math
import re
import time

import rclpy
import rclpy.executors
from diagnostic_msgs.msg import DiagnosticArray
from geometry_msgs.msg import Point32, PolygonStamped, PoseStamped, Twist
from nav_msgs.msg import Odometry, Path
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import BatteryState, NavSatFix
from std_msgs.msg import Bool, String

from arcadia_msgs.msg import Battery, Command, Event, State
from arcadia_sim.behaviour import way_crosses

M_PER_DEG_LAT = 111_320.0
DEFAULT_TYPE = {"uav": "scout_uav", "ugv": "seeder_ugv", "agv": "logistics_agv"}


def yaw_of(q) -> float:
    return math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z))


class StandardBridge(Node):
    def __init__(self) -> None:
        super().__init__("standard_bridge")
        self.declare_parameter("robot_id", "ugv-1")
        self.declare_parameter("robot_type", "")                 # scout_uav | seeder_ugv | cropcare_ugv | harvester_ugv | logistics_agv
        self.declare_parameter("goal_tolerance_m", 1.0)
        self.declare_parameter("frame_id", "map")
        self.declare_parameter("origin_lat", 0.0)               # overrides the farm origin from world_load (NavSatFix -> ENU)
        self.declare_parameter("origin_lon", 0.0)
        self.declare_parameter("odom_topic", "")                 # defaults to <ns>/odom
        self.declare_parameter("fix_topic", "")                  # defaults to <ns>/fix
        self.declare_parameter("battery_topic", "")              # defaults to <ns>/battery_state
        self.declare_parameter("hitch_timeout_s", 600.0)         # a tow is given up when the unit is not on the hook by then
        self.declare_parameter("offline_after_s", 10.0)          # no odom for this long -> status offline
        self.robot_id = str(self.get_parameter("robot_id").value)
        self.robot_type = str(self.get_parameter("robot_type").value) or DEFAULT_TYPE.get(self.robot_id.split("-")[0], "seeder_ugv")
        self.tol = float(self.get_parameter("goal_tolerance_m").value)
        self.frame = str(self.get_parameter("frame_id").value)
        self.ns = f"/arcadia/{self.robot_id.replace('-', '_')}"
        p = lambda name, default: str(self.get_parameter(name).value) or f"{self.ns}/{default}"  # noqa: E731

        # state
        self.origin: tuple[float, float] | None = None
        lat, lon = float(self.get_parameter("origin_lat").value), float(self.get_parameter("origin_lon").value)
        if lat or lon:
            self.origin = (lat, lon)
        self.pose: tuple[float, float, float, float] | None = None   # x, y, z, yaw (ENU)
        self.speed = 0.0
        self.last_odom = 0.0
        self.batt_pct = 100.0
        self.batt_v = 0.0
        self.batt_a = 0.0
        self.charging = False
        self.status = "idle"
        self.fault = ""
        self.errors: set[str] = set()      # names of this robot's diagnostics whose last level was an error
        self.estop = False
        self.active = True    # False: switched off by the operator, takes no missions
        self.hitch_by = 0.0   # a tow waiting at the unit: when to give up
        self.towing = ""      # the unit on the hook
        self.hold = True      # nothing to do: stay stopped until a mission is accepted (also after a restart of this node)
        self.mission: dict | None = None
        self.wp_i = 0
        self.reached_flag = False
        self.zones: list[dict] = []
        self._announced = False

        latched = QoSProfile(depth=50, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
        sensor = QoSProfile(depth=5, reliability=ReliabilityPolicy.BEST_EFFORT)
        # robot side
        self.pub_plan = self.create_publisher(Path, f"{self.ns}/plan", latched)
        self.pub_goal = self.create_publisher(PoseStamped, f"{self.ns}/goal_pose", 10)
        self.pub_estop = self.create_publisher(Bool, f"{self.ns}/estop", latched)
        self.pub_vel = self.create_publisher(Twist, f"{self.ns}/cmd_vel", 10)
        self.pub_keepout = self.create_publisher(PolygonStamped, "/arcadia/keepout", latched)
        self.pub_zones = self.create_publisher(String, "/arcadia/zones_json", latched)
        self.create_subscription(Odometry, p("odom_topic", "odom"), self.on_odom, sensor)
        self.create_subscription(NavSatFix, p("fix_topic", "fix"), self.on_fix, sensor)
        self.create_subscription(BatteryState, p("battery_topic", "battery_state"), self.on_battery, 10)
        self.create_subscription(Bool, f"{self.ns}/reached", self.on_reached, 10)
        self.create_subscription(Bool, f"{self.ns}/hitched", self.on_hitched, 10)
        self.create_subscription(DiagnosticArray, "/diagnostics", self.on_diag, 10)
        # ARCADIA side (same topics as the simulation's robot_controller)
        self.pub_odom = self.create_publisher(Odometry, f"{self.ns}/odom", sensor)   # only used for poses derived from NavSatFix
        self.pub_batt = self.create_publisher(Battery, f"{self.ns}/battery", 10)
        self.pub_state = self.create_publisher(State, f"{self.ns}/state", 10)
        self.pub_event = self.create_publisher(Event, "/arcadia/event", 50)
        self.create_subscription(Command, "/arcadia/command", self.on_command, 50)
        self.create_timer(0.5, self.tick)
        # The state before a (re)start is unknown and the topic is latched, so start stopped: publishing
        # false here would release an emergency stop that is still engaged.
        self.sync_stop()
        self.get_logger().info(f"{self.robot_id} ({self.robot_type}) on standard interfaces under {self.ns}")

    # ------------------------------------------------------------------ helpers
    def stamp(self):
        return self.get_clock().now().to_msg()

    def emit(self, event: str, severity: str = "INFO", section: str = "", **payload) -> None:
        """Publish an arcadia_msgs/Event; `payload` keys are the ones PROTOCOL.md lists (including `kind` for missions)."""
        mid = payload.pop("mission_id", None)
        if mid is None and (event.startswith("mission") or event in ("seeded", "fertilised", "weeded", "sprayed", "harvested")):
            mid = (self.mission or {}).get("mission_id", "")
        self.pub_event.publish(Event(stamp=self.stamp(), kind=event, robot_id=self.robot_id, section=section, mission_id=mid or "",
                                     severity=severity, payload_json=json.dumps(payload, separators=(",", ":"))))

    def to_xy(self, lat: float, lon: float) -> tuple[float, float] | None:
        if not self.origin:
            return None
        return ((lon - self.origin[1]) * M_PER_DEG_LAT * math.cos(math.radians(self.origin[0])), (lat - self.origin[0]) * M_PER_DEG_LAT)

    def waypoint_xy(self, w: dict) -> tuple[float, float, float] | None:
        if "x" in w and "y" in w:
            return float(w["x"]), float(w["y"]), float(w.get("z", 0.0))
        if "lat" in w and "lng" in w:
            xy = self.to_xy(float(w["lat"]), float(w["lng"]))
            return (xy[0], xy[1], float(w.get("z", 0.0))) if xy else None
        return None

    def pose_msg(self, x: float, y: float, z: float, yaw: float | None = None) -> PoseStamped:
        m = PoseStamped()
        m.header.stamp = self.stamp(); m.header.frame_id = self.frame
        m.pose.position.x, m.pose.position.y, m.pose.position.z = x, y, z
        if yaw is None and self.pose:
            yaw = math.atan2(y - self.pose[1], x - self.pose[0])
        yaw = yaw or 0.0
        m.pose.orientation.z, m.pose.orientation.w = math.sin(yaw / 2), math.cos(yaw / 2)
        return m

    def sync_stop(self) -> None:
        """Publish whether the robot must stand still: fleet stop, a fault, or no accepted mission."""
        stopped = self.estop or bool(self.fault) or self.hold
        self.pub_estop.publish(Bool(data=stopped))
        if stopped:
            self.pub_vel.publish(Twist())

    def drop_mission(self, severity: str = "WARN", **payload) -> None:
        """Abandon the mission and make the robot stop following it."""
        if self.mission:
            self.emit("mission_failed", severity, kind=self.mission.get("kind"), **payload)
        self.stand_down()

    def stand_down(self) -> None:
        """No mission any more: hold, and replace the latched plan with an empty one so neither the running
        follower nor a late joiner drives the old path (again)."""
        if self.towing:
            self.emit("tow_released", target=self.towing)
            self.towing = ""
        self.mission = None
        self.halt()

    def halt(self) -> None:
        self.hold = True
        self.hitch_by = 0.0
        self.reached_flag = False
        path = Path()
        path.header.stamp = self.stamp(); path.header.frame_id = self.frame
        self.pub_plan.publish(path)
        self.sync_stop()

    def resting(self) -> str:
        """The status without a mission."""
        return "offline" if not self.active else "estop" if self.estop else "fault" if self.fault else "idle"

    def is_mine(self, name: str) -> bool:
        """A diagnostics entry is this robot's when one of its name segments is the robot id (so ugv-1
        does not pick up ugv-10)."""
        parts = re.split(r"[/:\s]+", name.lower())
        return self.robot_id.lower() in parts or self.robot_id.lower().replace("-", "_") in parts

    # ------------------------------------------------------------------ robot -> ARCADIA
    def on_odom(self, m: Odometry) -> None:
        q = m.pose.pose.orientation
        self.pose = (m.pose.pose.position.x, m.pose.pose.position.y, m.pose.pose.position.z, yaw_of(q))
        self.speed = math.hypot(m.twist.twist.linear.x, m.twist.twist.linear.y)
        self.last_odom = time.time()
        if m.header.frame_id and m.header.frame_id != self.frame:
            self.frame = m.header.frame_id

    def on_fix(self, m: NavSatFix) -> None:
        if m.status.status < 0:
            return
        xy = self.to_xy(m.latitude, m.longitude)
        if not xy:
            return
        yaw = self.pose[3] if self.pose else 0.0
        if self.pose:   # heading from the track made good
            dx, dy = xy[0] - self.pose[0], xy[1] - self.pose[1]
            if math.hypot(dx, dy) > 0.3:
                yaw = math.atan2(dy, dx)
        self.pose = (xy[0], xy[1], max(0.0, (m.altitude or 0.0)) if self.robot_type == "scout_uav" else 0.0, yaw)
        self.last_odom = time.time()
        o = Odometry()
        o.header.stamp = self.stamp(); o.header.frame_id = self.frame; o.child_frame_id = f"{self.robot_id}/base_link"
        o.pose.pose.position.x, o.pose.pose.position.y, o.pose.pose.position.z = self.pose[0], self.pose[1], self.pose[2]
        o.pose.pose.orientation.z, o.pose.pose.orientation.w = math.sin(yaw / 2), math.cos(yaw / 2)
        o.twist.twist.linear.x = self.speed
        self.pub_odom.publish(o)

    def on_battery(self, m: BatteryState) -> None:
        pct = m.percentage
        if not math.isnan(pct):
            self.batt_pct = pct * 100 if pct <= 1.0 else pct
        if not math.isnan(m.voltage):
            self.batt_v = m.voltage
        if not math.isnan(m.current):
            self.batt_a = m.current
        self.charging = m.power_supply_status == BatteryState.POWER_SUPPLY_STATUS_CHARGING
        if self.status == "charging" and (not self.charging or self.batt_pct >= 99.5):     # full, or off the charger
            self.status = self.resting()
            self.emit("charged", battery_pct=round(self.batt_pct, 1))
        self.pub_batt.publish(Battery(stamp=self.stamp(), robot_id=self.robot_id, pct=float(self.batt_pct), voltage=float(self.batt_v),
                                      current_a=float(self.batt_a), power_w=float(abs(self.batt_a) * self.batt_v), solar_in_w=0.0, charging=self.charging))

    def on_reached(self, m: Bool) -> None:
        if m.data:
            self.reached_flag = True

    def on_hitched(self, m: Bool) -> None:
        """The unit to tow is on the hook: haul it to the drop-off."""
        if m.data and self.hitch_by and self.mission:
            self.towing = str(self.mission.get("target_robot", ""))
            self.emit("tow_attached", target=self.towing)
            self.drive_leg(self.wp_i, len(self.mission["_wps"]))

    def on_diag(self, m: DiagnosticArray) -> None:
        mine = [s for s in m.status if self.is_mine(s.name)]
        for s in mine:      # components report in messages of their own: a healthy battery says nothing about the motors
            (self.errors.add if level_of(s) >= 2 else self.errors.discard)(s.name)
        err = next((s for s in mine if level_of(s) >= 2), None)
        if err and not self.fault:
            self.fault = (err.name.split("/")[-1] or "fault").replace(" ", "_").lower()
            self.status = "fault"
            # it stops for this, so somebody has to fetch it, whatever the vendor calls the component
            self.emit("fault_detected", "ERROR", fault=self.fault, requires_tow=True, params={"message": err.message},
                      x=self.pose[0] if self.pose else 0.0, y=self.pose[1] if self.pose else 0.0, battery_pct=round(self.batt_pct, 1))
            self.drop_mission(reason=self.fault)
        elif self.fault and not self.errors:
            self.fault = ""
            self.status = self.resting()
            self.emit("fault_cleared", recharged=False)
            self.sync_stop()

    # ------------------------------------------------------------------ ARCADIA -> robot
    def on_command(self, msg: Command) -> None:
        payload = json.loads(msg.payload_json or "{}")
        if msg.kind == "world_load" and not msg.robot_id:
            origin = ((payload.get("world") or {}).get("farm") or {}).get("origin")
            if origin and not (self.get_parameter("origin_lat").value or self.get_parameter("origin_lon").value):
                self.origin = (float(origin["lat"]), float(origin["lng"]))
                self.get_logger().info(f"farm origin {self.origin[0]:.6f}, {self.origin[1]:.6f}")
            me = next((r for r in (payload.get("world") or {}).get("robots", []) if r.get("id") == self.robot_id), None)
            if me and not self.mission and self.status in ("idle", "offline"):      # a newly activated farm says who is switched on
                self.active = bool(me.get("active", True))
                self.status = self.resting()
            return
        if msg.kind == "zones" and not msg.robot_id:
            self.zones = [z for z in payload.get("zones", []) if len(z.get("xy", [])) >= 3]
            self.pub_zones.publish(String(data=json.dumps(self.zones, separators=(",", ":"))))
            for z in self.zones:
                if z.get("kind") != "keepout":
                    continue
                poly = PolygonStamped()
                poly.header.stamp = self.stamp(); poly.header.frame_id = self.frame
                poly.polygon.points = [Point32(x=float(x), y=float(y), z=0.0) for x, y in z["xy"]]
                self.pub_keepout.publish(poly)
            self.heed_zones()
            return
        if msg.kind == "estop" and not msg.robot_id:
            self.estop = True
            self.status = "estop"
            self.drop_mission(reason="emergency stop")
            return
        if msg.kind == "estop_release" and not msg.robot_id:
            self.estop = False
            if self.status == "estop":
                self.status = self.resting()
            self.sync_stop()      # still held until the next mission
            return
        if msg.robot_id != self.robot_id:
            return
        if msg.kind in ("mission", "tow"):
            if self.estop or self.fault or not self.active:
                self.emit("mission_failed", "WARN", mission_id=payload.get("mission_id", ""), reason="robot unavailable", kind=payload.get("kind"))
                return
            if msg.kind == "tow":
                payload["kind"] = "tow"
            self.start_mission(payload)
        elif msg.kind == "cancel" and self.mission and payload.get("mission_id") not in (None, "", self.mission.get("mission_id")):
            return      # meant for a mission that is not running here
        elif msg.kind in ("cancel", "return_home"):
            self.status = self.resting()
            self.drop_mission(reason="cancelled")
            if msg.kind == "return_home":
                self.emit("mission_failed", "INFO", reason="return_home is the vendor stack's dock routine on a real robot", kind="charge")
        elif msg.kind == "clear_fault":
            self.fault = ""
            self.errors.clear()      # a component that is still broken reports it again
            self.status = "charging" if payload.get("recharge") and self.charging and self.resting() == "idle" else self.resting()
            self.emit("fault_cleared", recharged=bool(payload.get("recharge")))
            self.sync_stop()
        elif msg.kind == "set_active":
            self.active = bool(payload.get("active", True))
            if not self.active:
                self.drop_mission(reason="powered down")
            if not self.active or self.status == "offline":
                self.status = self.resting()
            self.emit("robot_power", active=self.active)
        elif msg.kind == "chaos":
            self.get_logger().warning("chaos injection ignored on a real robot")

    def start_mission(self, m: dict) -> None:
        wps = [w for w in (self.waypoint_xy(w) for w in m.get("waypoints") or []) if w]
        if not wps:
            self.emit("mission_failed", "WARN", mission_id=m.get("mission_id", ""), reason="no usable waypoints (no ENU xy and no farm origin for lat/lng)", kind=m.get("kind"))
            return
        self.mission = {**m, "_wps": wps}
        self.status = "towing" if m.get("kind") == "tow" else "active"
        self.drive_leg(0, self.pickup() + 1 if m.get("kind") == "tow" else len(wps))
        self.emit("mission_started", kind=m.get("kind"))
        self.heed_zones()

    def heed_zones(self) -> None:
        """End a ground mission whose way ahead runs through a keep-out, before the robot gets there."""
        if not self.mission or not self.pose or self.robot_type == "scout_uav":
            return
        wps, m = self.mission["_wps"], self.mission
        way = [self.pose[:2], *wps[self.wp_i:], *(wps[int(m.get("loop_from") or 0):] if m.get("loop") else [])]
        if any(z.get("kind") == "keepout" and way_crosses(z["xy"], way) for z in self.zones):
            self.status = self.resting()
            self.drop_mission(reason="a keep-out zone lies on the way")

    def pickup(self) -> int:
        """Where a tow meets the unit."""
        return min(max(int(self.mission.get("pickup_index") or 0), 0), len(self.mission["_wps"]) - 1)

    def drive_leg(self, first: int, end: int) -> None:
        """Send the robot along waypoints first..end-1 of the mission."""
        self.wp_i, self.leg_end = first, end
        self.reached_flag = False
        self.hitch_by = 0.0
        wps = self.mission["_wps"][first:end]
        path = Path()
        path.header.stamp = self.stamp(); path.header.frame_id = self.frame
        path.poses = [self.pose_msg(x, y, z, 0.0) for x, y, z in wps]
        for i in range(1, len(path.poses)):   # orient each pose along the path
            a, b = path.poses[i - 1].pose.position, path.poses[i].pose.position
            yaw = math.atan2(b.y - a.y, b.x - a.x)
            for q in (path.poses[i - 1].pose.orientation, path.poses[i].pose.orientation):
                q.z, q.w = math.sin(yaw / 2), math.cos(yaw / 2)
        self.pub_plan.publish(path)
        self.hold = False
        self.sync_stop()
        self.pub_goal.publish(self.pose_msg(*wps[0]))

    # ------------------------------------------------------------------ progress
    def tick(self) -> None:
        now = time.time()
        if self.pose and not self._announced:
            self._announced = True
            self.emit("robot_online", type=self.robot_type, active=self.active, battery_pct=self.batt_pct, x=self.pose[0], y=self.pose[1])
        stale = self.last_odom and now - self.last_odom > float(self.get_parameter("offline_after_s").value)
        if self.hitch_by:
            if now > self.hitch_by:
                self.drop_mission(reason="the unit was not reported on the hook in time")
                self.status = self.resting()
        elif self.mission and self.pose and not stale:
            wps = self.mission["_wps"]
            x, y, _ = wps[self.wp_i]
            if self.reached_flag or math.hypot(x - self.pose[0], y - self.pose[1]) <= self.tol:
                self.reached_flag = False
                self.wp_i += 1
                m = self.mission
                if self.wp_i >= self.leg_end and m.get("kind") == "tow" and not self.towing:
                    self.wait_for_hitch()
                elif self.wp_i >= len(wps) and m.get("loop"):
                    self.drive_leg(min(max(int(m.get("loop_from") or 0), 0), len(wps) - 1), len(wps))    # the lap, not the way to it
                elif self.wp_i >= len(wps):
                    self.finish_mission()
                else:
                    self.pub_goal.publish(self.pose_msg(*wps[self.wp_i]))
        status = "offline" if stale else self.status
        self.pub_state.publish(State(stamp=self.stamp(), robot_id=self.robot_id, type=self.robot_type, status=status, active=self.active,
                                     mission_id=(self.mission or {}).get("mission_id", ""), fault=self.fault, latency_ms=0.0,
                                     motor_temp_c=0.0, cpu_load=0.0))

    def wait_for_hitch(self) -> None:
        """At the unit: stand still until it is reported on the hook."""
        self.halt()
        self.hitch_by = time.time() + float(self.get_parameter("hitch_timeout_s").value)
        self.get_logger().info(f"at {self.mission.get('target_robot')}: waiting for {self.ns}/hitched")

    def finish_mission(self) -> None:
        m = self.mission or {}
        kind = m.get("kind")
        work = {"seed": "seeded", "fertilise": "fertilised", "weed": "weeded", "spray": "sprayed", "harvest": "harvested"}.get(kind or "")
        if work and m.get("section"):
            self.emit(work, section=str(m["section"]), crop=m.get("crop", ""))
        if kind == "tow":
            self.emit("tow_complete", target=m.get("target_robot", ""))
            self.towing = ""
        self.emit("mission_complete", kind=kind, section=m.get("section"))
        self.status = self.resting()
        self.stand_down()


def level_of(status) -> int:
    """DiagnosticStatus.level is a ROS `byte`, which rclpy delivers as a bytes object."""
    return status.level[0] if isinstance(status.level, (bytes, bytearray)) else int(status.level)


def main(args=None) -> None:
    rclpy.init(args=args)
    node = StandardBridge()
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, rclpy.executors.ExternalShutdownException):
        pass
    finally:
        node.destroy_node()
        rclpy.try_shutdown()


if __name__ == "__main__":
    main()
