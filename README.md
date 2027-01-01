# ARCADIA

**A farm you can run before it exists.** Draw a field on a map; ARCADIA reads the land from
satellite images and ten years of weather, lays out the crop beds and the lanes machines drive on,
picks the crop that pays best, and then runs the farm: weather, soil water and crops day by day, with
a drone and rovers scouting, sowing, weeding and harvesting in a 3D world you can watch from above,
through the robots' own eyes, or purely as their sensors measure it.

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/SHINO-01/ARCADIA?quickstart=1)

![A flight over the farm: the map, a rover driving between the crop beds, the drone's own view, and the same farm as the sensors measure it](docs/media/00-overview.webp)

*North Field, Madera County, California: 16 ha drawn on the map, 477 crop-bed sections, five robots.
Everything after the first step is this 3D view; at the end the world is switched off and only the robots'
sensor readings stay. Every plant, tree, building and robot in it is generated
in code in the browser: there are no model or texture files. [Video](docs/media/00-overview.mp4)*

## See it work

Every feature, start to finish. Each clip plays by itself; the link beside it is the full-quality video.
Most are filmed in the simulation sandbox, fast-forwarded until a crop stands in the beds.

**Getting in and setting up a farm**

| | |
|---|---|
| ![Sign in](docs/media/01-sign-in.webp) **Sign in.** Accounts with viewer / operator / admin roles; every action is written to the audit log with who did it. The demo account is Admin / @dm1n. (Loading the farm is 6× speed.) [Video](docs/media/01-sign-in.mp4) | ![Farm wizard](docs/media/15-farm-wizard.webp) **Draw a field.** The only step that uses a satellite map: outline the boundary (or import a GeoJSON / KML / Shapefile), name it, and the site analysis starts: satellite imagery for roads, buildings, trees and water; real elevations to confirm it is flat farmland; ten years of weather; the soil (a typical loam when the soil service is down). (2× speed.) [Video](docs/media/15-farm-wizard.mp4) |
| ![Layout and crop](docs/media/15b-layout-and-crop.webp) **Lay it out, pick the crop.** The adaptive layout: crop beds, the lanes machines drive on (tramlines), the turning strip round the edge (headland) and a way round every obstacle, scored out of 100 before it goes live, shown straight away in 3D. Then every crop is simulated for a whole season on this soil and climate and ranked by yield, margin and risk. (2× speed, the optimiser 8×.) [Video](docs/media/15b-layout-and-crop.mp4) | ![Farm live](docs/media/02-farm-live.webp) **Go live.** The finished wizard stays beside the field in 3D. A live farm runs on real time, one second per second, with the real sun; this clip is from the sandbox, where the crop already stands. [Video](docs/media/02-farm-live.mp4) |

**Running the farm**

| | |
|---|---|
| ![Operations map](docs/media/03-operations-map.webp) **The farm from above.** A camera like the one in a strategy game, locked to the farm: drag, arrow keys or the screen edge to pan, wheel to zoom, never a horizon. Tilled beds with every row at the crop's real spacing, grass between them, wheel tracks on the lanes, the yard, the hedgerows, all moving in the wind. [Video](docs/media/03-operations-map.mp4) | ![RTS orders](docs/media/04-rts-orders.webp) **Give orders.** Click a unit, right-click the ground to send it there; shift+right-click lays waypoints, Patrol loops them. Ground robots only ever drive on the lanes. (2× speed.) [Video](docs/media/04-rts-orders.mp4) |
| ![Task on a bed](docs/media/05-task-on-bed.webp) **A task on a bed.** Arm Sow, Fertilise, Weed, Spray or Harvest and drop it on a bed section; the dispatcher plans the on-track route and the work pass. [Video](docs/media/05-task-on-bed.mp4) | ![Keep-out zone](docs/media/06-keepout-zone.webp) **Keep-out zones.** Click the corners on the ground, Enter to close. Routes go round it, the ground robots refuse to enter it (the drone may fly over), and a slow zone caps their speed. Here the lane is blocked, so Gaia takes the next one and comes back to it on the far side. (The drive is 8× speed.) [Video](docs/media/06-keepout-zone.mp4) |
| ![Emergency stop](docs/media/07-estop.webp) **Emergency stop.** One button halts every robot and blocks dispatch until it is released. [Video](docs/media/07-estop.mp4) | ![Breakdown and tow](docs/media/11-chaos-recovery.webp) **When a robot breaks.** A jammed motor strands Gaia in the field. The dashboard asks the operator; on confirmation Atlas, the logistics vehicle, wakes up, drives the lanes to Gaia, hitches it and tows it to the repair station. (6× speed.) [Video](docs/media/11-chaos-recovery.mp4) |

**Seeing what the robots see**

| | |
|---|---|
| ![Cameras](docs/media/08-twin-cameras.webp) **Four cameras.** Map, top, a chase camera behind any unit, and the robot's own point of view. [Video](docs/media/08-twin-cameras.mp4) | ![LiDAR](docs/media/09-lidar.webp) **LiDAR.** A laser scanner that measures the distance to everything around the robot. You see the rover's scan, a bird's-eye panel, and every bed section, tree, building and robot detected as its own object. When a real robot sends its own scans, they are drawn here in place of the simulated ones. [Video](docs/media/09-lidar.mp4) |
| ![Sensor view](docs/media/09b-sensor-view.webp) **Sensor view.** The farm as the robots' instruments measure it, with the world itself switched off: no ground, no crops, no buildings, only readings. Press **V** on a live farm, and again to come back. [Video](docs/media/09b-sensor-view.mp4) | **Reading it.** *LiDAR*: points coloured by height, building up a map as the robot drives. *Radar*: diamonds ahead, red when closing and blue when moving away. *Proximity*: arcs round the body, green to red. *Motion*: heading, track and range rings. *Crop*: the plant-health (NDVI) readings where the drone took them. Each can be switched off, and the panel says whether a number comes from the robot or is simulated. |

![Operations: the fleet list beside the 3D farm](docs/media/hero-operations.jpg)

*Operations: the fleet on the left, the farm on the right.*

![Following a rover between the beds](docs/media/hero-twin.jpg)

*The chase camera behind Gaia, with the LiDAR panel.*

![The same farm in the sensor view](docs/media/hero-sensor.jpg)

*The sensor view: LiDAR points coloured by height, radar echoes as diamonds, and the readings on the right.*

![Maize, wheat, soybean and tomato](docs/media/crops.jpg)

*The four crops ARCADIA can grow, each drawn at its own row spacing: maize and ripe wheat above, soybean
and ripe tomato below.*

**The agronomy and the records**

| | |
|---|---|
| ![World model](docs/media/10-world-model.webp) **What if a drought hits?** Weather, soil water, crop stages, campaigns and the yield forecast. In the sandbox you fast-forward whole seasons and inject droughts, heatwaves, frost, storms, pests or an irrigation failure; nothing there touches the real-time farm. Here the rain stops and the irrigation pump fails with it. (4× speed.) [Video](docs/media/10-world-model.mp4) | ![Alerts, audit, users](docs/media/12-alerts-audit-users.webp) **Alerts, audit log, accounts.** A fault raises an incident, the operator resets it remotely. Statistical anomalies, the chaos engine, the event feed, who did what, and (for admins) user accounts. [Video](docs/media/12-alerts-audit-users.mp4) |
| ![Import and export](docs/media/13-import-export.webp) **Field data in and out.** Import a boundary from GeoJSON, KML or a zipped Shapefile; export the farm as GeoJSON and the as-applied record as CSV. [Video](docs/media/13-import-export.mp4) | ![Analytics](docs/media/14-analytics.webp) **Numbers.** Crop growth and water balance day by day, harvest totals, energy, fleet statistics and the dispatch queue. [Video](docs/media/14-analytics.mp4) |

![Farm setup](docs/media/setup-wizard.jpg)

*The five-step setup: boundary, site analysis, adaptive layout, crop, go live.*

## How it works, in five steps

1. **Draw the field.** Find your land on the satellite map and draw the boundary. Any shape,
   from 0.2 to 200 hectares. The first time, a welcome window lets you search for a place by name. If
   there is already a farm, as in the demo, choose **+ New farm** in the list at the top of the **Farm**
   view and drag the map to your land.
2. **Read the land.** ARCADIA finds the roads, buildings, trees and water already there from the
   satellite image (classic image processing, no neural network), checks the real elevations so you
   know the field is flat farmland and not a housing estate, and fetches ten years of real weather
   for that spot and the soil type. The map is only for this first step: from the layout onwards
   everything is the 3D farm.
3. **Lay out the farm.** Long crop beds in the direction that fits the shape best, lanes between them
   for the machines, a turning track around the edge, lanes around every obstacle, docks and a repair
   station in a yard outside the field. A pre-flight check scores the layout out of 100 before it goes
   live.
4. **Pick the crop.** Every candidate crop is simulated for a whole season on this soil and climate,
   many times with different weather. You see yield, margin and risk, and choose.
5. **Go live.** The farm runs on real time, one second per second, with the real sun. Helios scouts,
   Gaia sows and side-dresses, Aegis weeds and sprays, Ceres harvests, Atlas tows. A virtual fleet
   works alongside them so a big field still gets planted on time.

Everything you see in the 3D view is drawn in your browser from the farm's own data: no video stream,
no game engine and no model files to download. The scene draws one to three million triangles and holds
about 60 frames a second on a laptop with integrated graphics (measured on an Intel UHD at 1440 × 900); on a
slower machine it lowers its own detail.
With Webots installed, the same robots run in a physics simulation (wheels, torque, LiDAR, batteries)
and the dashboard switches to it automatically.

## Try it

**In your browser, nothing to install (GitHub Codespaces):**

1. Press the **Open in GitHub Codespaces** badge at the top of this page (a free GitHub account is
   enough: about 120 core-hours a month, which is roughly 30 hours of this 4-core machine).
2. Accept the defaults and press **Create codespace**. GitHub builds the stack and seeds the demo
   farm; this takes 4–6 minutes the first time. The terminal at the bottom shows `setup.sh` working
   through site analysis, layout and crop choice, and ends with the sign-in line.
3. A browser tab opens on the dashboard (if it does not, open the **Ports** panel and click the globe
   next to *ARCADIA dashboard*). Sign in with **Admin** / **@dm1n**.
4. You land on the **Farm** view with North Field already live. Press **3** (Operations) for the 3D
   farm: drag or use the arrow keys to pan, the wheel to zoom. Click Gaia, the seeder, in the list on
   the left, then right-click the ground to send it there. Helios and Gaia start switched on; the other
   robots are off, and two can be on at a time. The other keys are [below](#keys-worth-knowing).
5. The live farm runs in real time, so at first you see bare soil. To see crops grow, press
   **Simulation** in the bar at the top and choose the fastest speed, **1 d / 4 s** (a day every four
   seconds). The crop is sown when its season comes round; a whole year takes about 25 minutes.
   **Back to real-time** returns to the live farm, which the simulation never changes.
6. The codespace stops after 30 minutes idle; reopen it from https://github.com/codespaces and the
   farm resumes where it was. To show it to someone else, make the port public (**Ports** panel →
   right-click the row → *Port visibility* → *Public*, or `gh codespace ports visibility 8080:public`)
   and send the link. The sign-in stays on, but the demo login is published on this page and is an admin
   account, so change its password first under **Alerts** → **Users**. The port goes back to private
   whenever the codespace restarts.

**On your own machine** (Linux, macOS, or Windows inside WSL 2). You need Git, curl, Python 3 (for the
demo farm) and Docker. On a Mac, install [Docker Desktop](https://docs.docker.com/get-docker/) and start
it first. On Linux the script offers to install Docker for you; log out and in once afterwards, before
using the `docker compose` commands below.

```bash
git clone https://github.com/SHINO-01/ARCADIA.git && ARCADIA/setup.sh --demo
```

then open the address it prints at the end (http://localhost:8080, or the next free port). Add `--full`
on an Ubuntu 26.04 x86-64 desktop to install the physics simulator too (ROS 2 + Webots), and `--tunnel`
for a free public https address (change the demo password before you share it).

Day to day, inside the `ARCADIA` folder: `docker compose up -d` starts it, `docker compose down` stops it
(after `--tunnel`, use `docker compose --profile tunnel down`, which also closes the public address), and
`make sim` starts the physics simulator. The full operator's guide is in [SETUP.md](SETUP.md).

### Keys worth knowing

| Key | What it does |
|---|---|
| **1** to **6** | Farm, World, Operations, 3D Twin, Alerts, Analytics (2 to 6 need a live farm) |
| **O**, **T**, **F**, **P** | In the 3D farm: map camera, from the top, following a robot, the robot's own view |
| **V** | In the 3D view of a live farm: sensor view on and off |
| **S**, **H** | In Operations: stop the selected robots, send them to their dock |
| **Esc** | Cancel, or clear the selection |

## What is inside

| Part | In plain words |
|---|---|
| **Site analysis** | Satellite tiles, ten years of ERA5 weather, SoilGrids soil. Roads and obstacles found with ridge filters and skeleton tracing. |
| **Adaptive layout** | Controlled-traffic farming: beds, tramlines, headland, alleys, service lanes around obstacles, yard pads. Orientation optimised per zone; a connectivity repair guarantees every bed is reachable. |
| **World model** | Daily weather generator, FAO-56 soil-water balance per bed section, crop growth, nitrogen, weeds, disease, heat/frost/drought damage, statistical anomaly detection, Monte Carlo yield forecasts. Real-time twin plus a fast-forward sandbox. |
| **Fleet** | Helios (scout drone), Gaia (seeder), Aegis (crop care), Ceres (harvester), Atlas (logistics and towing). Robots only ever drive on the lanes; harvest is the one pass down a bed. Two robots active at a time on a laptop. |
| **Dashboard** | React. The satellite map for drawing the field, then the 3D farm for everything else: RTS-style unit control, keep-out and slow zones drawn on the ground, crops, trees, buildings, yard and robots generated in code, overview / top / follow / robot POV cameras with a simulated LiDAR, a sensor view that shows only what the robots measure, world model, alerts, analytics. |
| **Field data** | Boundaries in from GeoJSON, KML/KMZ or zipped Shapefiles; the farm out as GeoJSON and the as-applied record as CSV. |
| **Safety and identity** | Fleet emergency stop, keep-out zones that routing and the ground robots themselves respect (the drone may fly over them), slow zones, an audit log of every action with who did it, and a sign-in with viewer / operator / admin roles (on by default; demo account Admin / @dm1n). |
| **Simulators** | Webots + ROS 2 (physics, native) or the built-in headless twin (anywhere, including Codespaces). Same commands, telemetry and events for both. |
| **Chaos engine** | Random motor jams, battery collapses, GPS glitches, network drops and bogging down in mud, to exercise the recovery procedures. |
| **Backend** | FastAPI, Celery, Redis, PostgreSQL + TimescaleDB, Caddy, all in Docker Compose. |

For the full engineering account, from the Webots supervisor to how a click in the browser turns a
wheel, read [docs/ENGINEERING.md](docs/ENGINEERING.md); its animated system diagram is
[docs/arcadia-system.drawio](docs/arcadia-system.drawio). Free hosting options are compared in
[docs/HOSTING.md](docs/HOSTING.md).

## Honest limits

* It is a simulation. No physical robot has run on this code. The robot-side contract is on standard
  ROS 2 interfaces (`nav_msgs/Path`, `PoseStamped` goals, `Bool` e-stop, `Odometry` / `NavSatFix` /
  `BatteryState` in) through `arcadia_robot_adapter`; [docs/INTEGRATION.md](docs/INTEGRATION.md) is
  the vendor guide.
* Perception is mocked: the drone "sees" a bed when it flies over it, and the measurements are the
  model's truth plus sensor noise. There is no image recognition.
* In the sensor view, radar, proximity, the drone's altimeter and the roll and pitch are simulated in the
  browser: no robot sends them yet. The LiDAR is simulated too until a robot sends its own scans.
  Position, speed, battery, motor and crop readings come from the robots (here, simulated robots).
* The 3D farm is drawn from code: plants, trees, buildings, robots, ground and sky are generated in the
  browser, with no model or texture files. The buildings outside the field stand where the satellite
  image shows them, but their looks are invented.
* The sign-in is on by default and can be turned off (`setup.sh --no-auth`). If you turn it off in a
  Codespace, keep the port private: on a public port anyone with the link could control the farm.

## Credits

Satellite imagery © Esri, Maxar, Earthstar Geographics. Weather from ERA5 via Open-Meteo. Soil from
SoilGrids. Place search by OpenStreetMap Nominatim. Simulation ideas borrowed from
[sim-env-builder](https://github.com/YangLiu68/sim-env-builder) (MIT): poses over a WebSocket into a
browser viewer, robot POV cameras, a scene quality score.

## Licence

ARCADIA is released under the [MIT licence](LICENSE). The satellite imagery, weather, soil and map data
belong to the providers credited above and keep their own terms, including where they appear in the
pictures and clips. The bundled [nlohmann/json](https://github.com/nlohmann/json) header is also MIT.
