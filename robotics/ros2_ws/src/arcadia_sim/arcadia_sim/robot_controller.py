"""Webots *extern* robot controller that is also a rclpy node.

One process per robot (launched by arcadia_bringup with WEBOTS_CONTROLLER_URL set). It:
  * drives the Webots robot (differential drive UGV/AGV, or kinematic UAV) towards mission
    waypoints with pure-pursuit steering and LiDAR-based obstacle avoidance,
  * runs the torque-coupled battery model (motor torque feedback -> watts),
  * publishes nav_msgs/Odometry (50 Hz), sensor_msgs/Imu, arcadia_msgs/Battery, diagnostics,
  * publishes domain events (arcadia_msgs/Event) and listens to arcadia_msgs/Command,
  * honours Chaos Engine faults (motor jam = wheel locked, battery drop, latency = delayed odom,
    sensor glitch = biased localisation).
"""
from __future__ import annotations

import json
import math
import sys
import time
from collections import deque

from arcadia_sim.webots_env import setup_controller_path

setup_controller_path()
from controller import Supervisor  # noqa: E402  (Webots ctypes API; supervisor TRUE lets the UAV move itself)

import rclpy  # noqa: E402
from diagnostic_msgs.msg import DiagnosticArray, DiagnosticStatus, KeyValue  # noqa: E402
from geometry_msgs.msg import Quaternion, Twist  # noqa: E402
from nav_msgs.msg import Odometry  # noqa: E402
from rclpy.node import Node  # noqa: E402
from rclpy.qos import QoSProfile, ReliabilityPolicy  # noqa: E402
from sensor_msgs.msg import Imu, PointCloud2  # noqa: E402
from sensor_msgs_py import point_cloud2  # noqa: E402

from arcadia_msgs.msg import Battery, Command, Event, State  # noqa: E402
from arcadia_sim.behaviour import WORK_SPEED, BatteryModel, Behaviour, TrackGraph, join_tracks, point_in_ring  # noqa: E402

SPECS = {
    "scout_uav": {"max_speed": 6.0, "battery_wh": 900, "idle_w": 25, "solar_skin_w": 12, "cruise_alt": 6.0, "sensor_radius_m": 9.0, "v": 22.2},
    "seeder_ugv": {"max_speed": 1.4, "battery_wh": 2400, "idle_w": 60, "solar_skin_w": 0, "cruise_alt": 0.0, "sensor_radius_m": 2.0, "v": 48.0},
    "cropcare_ugv": {"max_speed": 1.8, "battery_wh": 1200, "idle_w": 50, "solar_skin_w": 40, "cruise_alt": 0.0, "sensor_radius_m": 1.5, "v": 48.0},
    "harvester_ugv": {"max_speed": 1.0, "battery_wh": 3200, "idle_w": 70, "solar_skin_w": 0, "cruise_alt": 0.0, "sensor_radius_m": 1.2, "v": 48.0},
    "logistics_agv": {"max_speed": 1.6, "battery_wh": 6000, "idle_w": 80, "solar_skin_w": 0, "cruise_alt": 0.0, "sensor_radius_m": 2.5, "v": 72.0},
}
WHEEL_RADIUS = 0.11
AXLE = 0.52


def yaw_to_quat(yaw: float) -> Quaternion:
    return Quaternion(x=0.0, y=0.0, z=math.sin(yaw / 2), w=math.cos(yaw / 2))


LIDAR_MOUNT = {"seeder_ugv": (0.5, 0.32), "logistics_agv": (0.75, 0.31)}  # m ahead of the centre, m above the ground (protos)
LOOKAHEAD_M = 1.5  # pure-pursuit look-ahead along the current track leg
PAD_REACH_M = 4.5  # parked once this close to a yard pad's centre (pads are 6 x 6 m with buildings)
YARD_CLEAR_M = 7.0  # within this of any pad centre the yard structures never stop a unit
PAD_CLEAR_M = 9.0  # within this of the pad being parked on, the yard building ahead is not an obstacle


