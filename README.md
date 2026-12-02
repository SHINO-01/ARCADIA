# ARCADIA

**A farm you can run before it exists.** Draw a field on a map; ARCADIA reads the land from
satellite images and ten years of weather, lays out the crop beds and the lanes machines drive on,
picks the crop that pays best, and then runs the farm: weather, soil water and crops day by day, with
a drone and rovers scouting, sowing, weeding and harvesting in a 3D world you can watch from above or
through the robots' own eyes.

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/SHINO-01/ARCADIA?quickstart=1)

![The 3D twin: a low-poly farm built from a real field, with the fleet at work](docs/media/03-twin-overview.gif)

*North Field, Madera County, California: 18 ha drawn on the map, 251 crop-bed sections, five robots.
[Full video](docs/media/03-twin-overview.mp4).*

## See it work

| | |
|---|---|
| ![Operations](docs/media/02-operations.gif) **The farm, live, in 3D.** Every bed carries its crop at the height the model says it has grown; the robots move on the lanes between the beds, never on the crop. Click a robot, right-click the ground, and it goes there; draw a keep-out on the ground and every route avoids it. [Video](docs/media/02-operations.mp4) | ![Drone POV](docs/media/04-twin-pov.gif) **Through the drone's eyes.** Helios, the scout drone, flying its survey over the beds. The camera sits on the drone; the buildings and trees come from the satellite image of the real field. [Video](docs/media/04-twin-pov.mp4) |
| ![Follow and dispatch](docs/media/05-twin-follow-dispatch.gif) **Send a rover somewhere.** Gaia, the seeder, seen from behind. A click on the ground in the 3D view sends it there along the lanes. [Video](docs/media/05-twin-follow-dispatch.mp4) | ![World model](docs/media/06-world-model.gif) **What if a drought hits?** The World view: weather, soil water, crop stages and the yield forecast. In the sandbox you fast-forward whole seasons and inject droughts, heatwaves, frost, storms, pests or an irrigation failure. [Video](docs/media/06-world-model.mp4) |
| ![Breakdown and tow](docs/media/07-chaos-recovery.gif) **When a robot breaks.** A jammed motor strands Gaia in the field. The dashboard asks the operator; on confirmation Atlas, the logistics vehicle, wakes up, drives the lanes to Gaia, winches it and tows it to the repair station. (4× speed.) [Video](docs/media/07-chaos-recovery.mp4) | ![Alerts and analytics](docs/media/08-alerts-analytics.gif) **Alerts and numbers.** Statistical anomaly alerts (drought, heatwaves, waterlogging, disease clusters, irrigation shortfalls), robot incidents, harvest totals, water balance and energy. [Video](docs/media/08-alerts-analytics.mp4) |

![Farm setup](docs/media/setup-wizard.png)

*The five-step setup: boundary, site analysis, adaptive layout, crop, go live.*

## How it works, in five steps

1. **Draw the field.** Search for a place on the satellite map and draw the boundary. Any shape, any
   size.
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
no game engine download, about 55 000 triangles, so it runs on a laptop with integrated graphics.
With Webots installed, the same robots run in a physics simulation (wheels, torque, LiDAR, batteries)
and the dashboard switches to it automatically.

## Try it

**Live demo:** <https://arcadia-jjjrx6rwr449hprq-8080.app.github.dev> — sign in with **Admin** /
**@dm1n**. It runs in a GitHub Codespace, which stops after 30 minutes idle and only forwards its
port while someone has it open; if the page does not load, press the Codespaces badge above and
GitHub builds you a private copy in a few minutes (free account, about 120 core-hours a month).
Every copy seeds the same demo farm and uses the same demo sign-in.

**Share your own live copy:** make the Codespace port public (`gh codespace ports visibility
8080:public -c <name>`, or the Ports panel in VS Code) and send the link; the sign-in is on by
default. After an idle stop, open the Codespace once (browser or VS Code) so it forwards the port
again, then re-run that command: the visibility falls back to *private* on every restart. For a link
that stays up, run the stack on a small VPS (`docs/HOSTING.md`) or locally with `--tunnel`. On your own machine `setup.sh --demo --tunnel` gives a free public https address instead.
Change the demo password in **Alerts → Users** before sharing anything real.

**On your own machine** (Docker; Linux, macOS or Windows):

```bash
git clone https://github.com/SHINO-01/ARCADIA.git && ARCADIA/setup.sh --demo
```

then open http://localhost:8080. Add `--full` on an Ubuntu x86-64 desktop to install the physics
simulator too (ROS 2 + Webots), and `--tunnel` for a free public https address.

Day to day: `docker compose up -d` starts it, `docker compose down` stops it, `make sim` starts the
physics simulator. The full operator's guide is in [docs/SETUP.md](docs/SETUP.md).

## What is inside

| Part | In plain words |
|---|---|
| **Site analysis** | Satellite tiles, ten years of ERA5 weather, SoilGrids soil. Roads and obstacles found with ridge filters and skeleton tracing. |
| **Adaptive layout** | Controlled-traffic farming: beds, tramlines, headland, alleys, service lanes around obstacles, yard pads. Orientation optimised per zone; a connectivity repair guarantees every bed is reachable. |
| **World model** | Daily weather generator, FAO-56 soil-water balance per bed section, crop growth, nitrogen, weeds, disease, heat/frost/drought damage, statistical anomaly detection, Monte Carlo yield forecasts. Real-time twin plus a fast-forward sandbox. |
| **Fleet** | Helios (scout drone), Gaia (seeder), Aegis (crop care), Ceres (harvester), Atlas (logistics and towing). Robots only ever drive on the lanes; harvest is the one pass down a bed. Two robots active at a time on a laptop. |
| **Dashboard** | React. The satellite map for drawing the field, then the 3D farm for everything else: RTS-style unit control, keep-out and slow zones drawn on the ground, Poly Pizza models for crops, trees, buildings, yard and robots, overview / top / follow / robot POV cameras with a simulated LiDAR, world model, alerts, analytics. |
| **Field data** | Boundaries in from GeoJSON, KML/KMZ or zipped Shapefiles; the farm out as GeoJSON and the as-applied record as CSV. |
| **Safety and identity** | Fleet emergency stop, keep-out zones that routing and the robots themselves respect, slow zones, an audit log of every action with who did it, and a sign-in with viewer / operator / admin roles (on by default; demo account Admin / @dm1n). |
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
* The 3D models are low-poly Poly Pizza assets (`node frontend/scripts/fetch_models.mjs` with a free
  Poly Pizza key downloads them; a plain stand-in shows where one is missing).
* Sign-in is optional (`ARCADIA_AUTH_REQUIRED`). Without it, share a Codespace port as private.

## Credits

Satellite imagery © Esri, Maxar, Earthstar Geographics. Weather from ERA5 via Open-Meteo. Soil from
SoilGrids. Place search by OpenStreetMap Nominatim. Simulation ideas borrowed from
[sim-env-builder](https://github.com/YangLiu68/sim-env-builder) (MIT): poses over a WebSocket into a
browser viewer, robot POV cameras, a scene quality score.
