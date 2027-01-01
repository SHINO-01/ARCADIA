# Integrating a real robot

ARCADIA talks to robots through one small contract (`docs/PROTOCOL.md`): `arcadia_msgs/Command`
in, `arcadia_msgs/State`, `Battery` and `Event` out, standard `nav_msgs/Odometry` for the pose.
The simulation implements that contract in `arcadia_sim/robot_controller`. A real machine
implements it with `arcadia_robot_adapter/standard_bridge`, which sits between the ARCADIA topics
and the standard ROS 2 interfaces every navigation stack already has. Nothing else changes: the
same `telemetry_throttle`, rosbridge and backend serve a simulated and a real fleet. The adapter
announces its robot as real, and ARCADIA is stricter with those (section 5).

```
 backend ──rosbridge──▶ /arcadia/command ──▶ standard_bridge ──▶ <ns>/plan (nav_msgs/Path)
                                                   │             <ns>/goal_pose (PoseStamped)
                                                   │             <ns>/estop (Bool), <ns>/cmd_vel (zero Twist)
                                                   │             /arcadia/keepout (PolygonStamped)
 backend ◀─rosbridge── /arcadia/telemetry ◀─ telemetry_throttle ◀─ <ns>/odom, <ns>/battery, <ns>/state
                        /arcadia/event    ◀──────── standard_bridge ◀─ <ns>/odom | <ns>/fix, <ns>/battery_state,
                                                                        <ns>/reached, /diagnostics
```

`<ns>` is `/arcadia/<robot id with _>`: `ugv-1` → `/arcadia/ugv_1`.

## 1. What the robot must provide

| Topic | Type | Notes |
|---|---|---|
| `<ns>/odom` | `nav_msgs/Odometry` | pose in the farm frame (ENU metres from the farm origin, x east, y north, yaw CCW from east). Any rate; the throttle resamples to 5–10 Hz. |
| `<ns>/fix` | `sensor_msgs/NavSatFix` | instead of, or as well as, `odom`: the bridge converts WGS84 to ENU with the farm origin it receives in `world_load` (or `origin_lat`/`origin_lon` parameters) and republishes `odom`. RTK is advisable for bed-level work (beds are 1.5–6 m wide). |
| `<ns>/battery_state` | `sensor_msgs/BatteryState` | `percentage` (0–1 or 0–100), `voltage`, `current`; `power_supply_status` CHARGING shows the robot as charging and keeps automatic work away from it. |
| `<ns>/reached` | `std_msgs/Bool` | optional. `true` when the stack reports the current goal reached; otherwise the bridge uses distance (`goal_tolerance_m`). |
| `<ns>/hitched` | `std_msgs/Bool` | logistics AGV only. A tow stops at the unit to fetch; publish `true` once it is on the hook (from the winch, or a button), and the bridge sends the way to the repair station. Without it the tow is given up after `hitch_timeout_s` and goes back to the operator. |
| `<ns>/points` | `sensor_msgs/PointCloud2` | optional. The robot's LiDAR in the robot frame (x forward, y left, z up from the ground). A single flat ring left at z = 0 is drawn at 0.6 m. `telemetry_throttle` thins it to ≤ 600 points at ≤ 2 Hz (`/arcadia/scan`) and the dashboard draws the real scan around the robot in place of the simulated one. |
| `/diagnostics` | `diagnostic_msgs/DiagnosticArray` | optional. A status with the robot id as one segment of its name (`arcadia/ugv-1/motors`) at level `ERROR` becomes an ARCADIA fault (incident, tow if the fleet has an AGV). It clears when every name that reported an error is back below `ERROR`; names may come in separate messages. |

## 2. What the robot must consume

| Topic | Type | Meaning |
|---|---|---|
| `<ns>/plan` | `nav_msgs/Path` (latched) | the whole mission: on-track waypoints to the work, then the work pass. Ground missions never leave the tramlines, headland and lanes of the layout; the drone's path is free. Use it for Nav2's `FollowPath`/`NavigateThroughPoses` or your own follower. |
| `<ns>/goal_pose` | `geometry_msgs/PoseStamped` | the current waypoint, re-published each time the previous one is reached. For stacks that take one goal at a time (Nav2 `NavigateToPose`). |
| `<ns>/estop` | `std_msgs/Bool` (latched) | `true` on the fleet emergency stop, a cancel, a detected fault, the end of a mission, and whenever no mission has been accepted (including after the bridge restarts): stop motion now and hold until `false`, which comes with the next mission. With all of these `plan` is replaced by an empty path. |
| `<ns>/cmd_vel` | `geometry_msgs/Twist` | a zero twist is published with every stop, for stacks without an e-stop input. The bridge never drives the robot otherwise. |
| `/arcadia/keepout` | `geometry_msgs/PolygonStamped` (latched, one per zone) | keep-out zones in the farm frame. The backend already routes around them; feed them to your costmap too (Nav2 keepout filter) so a local planner cannot cut through one. |
| `/arcadia/zones_json` | `std_msgs/String` (latched) | every zone (`keepout` and `slow` with `speed_mps`) as JSON for custom stacks. |

Work passes: a `seed` / `fertilise` / `weed` / `spray` / `harvest` mission ends with a pass down
a bed section. The bridge reports the pass done when the last waypoint is reached; if your
implement controller knows better (an actual seed-count, a harvest weight) publish `reached`
only when it is finished, and extend `finish_mission()` to attach `kg` to the `harvested` event.