class ArcadiaRobot(Node):
    def __init__(self) -> None:
        self.wb = Supervisor()
        name = self.wb.getName()  # e.g. uav-1
        self.self_node = self.wb.getSelf()
        self.tr_field = self.self_node.getField('translation')
        self.rot_field = self.self_node.getField('rotation')
        super().__init__(f"robot_{name.replace('-', '_')}")
        self.robot_id = name
        self.robot_type = self.wb.getCustomData() or ("scout_uav" if name.startswith("uav") else "logistics_agv" if name.startswith("agv") else "seeder_ugv")
        self.spec = SPECS.get(self.robot_type, SPECS["seeder_ugv"])
        self.dt = self.wb.getBasicTimeStep() / 1000.0
        self.is_uav = self.robot_type == "scout_uav"
        self.active = not name.startswith("agv")  # the AGV boots powered-down (hardware cap)
        self._told = False      # the backend has said whether this unit is on: that counts more than the farm plan
        self.home_xy: tuple[float, float] | None = None
        self.graph = self.tracks = TrackGraph(None)  # the farm's track network (ground units drive on tracks only)
        self._leg_key: tuple | None = None
        self.yard: list[tuple[float, float]] = []  # pad centres: masts, sheds and shelters stand here
        self._leg_from: tuple[float, float] = (0.0, 0.0)
        self.docks: list[tuple[float, float]] = []
        self.irradiance = 1.0
        self.leaving: set[str] = set()    # keep-out zones it was reset in: it may drive out of them
        self.zones: list[dict] = []   # keep-out / slow zones (ENU rings) from the backend
        self.estop = False

        self.b = Behaviour(name, self.robot_type, self.spec,
                           BatteryModel(self.spec["battery_wh"], idle_w=self.spec["idle_w"], solar_skin_w=self.spec["solar_skin_w"],
                                        nominal_v=self.spec["v"]))

        # ---- devices
        self.gps = self.wb.getDevice("gps"); self.gps.enable(int(self.dt * 1000))
        self.imu = self.wb.getDevice("imu"); self.imu.enable(int(self.dt * 1000))
        # Gyro/accelerometer need a Physics node; the kinematic UAV has none, so they may be absent.
        self.gyro = self.wb.getDevice("gyro")
        self.accel = self.wb.getDevice("accel")
        for dev in (self.gyro, self.accel):
            if dev is not None:
                dev.enable(int(self.dt * 1000))
        self.lidar = None
        self.motors = []
        if self.is_uav:
            self.props = [self.wb.getDevice(f"prop{i}") for i in range(1, 5)]
            for p in self.props:
                p.setPosition(float("inf")); p.setVelocity(0.0)
        else:
            self.motors = [self.wb.getDevice(n) for n in ("fl_wheel", "fr_wheel", "rl_wheel", "rr_wheel")]
            for m in self.motors:
                m.setPosition(float("inf")); m.setVelocity(0.0)
                m.enableTorqueFeedback(int(self.dt * 1000))
            try:
                self.lidar = self.wb.getDevice("lidar"); self.lidar.enable(int(self.dt * 1000)); self.lidar.enablePointCloud()
            except Exception:  # noqa: BLE001
                self.lidar = None

        # ---- ROS interfaces
        sensor_qos = QoSProfile(depth=5, reliability=ReliabilityPolicy.BEST_EFFORT)
        ns = f"/arcadia/{name.replace('-', '_')}"  # ROS topic names cannot contain hyphens
        self.pub_odom = self.create_publisher(Odometry, f"{ns}/odom", sensor_qos)
        self.pub_imu = self.create_publisher(Imu, f"{ns}/imu", sensor_qos)
        self.pub_points = self.create_publisher(PointCloud2, f"{ns}/points", sensor_qos)   # the Webots LiDAR, robot frame
        self._last_points = 0.0
        self.pub_batt = self.create_publisher(Battery, f"{ns}/battery", 10)
        self.pub_state = self.create_publisher(State, f"{ns}/state", 10)
        self.pub_diag = self.create_publisher(DiagnosticArray, "/diagnostics", 10)
        self.pub_event = self.create_publisher(Event, "/arcadia/event", 50)
        self.create_subscription(Command, "/arcadia/command", self.on_command, 50)
        self.create_subscription(Twist, f"{ns}/cmd_vel", self.on_cmd_vel, 10)
        self.manual_twist: Twist | None = None
        self.manual_until = 0.0
        self.odom_delay: deque = deque()
        self.diag_timer_t = 0.0
        self.glitch_bias = (0.0, 0.0)
        self.jammed_wheel: int | None = None
        self.tow_follow_target: str | None = None
        self.get_logger().info(f"{name} ({self.robot_type}) online, dt={self.dt*1000:.0f}ms, active={self.active}")
        self._announced, self._mistaken = False, 0

    # ------------------------------------------------------------------ ROS callbacks
    def on_cmd_vel(self, msg: Twist) -> None:
        self.manual_twist = msg
        self.manual_until = self.b.sim_time + 0.5

    def _publish_points(self, header) -> None:
        """The rover's LiDAR cloud (Webots lidar device) as sensor_msgs/PointCloud2 at 2 Hz, the same topic a
        real robot publishes, in the robot frame with z from the ground; telemetry_throttle thins it for the
        dashboard."""
        if self.lidar is None or self.b.sim_time - self._last_points < 0.5:
            return
        self._last_points = self.b.sim_time
        try:
            cloud = self.lidar.getPointCloud()
        except Exception:  # noqa: BLE001
            return
        if not cloud:
            return
        stride = max(1, len(cloud) // 1024)
        mx, mz = LIDAR_MOUNT.get(self.robot_type, LIDAR_MOUNT["seeder_ugv"])   # the device reports from its own position
        pts = [(p.x + mx, p.y, p.z + mz) for p in cloud[::stride] if math.isfinite(p.x) and math.isfinite(p.y) and math.isfinite(p.z)]
        if not pts:
            return
        h = type(header)(); h.stamp = header.stamp; h.frame_id = f"{self.robot_id}/base_link"
        self.pub_points.publish(point_cloud2.create_cloud_xyz32(h, pts))

    def on_command(self, msg: Command) -> None:
        if msg.kind == "heartbeat":     # taken for the real robot that had this id before: our announcement got lost
            self._mistaken = self._mistaken + 1 if self.robot_id in json.loads(msg.payload_json or "{}").get("real", {}) else 0
            if self._mistaken >= 3:
                self._announced, self._mistaken = False, 0
            return
        if msg.kind == "world_load":
            try:
                world = json.loads(msg.payload_json).get("world") or {}
                me = next((r for r in world.get("robots", []) if r["id"] == self.robot_id), None)
                self.docks = [(i["x"], i["y"]) for i in world.get("infrastructure", []) if str(i.get("kind", "")).endswith("dock")]
                self.yard = [(i["x"], i["y"]) for i in world.get("infrastructure", [])]
                self.tracks = TrackGraph(world.get("track_graph"))
                self.plan_graph()
                if me:
                    home = next((i for i in world.get("infrastructure", []) if i["id"] == me.get("home")), None)
                    if home:
                        self.home_xy = (home["x"], home["y"])
                    # A world (re)broadcast must never wipe live state: only an idle/offline, healthy
                    # unit takes the power flag from the world config, and only until the backend has spoken.
                    if not self._told and self.b.fault is None and self.b.mission is None and self.b.status in ("idle", "offline"):
                        self.active = bool(me.get("active", True))
                        self.b.status = "idle" if self.active else "offline"
            except json.JSONDecodeError:
                pass
            return
        if msg.kind == "zones" and not msg.robot_id:
            try:
                self.zones = [z for z in json.loads(msg.payload_json or "{}").get("zones", []) if len(z.get("xy", [])) >= 3]
                self.plan_graph()
                if not self.is_uav:
                    self.b.heed_zones(self.keepouts(), self.position())
            except (ValueError, json.JSONDecodeError):
                pass
            return
        if msg.kind == "estop" and not msg.robot_id:  # fleet emergency stop: halt now, drop the mission
            self.estop = True
            self.b.cancel("emergency stop")
            if self.motors:
                self.set_wheels(0.0, 0.0)
            if self.active and self.b.status in ("idle", "active", "returning", "towing"):
                self.b.status = "estop"
            self.get_logger().warning("EMERGENCY STOP engaged")
            return
        if msg.kind == "estop_release" and not msg.robot_id:
            self.estop = False
            if self.b.status == "estop":
                self.b.status = "idle"
            self.get_logger().info("emergency stop released")
            return
        if msg.kind == "set_irradiance" and not msg.robot_id:  # broadcast from the weather model
            try:
                self.irradiance = float(json.loads(msg.payload_json or "{}").get("irradiance", 1.0))
            except (ValueError, json.JSONDecodeError):
                pass
            return
        if msg.robot_id != self.robot_id:
            return
        try:
            p = json.loads(msg.payload_json or "{}")
        except json.JSONDecodeError:
            p = {}
        pos = self.position()
        if msg.kind in ("mission", "tow"):
            if msg.kind == "tow":
                p["kind"] = "tow"
            # reach the first waypoint along the tracks, from where we really are
            joined = p if self.is_uav else join_tracks(p, self.graph, pos[0], pos[1])
            if not self.active or joined is None:   # powered down, nothing would ever end this mission
                self.emit({"kind": "mission_failed", "robot_id": self.robot_id, "mission_id": p.get("mission_id", ""), "severity": "WARN",
                           "payload": {"reason": "robot unavailable" if not self.active else "no track route to the first waypoint", "kind": p.get("kind")}})
                return
            self.b.start_mission(joined, self.home_xy)
            if not self.is_uav:
                self.b.heed_zones(self.keepouts(), pos)     # planned just before a zone was drawn
        elif msg.kind == "cancel":
            meant = p.get("mission_id")
            if not meant or not self.b.mission or self.b.mission.get("mission_id") == meant:   # else: not running here
                self.b.cancel()
        elif msg.kind == "return_home":
            route = self.dock_route(pos)
            if route:
                self.b.start_mission({"mission_id": p.get("mission_id", ""), "kind": "charge",
                                      "waypoints": [{"x": x, "y": y, "z": 0.0} for x, y in route]}, route[-1])
        elif msg.kind == "chaos":
            self.b.inject(p.get("fault", "motor_jam"), p.get("params", {}), pos[:2])
            if p.get("fault") == "motor_jam" and self.motors:
                self.jammed_wheel = {"front_left": 0, "front_right": 1, "rear_left": 2, "rear_right": 3}.get(
                    p.get("params", {}).get("wheel", "front_left"), 0)
            if p.get("fault") == "sensor_glitch":
                b = float(p.get("params", {}).get("bias_m", 0.8))
                self.glitch_bias = (b, -b * 0.6)
        elif msg.kind == "clear_fault":
            if self.b.fault is not None and self.b.fault.kind == "geofence":
                self.leaving = {z.get("id") for z in self.zones_at(pos)}
            self.b.clear_fault(bool(p.get("recharge", False)))
            self.jammed_wheel = None
            self.glitch_bias = (0.0, 0.0)
        elif msg.kind == "set_active":
            on, self._told = bool(p.get("active", True)), True
            if on == self.active:
                return
            if p.get("repeat") and (self.b.mission or self.b.fault):    # nobody's order: carry on, and say so
                self.emit({"kind": "robot_power", "robot_id": self.robot_id, "payload": {"active": self.active}})
                return
            self.active = on
            if not self.active:
                self.b.cancel("powered down")
                for e in self.b.drain_events():     # the control loop does not run while powered down
                    self.emit(e)
            self.b.status = "offline" if not self.active else "estop" if self.estop else "idle"
            self.emit({"kind": "robot_power", "robot_id": self.robot_id, "payload": {"active": self.active}})
        elif msg.kind == "set_irradiance":
            self.irradiance = float(p.get("irradiance", 1.0))
        elif msg.kind == "set_view":
            pass  # handled by the supervisor

    # ------------------------------------------------------------------ helpers
    def position(self) -> tuple[float, float, float]:
        v = self.gps.getValues()
        return (v[0], v[1], v[2])

    def yaw(self) -> float:
        return self.imu.getRollPitchYaw()[2]

    def keepouts(self) -> list[list]:
        return [z["xy"] for z in self.zones if z.get("kind") == "keepout"]

    def zones_at(self, p) -> list[dict]:
        """The keep-out zones that cover a point."""
        return [z for z in self.zones if z.get("kind") == "keepout" and point_in_ring(z["xy"], p[0], p[1])]

    def plan_graph(self) -> None:
        """The tracks this robot may use on its own: without the stretches in a keep-out zone."""
        self.graph = self.tracks.without(self.keepouts())

    def dock_route(self, pos) -> list[tuple[float, float]]:
        """Route to the nearest charging dock: straight for the UAV, by track length for ground units
        (the dock with the shortest straight line can be the far side of a bed)."""
        docks = self.docks or ([self.home_xy] if self.home_xy else [])
        if self.is_uav:     # it may fly over a zone, not land in one
            docks = [d for d in docks if not self.zones_at(d)]
        if not docks:
            return []
        if self.is_uav or not self.graph:
            d = min(docks, key=lambda d: (d[0] - pos[0]) ** 2 + (d[1] - pos[1]) ** 2)
            return [d]
        best: list[tuple[float, float]] = []
        best_len = math.inf
        for d in docks:
            r = self.graph.route(pos[0], pos[1], d[0], d[1])
            if not r or math.dist(r[-1], d) > self.tracks.snap(*d)[2] + 1.5:   # a zone closes the way to this dock
                continue
            length = math.dist(pos[:2], r[0]) + sum(math.dist(a, b) for a, b in zip(r, r[1:]))
            if length < best_len:
                best, best_len = r + [d], length
        return best

    def emit(self, e: dict) -> None:
        msg = Event()
        msg.stamp = self.get_clock().now().to_msg()
        msg.kind = e["kind"]; msg.robot_id = e.get("robot_id", self.robot_id); msg.section = e.get("section", "") or ""
        msg.mission_id = e.get("mission_id", "") or ""; msg.severity = e.get("severity", "INFO")
        msg.payload_json = json.dumps(e.get("payload", {}), separators=(",", ":"))
        self.pub_event.publish(msg)

    # ------------------------------------------------------------------ control
    def drive_ugv(self, target: dict | None, pos, yaw) -> float:
        """Pure pursuit with LiDAR avoidance. Returns commanded linear speed."""
        if self.b.fault and self.b.fault.kind == "stuck_terrain":
            # Bogged down: no traction. Wheels are stopped (a spinning wheel on rigid-body physics
            # would just drive away); the supervisor also pins the chassis until the winch frees it.
            self.set_wheels(0.0, 0.0)
            return 0.0
        if target is None or self.b.immobilised:
            self.set_wheels(0.0, 0.0)
            return 0.0
        tx, ty = target["x"] + self.glitch_bias[0], target["y"] + self.glitch_bias[1]
        dx, dy = tx - pos[0], ty - pos[1]
        dist = math.hypot(dx, dy)
        # A tow approaches another robot: the winch attaches from ~2 m, and the target itself must
        # not be treated as an obstacle during the final approach.
        m = self.b.mission or {}
        approaching_robot = m.get("kind") == "tow" and self.b.tow_phase == 0 and self.b.wp_i >= self.b.pickup_index
        last_wp = self.b.wp_i == len(m.get("waypoints") or []) - 1
        # Yard pads carry buildings (the repair shelter and storage shed are ~7 m wide): a unit parking
        # there has arrived once it is on the pad apron, and the building ahead is not an obstacle.
        parking = m.get("kind") in ("charge", "tow") and last_wp
        reach = 3.0 if approaching_robot else PAD_REACH_M if parking else 0.8  # winch cable / pad apron / waypoint
        if dist < reach:
            self.set_wheels(0.0, 0.0)
            self.b.reached(target)
            return 0.0
        # Path following, not goal seeking: steer at a look-ahead point on the leg from the previous
        # waypoint to this one, so any sideways error (after a junction turn, wheel slip, a jammed
        # tow) is pulled back onto the track centre line instead of persisting for a 200 m tramline.
        ax_, ay_ = self.leg_start(m, pos)
        lx, ly = tx - ax_, ty - ay_
        leg = math.hypot(lx, ly)
        if leg > 1e-3:
            ux, uy = lx / leg, ly / leg
            along = (pos[0] - ax_) * ux + (pos[1] - ay_) * uy
            ahead = min(leg, max(0.0, along) + LOOKAHEAD_M)
            gx, gy = ax_ + ux * ahead, ay_ + uy * ahead
        else:
            gx, gy = tx, ty
        desired = math.atan2(gy - pos[1], gx - pos[0])
        err = math.atan2(math.sin(desired - yaw), math.cos(desired - yaw))
        # Controlled traffic: on a tramline the vehicle must never swerve onto the beds. Anything in
        # a narrow cone straight ahead (another unit, a person) makes it stop and wait; bed edges
        # flanking the lane fall outside the cone.
        # The harvest pass is the one time a unit drives on a bed: the crop ahead is what it cuts,
        # not an obstacle.
        cutting = self.b.on_pass and m.get("kind") == "harvest"
        blocked = False
        # Yard pads carry fixed structures (solar masts, wind towers, sheds): on or next to a pad they
        # are not obstacles, whether the unit is arriving or leaving.
        on_yard = any((pos[0] - x) ** 2 + (pos[1] - y) ** 2 < YARD_CLEAR_M ** 2 for x, y in self.yard)
        if self.lidar is not None and dist > 3.5 and not cutting and not on_yard and not (parking and dist < PAD_CLEAR_M):
            ranges = self.lidar.getRangeImage()
            n = len(ranges)
            if n:
                fov = self.lidar.getFov()
                for i in range(n):
                    ang = -fov / 2 + fov * i / max(1, n - 1)
                    if abs(ang) < math.radians(15) and 0.15 < ranges[i] < 1.2:
                        blocked = True
                        break
        vmax = self.spec["max_speed"]
        for z in self.zones:  # slow zones cap the speed
            if z.get("kind") == "slow" and z.get("speed_mps") and point_in_ring(z["xy"], pos[0], pos[1]):
                vmax = min(vmax, float(z["speed_mps"]))
        if self.b.on_pass:
            vmax = min(vmax, WORK_SPEED)  # tool engaged on the work pass
        if abs(err) > 0.5:
            # Large heading error (junction turn): pivot in place, the wheels stay on the track
            v, w = 0.0, math.copysign(1.6, err)
        else:
            v = vmax * (1.0 - abs(err) / 0.5 * 0.6) * min(1.0, dist / 2.0 + 0.3)
            w = 2.0 * err
        if blocked:
            v = 0.0
        if self.manual_twist and self.b.sim_time < self.manual_until:
            v, w = self.manual_twist.linear.x, self.manual_twist.angular.z
        self.set_wheels(v, w)
        return v

    def leg_start(self, m: dict, pos) -> tuple[float, float]:
        """Start of the current leg: the previous waypoint, or where the unit was when it set off."""
        key = (m.get("mission_id"), self.b.wp_i)
        if key != self._leg_key:
            wps = m.get("waypoints") or []
            if 0 < self.b.wp_i <= len(wps):
                prev = wps[self.b.wp_i - 1]
                self._leg_from = (prev["x"], prev["y"])
            else:
                self._leg_from = (pos[0], pos[1])
            self._leg_key = key
        return self._leg_from

    def set_wheels(self, v: float, w: float) -> None:
        vl = (v - w * AXLE / 2) / WHEEL_RADIUS
        vr = (v + w * AXLE / 2) / WHEEL_RADIUS
        vmax = self.motors[0].getMaxVelocity() if self.motors else 20.0
        vl, vr = max(-vmax, min(vmax, vl)), max(-vmax, min(vmax, vr))
        for i, m in enumerate(self.motors):
            if self.jammed_wheel is not None and i == self.jammed_wheel:
                m.setVelocity(0.0)
                continue
            m.setVelocity(vl if i % 2 == 0 else vr)

    def fly_uav(self, target: dict | None, pos) -> float:
        """Kinematic flight: the UAV proto is a physics-less rigid body moved by a supervisor-free
        trick - propeller motors spin for visuals while the controller sets velocity through a
        virtual thrust (Webots 'Propeller' nodes). To stay light on an iGPU we approximate with a
        linear-velocity command on the propellers' parent via wheels-less kinematics."""
        for p in self.props:
            p.setVelocity(60.0 if self.b.status in ("active", "returning") else 15.0)
        if target is None or self.b.immobilised:
            self._uav_cmd = (0.0, 0.0, 0.0)
            return 0.0
        tx, ty, tz = target["x"], target["y"], target.get("z", self.spec["cruise_alt"]) or self.spec["cruise_alt"]
        dx, dy, dz = tx - pos[0], ty - pos[1], tz - pos[2]
        dist = math.hypot(dx, dy)
        if dist < 0.6 and abs(dz) < 0.6:
            self._uav_cmd = (0.0, 0.0, 0.0)
            self.b.reached(target)
            return 0.0
        vmax = self.spec["max_speed"]
        v = min(vmax, dist * 1.2)
        vx, vy = (dx / dist * v, dy / dist * v) if dist > 1e-6 else (0.0, 0.0)
        vz = max(-2.0, min(2.0, dz * 1.5))
        self._uav_cmd = (vx, vy, vz)
        return v

    # ------------------------------------------------------------------ main loop
    def spin(self) -> None:
        last_odom = 0.0
        last_batt = 0.0
        self._uav_cmd = (0.0, 0.0, 0.0)
        while self.wb.step(int(self.dt * 1000)) != -1 and rclpy.ok():
            rclpy.spin_once(self, timeout_sec=0.0)
            pos = self.position()
            yaw = self.yaw()
            if not self._announced and self.b.sim_time > 0.5:  # let publishers match before announcing
                self._announced = True
                self.emit({"kind": "robot_online", "payload": {"type": self.robot_type, "active": self.active,
                                                               "battery_pct": self.b.battery.pct, "x": pos[0], "y": pos[1]}})
            if not self.active:
                if self.motors:
                    self.set_wheels(0.0, 0.0)
                if self.b.sim_time - last_batt >= 0.5:
                    last_batt = self.b.sim_time
                    self.publish_odom(pos, yaw, 0.0)  # parked units still report where they are
                    self.publish_state(0.0)
                    self.publish_diag(pos, 0.0)
                self.b.sim_time += self.dt
                continue
            # safety: an engaged e-stop holds the unit; a ground unit inside a keep-out stops with a fault
            if self.estop:
                if self.motors:
                    self.set_wheels(0.0, 0.0)
                self.b.sim_time += self.dt
                if self.b.sim_time - last_batt >= 0.5:
                    last_batt = self.b.sim_time
                    self.publish_odom(pos, yaw, 0.0); self.publish_state(0.0); self.publish_diag(pos, 0.0)
                continue
            if not self.is_uav and self.b.fault is None:
                inside = self.zones_at(pos)
                self.leaving &= {z.get("id") for z in inside}
                for z in inside:
                    if z.get("id") not in self.leaving:
                        self.b.inject("geofence", {"zone": z.get("name") or z.get("id", "")}, pos[:2])
                        break
            # reflex: nearest charging dock by travel distance, along the tracks for ground units
            self.b.low_battery_rth(lambda pos=pos: self.dock_route(pos))
            target = self.b.tick(self.dt, pos, self.irradiance)
            speed = self.fly_uav(target, pos) if self.is_uav else self.drive_ugv(target, pos, yaw)
            # torque-coupled battery drain: mechanical power = sum(|torque_i * omega_i|) at the wheels,
            # plus drivetrain losses; clamped so collision spikes cannot empty a pack.
            if self.is_uav:
                torque_w = 380.0 * (speed / self.spec["max_speed"]) ** 1.3 + (90.0 if pos[2] > 0.5 else 0.0)
            elif self.b.immobilised:
                torque_w = 0.0  # electronics only
            else:
                # Skid-steer wheel scrub inflates torque feedback (all four wheels are fixed), so the
                # mechanical term is scaled to a realistic drivetrain draw and clamped.
                # Rolling resistance of a ~180 kg rover at 1.4 m/s is ~250 W; turning scrub adds more.
                mech_w = sum(abs(m.getTorqueFeedback()) * abs(m.getVelocity()) for m in self.motors)
                torque_w = min(mech_w * 0.12, 450.0) + 120.0 * (speed / self.spec["max_speed"])
            if self.b.status != "charging":
                self.b.battery.step(self.dt, torque_w, self.irradiance)
            self.b.motor_temp = min(88.0, self.b.motor_temp + self.dt * 0.9 * (speed / self.spec["max_speed"])) if speed > 0.05 \
                else max(34.0, self.b.motor_temp - self.dt * 0.6)
            if self.b.fault and self.b.fault.kind == "motor_jam":
                self.b.motor_temp = 92.0
            self.b.check_battery_death(pos)
            for e in self.b.drain_events():
                self.emit(e)
            # UAV kinematics: integrate the velocity command (the UAV proto has no physics)
            if self.is_uav and hasattr(self, "_uav_cmd"):
                self.uav_integrate(pos)
            now = self.b.sim_time
            if now - last_odom >= 0.02:
                last_odom = now
                self.publish_odom(pos, yaw, speed)
            if now - last_batt >= 0.5:
                last_batt = now
                self.publish_battery(torque_w)
                self.publish_state(speed)
                self.publish_diag(pos, speed)
        self.destroy_node()

    def uav_integrate(self, pos) -> None:
        """The UAV proto is kinematic (no Physics node) to stay cheap on an iGPU: integrate the
        velocity command and move the node directly (this controller runs with supervisor TRUE)."""
        vx, vy, vz = self._uav_cmd
        if abs(vx) + abs(vy) + abs(vz) < 1e-4 and pos[2] >= 0.29:
            return
        nx, ny, nz = pos[0] + vx * self.dt, pos[1] + vy * self.dt, max(0.3, pos[2] + vz * self.dt)
        self.tr_field.setSFVec3f([nx, ny, nz])
        if abs(vx) + abs(vy) > 1e-3:
            self.rot_field.setSFRotation([0.0, 0.0, 1.0, math.atan2(vy, vx)])
        self.self_node.resetPhysics()

    def publish_odom(self, pos, yaw, speed) -> None:
        msg = Odometry()
        msg.header.stamp = self.get_clock().now().to_msg()
        msg.header.frame_id = "map"
        msg.child_frame_id = self.robot_id
        msg.pose.pose.position.x, msg.pose.pose.position.y, msg.pose.pose.position.z = pos
        msg.pose.pose.orientation = yaw_to_quat(yaw)
        msg.twist.twist.linear.x = speed
        g = self.gyro.getValues() if self.gyro is not None else (0.0, 0.0, 0.0)
        msg.twist.twist.angular.z = g[2]
        if self.b.latency_ms > 0:  # chaos: network latency -> delayed, lossy odometry
            self.odom_delay.append((time.time() + self.b.latency_ms / 1000.0, msg))
            while self.odom_delay and self.odom_delay[0][0] <= time.time():
                _, m = self.odom_delay.popleft()
                if hash(m.header.stamp.nanosec) % 10 > 3:
                    self.pub_odom.publish(m)
        else:
            self.pub_odom.publish(msg)
        self._publish_points(msg.header)
        imu = Imu()
        imu.header = msg.header
        imu.orientation = msg.pose.pose.orientation
        a = self.accel.getValues() if self.accel is not None else (0.0, 0.0, 9.81)
        imu.linear_acceleration.x, imu.linear_acceleration.y, imu.linear_acceleration.z = a
        imu.angular_velocity.x, imu.angular_velocity.y, imu.angular_velocity.z = g
        self.pub_imu.publish(imu)

    def publish_battery(self, torque_w: float) -> None:
        msg = Battery()
        msg.stamp = self.get_clock().now().to_msg()
        msg.robot_id = self.robot_id
        msg.pct = self.b.battery.pct
        msg.voltage = self.b.battery.voltage
        msg.power_w = self.b.battery.power_w
        msg.current_a = msg.power_w / max(1.0, msg.voltage)
        msg.solar_in_w = self.spec["solar_skin_w"] * self.irradiance
        msg.charging = self.b.status == "charging"
        self.pub_batt.publish(msg)

    def publish_state(self, speed: float) -> None:
        b = self.b
        m = State()
        m.stamp = self.get_clock().now().to_msg()
        m.robot_id = self.robot_id
        m.type = self.robot_type
        m.status = b.status if self.active else "offline"
        m.active = self.active
        m.mission_id = (b.mission or {}).get("mission_id", "") or ""
        m.fault = b.fault.kind if b.fault else ""
        m.latency_ms = b.latency_ms
        m.motor_temp_c = b.motor_temp
        m.cpu_load = 0.18 + 0.35 * (speed / self.spec["max_speed"]) + (0.3 if b.mission else 0.0)
        self.pub_state.publish(m)

    def publish_diag(self, pos, speed) -> None:
        arr = DiagnosticArray()
        arr.header.stamp = self.get_clock().now().to_msg()
        b = self.b
        def st(name, level, message, **kv):
            s = DiagnosticStatus(name=f"arcadia/{self.robot_id}/{name}", hardware_id=self.robot_id, level=level, message=message)
            s.values = [KeyValue(key=k, value=str(v)) for k, v in kv.items()]
            return s
        OK, WARN, ERR = DiagnosticStatus.OK, DiagnosticStatus.WARN, DiagnosticStatus.ERROR
        temp = b.motor_temp
        motor_level = ERR if (b.fault and b.fault.kind == "motor_jam") else WARN if temp > 75 else OK
        batt_level = ERR if b.battery.pct < 8 else WARN if b.battery.pct < 25 else OK
        net_level = ERR if b.latency_ms > 2000 else WARN if b.latency_ms > 400 else OK
        cpu = 0.18 + 0.35 * (speed / self.spec["max_speed"]) + (0.3 if b.mission else 0.0)
        arr.status = [
            st("motors", motor_level, "jammed" if motor_level == ERR else "nominal", temperature_c=f"{temp:.1f}", torque_feedback=f"{sum(abs(m.getTorqueFeedback()) for m in self.motors):.2f}" if self.motors else "n/a"),
            st("battery", batt_level, "critical" if batt_level == ERR else "low" if batt_level == WARN else "nominal", pct=f"{b.battery.pct:.1f}", voltage=f"{b.battery.voltage:.1f}", power_w=f"{b.battery.power_w:.0f}"),
            st("network", net_level, "degraded" if net_level else "nominal", latency_ms=f"{b.latency_ms:.0f}"),
            st("compute", WARN if cpu > 0.85 else OK, "nominal", cpu_load=f"{cpu:.2f}"),
            st("localisation", WARN if (b.fault and b.fault.kind == "sensor_glitch") else OK, "glitch" if (b.fault and b.fault.kind == "sensor_glitch") else "nominal", x=f"{pos[0]:.2f}", y=f"{pos[1]:.2f}", z=f"{pos[2]:.2f}"),
        ]
        self.pub_diag.publish(arr)


def main(args=None) -> None:
    rclpy.init(args=args)
    node = ArcadiaRobot()
    try:
        node.spin()
    except KeyboardInterrupt:
        pass
    finally:
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main(sys.argv)
