# A thinned LiDAR scan for the dashboard twin (from sensor_msgs/PointCloud2 on <ns>/points)
builtin_interfaces/Time stamp
string robot_id
float32[] xyz          # flattened x,y,z triples in the robot frame (x forward, y left, z up), metres
float32 range_max
uint32 source_points   # points in the full cloud before thinning