## 3. Running it

```bash
# on the robot (or a base station on the robot's network)
cd robotics/ros2_ws && colcon build --packages-ignore arcadia_supervisor      # that one needs Webots
source install/setup.bash
ros2 launch arcadia_bringup real_robot.launch.py robots:=ugv-1 api_url:=http://farm-server:8080/api
```

The launch starts one `standard_bridge` per id, `telemetry_throttle`, `rosbridge_websocket`
on :9090 and `world_fetcher`. On the server set `ARCADIA_BRIDGE_MODE=ros` and
`ARCADIA_ROSBRIDGE_URL=ws://<robot or base station>:9090`; the backend pushes `world_load` and the
zones on connect, dispatches missions and reads telemetry exactly as it does for Webots.

Parameters of `standard_bridge`: `robot_id`, `robot_type` (`scout_uav`, `seeder_ugv`,
`cropcare_ugv`, `harvester_ugv`, `logistics_agv`; inferred from the id prefix), `goal_tolerance_m`
(1.0), `frame_id` (`map`), `origin_lat`/`origin_lon`, `odom_topic`/`fix_topic`/`battery_topic`
overrides, `offline_after_s` (10: no odometry for this long → `offline`), `hitch_timeout_s` (600),
`link_timeout_s` (5: ARCADIA silent for this long → stop and give the mission up), `pose_timeout_s`
(3: the same when the robot reports no position). The launch file passes the last two on.

Robot ids are fleet-wide and fixed by the farm's world config (`uav-1`, `ugv-1`, `ugv-2`,
`ugv-3`, `agv-1`); a real machine takes the id of the role it plays, and its type decides which
jobs it is given: the seeder sows and fertilises, crop care weeds, sprays and fertilises, the
harvester harvests.

## 4. Drones (PX4 / ArduPilot)

Run MAVROS on the companion computer and remap:

```bash
ros2 run arcadia_robot_adapter standard_bridge --ros-args -p robot_id:=uav-1 \
  -r /arcadia/uav_1/fix:=/mavros/global_position/global \
  -r /arcadia/uav_1/battery_state:=/mavros/battery
```

Then a small node of your own turns `<ns>/goal_pose` into `/mavros/setpoint_position/local`
(or a mission upload) and `<ns>/estop` into a **hold (loiter)**, then a landing or RTL if it stays
`true`. Never map it to disarm: it is also `true` after a cancel, and disarming in the air drops the
aircraft. The altitude in the waypoints is above ground in metres. MAVSDK works the same way outside ROS.

## 5. Coordinates and safety, in one place

* Frame: ENU metres from the farm origin (`world.farm.origin`, WGS84). `M_PER_DEG_LAT = 111 320`,
  longitude scaled by `cos(lat)`. Headings in radians, CCW from east.
* The backend refuses a route through a keep-out and halts dispatch while the fleet e-stop is
  engaged; the bridge enforces both again on the robot (`estop` topic, keep-outs latched), and
  the robot's own stack must enforce them a third time with its costmap and hardware e-stop.
  ARCADIA is a fleet manager, not a safety controller: it is not a substitute for the
  machine's own safety-rated stop circuit.
* The adapter stops the robot (`estop` true, empty `plan`) and gives the mission up when ARCADIA has
  been silent for `link_timeout_s` or the robot's position for `pose_timeout_s`. It never picks the
  old mission up again: a new order is needed. This runs on the robot's side of the network, but it
  cannot help when the adapter itself dies: keep a watchdog of your own in the follower.
* A real robot starts under manual control, also after its adapter restarts, the link returns
  or an emergency stop:
  automatic work begins only after somebody presses **Auto**. `ARCADIA_AUTO_DISPATCH=false` switches
  automatic work off altogether.
* Real robots get no orders while the Simulation sandbox is open, nor while they are silent (5 s;
  after 10 s they show as `offline`). The sandbox cannot be opened while one is on a mission.
* ARCADIA remembers which robots are real and which of them are switched off, across farms, restarts and
  a workspace reset. Re-planning, changing or deleting the farm stops them and ends their missions.
* When the link drops, a real robot is shown as lost, also in `auto` mode. The simulated twin takes
  the fleet over only after the operator has switched the real robots off.
* Slow zones: the speed cap is in `/arcadia/zones_json` (`speed_mps`); apply it in the local
  planner.
* Status words the dashboard expects on `State.status`: `idle active returning charging fault
  stranded towing towed offline estop`.

## 6. What has and has not been tested

Tested: the bridge against synthetic `Odometry`, a `mission` command with two waypoints
(`plan` and successive `goal_pose` publication, `mission_started` → `mission_complete`,
the `seeded` event for the section), the fleet `estop` (status `estop`, latched `Bool`), and a
synthetic `PointCloud2` thinned to `/arcadia/scan`. In Webots the rovers' LiDAR publishes the
same `PointCloud2`, so the dashboard shows the physics simulator's real scan.
Covered by `robotics/tests` without a robot: the stop, cancel, power and fault handling, patrol laps, and a
tow that waits for `hitched`.
Not tested: any physical robot. Nothing in this repository has driven hardware; the contract
above is the whole surface a vendor needs to implement, and `arcadia_sim/robot_controller` is a
complete reference implementation of the robot side.
