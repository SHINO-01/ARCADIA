"""ARCADIA on real robots: no Webots, no simulated controllers.

    ros2 launch arcadia_bringup real_robot.launch.py robots:=ugv-1,uav-1 [api_url:=http://farm-server:8080/api]
        [goal_tolerance_m:=1.0] [origin_lat:=0 origin_lon:=0] [link_timeout_s:=5.0] [pose_timeout_s:=3.0]

Starts one `standard_bridge` per robot (ARCADIA commands <-> nav_msgs/Path, PoseStamped goals,
Bool e-stop; Odometry / NavSatFix / BatteryState / diagnostics -> ARCADIA state), plus the same
telemetry_throttle, rosbridge_websocket (+rosapi) and world_fetcher the simulation uses. The
vendor's own navigation stack runs beside this launch and talks to the bridge's topics
(see docs/INTEGRATION.md).
"""
from __future__ import annotations

import os

from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, OpaqueFunction
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def _nodes(context, *args, **kwargs):
    robots = [r.strip() for r in LaunchConfiguration("robots").perform(context).split(",") if r.strip()]
    api_url = LaunchConfiguration("api_url").perform(context)
    tol = float(LaunchConfiguration("goal_tolerance_m").perform(context))
    lat = float(LaunchConfiguration("origin_lat").perform(context))
    lon = float(LaunchConfiguration("origin_lon").perform(context))
    limits = {k: float(LaunchConfiguration(k).perform(context)) for k in ("link_timeout_s", "pose_timeout_s")}
    bringup_share = get_package_share_directory("arcadia_bringup")
    bridges = [
        Node(package="arcadia_robot_adapter", executable="standard_bridge", name=f"bridge_{r.replace('-', '_')}", output="screen",
             parameters=[{"robot_id": r, "goal_tolerance_m": tol, "origin_lat": lat, "origin_lon": lon, **limits}], respawn=True, respawn_delay=3.0)
        for r in robots
    ]
    throttle = Node(package="arcadia_sim", executable="telemetry_throttle", name="telemetry_throttle", output="screen",
                    parameters=[{"rate_hz": 5.0, "robots": robots}])
    rosbridge = Node(package="rosbridge_server", executable="rosbridge_websocket", name="rosbridge_websocket", output="screen",
                     parameters=[os.path.join(bringup_share, "config", "rosbridge.yaml")])
    rosapi = Node(package="rosapi", executable="rosapi_node", name="rosapi", output="screen")
    fetcher = Node(package="arcadia_sim", executable="world_fetcher", name="world_fetcher", output="screen",
                   parameters=[{"api_url": api_url}])
    return [*bridges, throttle, rosbridge, rosapi, fetcher]


def generate_launch_description() -> LaunchDescription:
    return LaunchDescription([
        DeclareLaunchArgument("robots", default_value="ugv-1", description="comma-separated ARCADIA robot ids"),
        DeclareLaunchArgument("api_url", default_value="http://localhost:8080/api"),
        DeclareLaunchArgument("goal_tolerance_m", default_value="1.0"),
        DeclareLaunchArgument("origin_lat", default_value="0.0", description="farm origin override (else from world_load)"),
        DeclareLaunchArgument("origin_lon", default_value="0.0"),
        DeclareLaunchArgument("link_timeout_s", default_value="5.0", description="stop the robot when ARCADIA is silent for this long"),
        DeclareLaunchArgument("pose_timeout_s", default_value="3.0", description="stop the robot when it reports no position for this long"),
        OpaqueFunction(function=_nodes),
    ])
