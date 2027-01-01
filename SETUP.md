# ARCADIA: setup and usage guide

Everything needed to run ARCADIA and to use it, in one place: in the browser with GitHub Codespaces
(nothing to install), on your own machine with Docker, and optionally with the Webots physics
simulator. The [README](README.md) says what the project is; [docs/ENGINEERING.md](docs/ENGINEERING.md)
says how it works inside.

Contents: [1. Codespaces](#1-github-codespaces-nothing-to-install) · [2. Local setup](#2-local-setup) ·
[3. The demo sign-in](#3-the-demo-sign-in) · [4. Using it](#4-using-it) · [5. Operating it](#5-operating-it) ·
[6. Stopping and clean-up](#6-stopping-and-clean-up)

## 1. GitHub Codespaces (nothing to install)

1. Open <https://github.com/SHINO-01/ARCADIA> and press **Code → Codespaces → Create codespace on
   main** (or the *Open in GitHub Codespaces* badge in the README). A free GitHub account is enough:
   the free tier is about 120 core-hours a month, roughly 30 hours of the 4-core machine the project
   asks for.
2. Leave the defaults and create it. The devcontainer installs Docker, builds the stack and runs
   `setup.sh --cloud --demo --yes`: it creates the demo farm, runs the site analysis (satellite
   imagery, real elevations, ERA5 climate, SoilGrids soil), lays the field out, simulates every crop
   for a season and activates the best one. First build: 4–6 minutes. The terminal at the bottom shows
   the progress and ends with the sign-in line.
3. A browser tab opens on the dashboard; if it does not, open the **Ports** panel (bottom of the
   editor) and press the globe icon next to *ARCADIA dashboard*. Sign in with **Admin / @dm1n**.
4. Use it as described in [section 4](#4-using-it). The Codespace runs the headless digital twin (no
   Webots: there is no display in the cloud), which drives the robots, the world model and the 3D twin.
5. **Sharing it.** Make the port public (Ports panel → right-click the row → *Port visibility* →
   *Public*, or `gh codespace ports visibility 8080:public -c <name>` from a terminal) and send the
   link. The sign-in stays on. The visibility falls back to *private* whenever the codespace restarts.
6. **Idle and restarts.** The codespace stops after 30 minutes idle; reopen it from
   <https://github.com/codespaces> and the farm carries on from where it was (the database lives in
   the codespace). Starting it over `gh codespace ssh` alone does not re-attach the public port: open
   it once in the browser or VS Code first.
7. **Updating a copy** you made earlier: in its terminal, `git pull && docker compose up -d --build`.
   If the API cannot reach PostgreSQL right after a rebuild (a one-off *ConnectionTimeout* in
   `docker compose logs api`), run `docker compose up -d` once more.

## 2. Local setup

### Requirements

| Part | Needs |
|---|---|
| Web stack (dashboard, API, Celery, TimescaleDB, Redis, Caddy) | Docker Engine with Compose v2, ~2 GB RAM, any OS/architecture (`setup.sh` installs Docker on Linux if it is missing). On Windows, run everything inside WSL 2. `--demo` also needs Python 3 |
| Simulation (Webots R2025a + ROS 2 Lyrical), optional | Ubuntu 26.04 x86-64 desktop with a display (ROS 2 Lyrical has no packages for other releases), ~4 GB RAM; installed natively, never in Docker |

Without the simulation, the backend's **headless digital twin** runs the farm, the robots and the world
model on its own (same wire protocol), so the whole dashboard, the 3D farm included, works with Docker
alone. The simulation adds real physics and Webots' own camera.

### Install

**One line** (clones the repository, writes `.env` with a random database password, picks free ports,
builds and starts the web stack):

```bash
git clone https://github.com/SHINO-01/ARCADIA.git && ARCADIA/setup.sh
```

It ends by printing the dashboard's address: port 8080, or the next free one. Run every other command
in this guide inside the `ARCADIA` folder.

| Option | Effect |
|---|---|
| `--full` | also install ROS 2 Lyrical (apt, asks for sudo) and Webots R2025a (`~/opt/webots`) and build the ROS 2 workspace; start the simulation with `make sim` |
| `--sim-agent` | with `--full`: also install the sim agent, so `docker compose up -d` / `down` start and stop the simulation too (off by default) |
| `--demo` | create, analyse, lay out, plant and activate a demo farm |
| `--tunnel` | public https URL through a free Cloudflare quick tunnel (`--tunnel-token TOKEN` for your own domain; its service address in Cloudflare is `http://caddy:8088`) |
| `--cloud` | server mode: headless digital twin only, databases on localhost only |
| `--port N` | dashboard port (default 8080, or the next free one) |
| `--project NAME` | Docker Compose project name, for a second install on the same machine; kept in that folder's `.env` |
| `-y` | do not ask before installing Docker |

Once the repository is public: `curl -fsSL https://raw.githubusercontent.com/SHINO-01/ARCADIA/main/setup.sh | bash -s -- --full`.
Free hosting options are compared in [docs/HOSTING.md](docs/HOSTING.md).

**Step by step**, if you prefer:

```bash
cp .env.example .env                                  # settings (ports, passwords, sim options)
make up                                               # build + start the web stack
sudo bash robotics/scripts/install_ros2_apt.sh        # ROS 2 Lyrical (once)
bash robotics/scripts/install_webots_tarball.sh       # Webots R2025a -> ~/opt/webots (once)
make robotics-build                                   # build the ROS 2 workspace (again after robotics changes)
```

After pulling new code, run `make up` (rebuilds the images; database migrations run on start) and,
if anything under `robotics/` changed, `make robotics-build`.

### Run

```bash
docker compose up -d        # web stack: dashboard, API, workers, databases, proxy
make sim                    # optional, second terminal: Webots + robot fleet + rosbridge (Ctrl+C stops it)
```

| What | Where |
|---|---|
| Dashboard | http://localhost:8080 (https on :8443 with Caddy's internal certificate) |
| API docs | http://localhost:8080/api/docs |
| Logs | `make logs` (API, workers, proxy), `docker compose ps` for container health |
| Webots stream | :1234 on the host, proxied by Caddy as `/webots-stream` for signed-in users |
| rosbridge | :9090 on the host, used by the backend only. It has no sign-in of its own: keep the port behind a firewall |

The dashboard's status bar shows which simulator is driving the farm: **headless twin** or
**ROS 2 · Webots**. The backend switches to Webots by itself when `make sim` comes up and back to the
headless twin when it stops. `make sim-headless` runs Webots minimised without rendering.

### Webots by hand (without the sim agent)

This is the default: the simulation only runs when you start it. (If you opted into the sim agent with
`make sim-agent-install` or `setup.sh --full --sim-agent`, remove it with `make sim-agent-uninstall` to work this way.)

1. **Install once** (Ubuntu 26.04 x86-64 desktop):

   ```bash
   sudo bash robotics/scripts/install_ros2_apt.sh        # ROS 2 Lyrical from apt
   bash robotics/scripts/install_webots_tarball.sh       # Webots R2025a -> ~/opt/webots
   make robotics-build                                   # colcon build of robotics/ros2_ws
   ```

   Use the tarball, not the Webots snap: on GNOME/Wayland the snap cannot open the display. Webots is
   looked up in `$WEBOTS_HOME`, then `~/opt/webots`; the Makefile sets `WEBOTS_HOME=~/opt/webots`.
   Run `make robotics-build` again after changing anything under `robotics/`.

2. **Start the web stack first**, so the fleet can fetch the farm when it comes up:

   ```bash
   docker compose up -d
   ```

3. **Start the simulation** in a second terminal (keep it open; it shows the fleet's log):

   ```bash
   make sim                  # Webots window + supervisor + robot controllers + rosbridge :9090 + diagnostics
   make sim-headless         # the same with Webots minimised and not rendering (lighter)
   ```

   Webots opens the farm within ~15 s and the dashboard's status bar changes from **headless twin**
   to **ROS 2 · Webots**. `make sim` takes the dashboard's port from `.env`; for a
   dashboard elsewhere, add `API_URL=http://HOST:PORT/api`.
   The launch can also be run directly, with all its options:

   ```bash
   source /opt/ros/lyrical/setup.bash && source robotics/ros2_ws/install/setup.bash
   WEBOTS_HOME=~/opt/webots ros2 launch arcadia_bringup arcadia.launch.py \
     gui:=true mode:=realtime stream_port:=1234 api_url:=http://localhost:8080/api
   ```

4. **Stop it** with `Ctrl+C` in that terminal (Webots, the controllers and rosbridge all exit). The
   dashboard falls back to the headless twin. Stop the web stack afterwards with `docker compose down`;
   stopping the web stack first is fine too, the fleet just waits for it.

If Webots does not appear: check `pgrep -x webots-bin`; on Wayland the launch finds the Xwayland
cookie itself, but from a non-desktop shell (SSH, a service) export `DISPLAY=:0` first. Only one
simulation may run at a time; a second `make sim` (or the sim agent next to a manual one) would start
a second fleet.

### Optional: the sim agent

Opt-in. `make sim-agent-install` (or `setup.sh --full --sim-agent`) installs a systemd user service that starts `make sim`
when `docker compose up -d` brings the stack up and stops it once the stack has been down for 45 s,
so the single Docker command runs the whole project. `ARCADIA_SIM_GUI=false` in `.env` keeps Webots
minimised; `make sim-agent-logs` follows it.

### Native backend for development

Instead of the API/worker containers (do not run both). The script takes the database password and the
ports from `.env`:

```bash
python3 -m venv backend/.venv && backend/.venv/bin/pip install -r backend/requirements.txt   # once
(cd frontend && npm ci)                                                                       # once
docker compose stop api worker beat caddy
docker compose up -d postgres redis
scripts/dev_backend.sh start      # API :8000 + Celery worker + beat; logs in .run/
cd frontend && npm run dev        # Vite :5173 proxies /api and /ws to :8000
```

## 3. The demo sign-in

The dashboard and the API ask for a sign-in. The first account is created from
`ARCADIA_ADMIN_USER` / `ARCADIA_ADMIN_PASSWORD` in `.env` when no users exist: **Admin / @dm1n** by
default. It is an *admin*: it can add accounts in **Alerts → Users** with the roles *viewer* (read
only), *operator* (every farm and fleet action) and *admin* (also accounts), change a role or reset a
password. Everyone can change their own password there. A new password, a new role or signing out ends
the sessions it affects at once, and repeated wrong passwords are slowed down. Change the demo
password before showing the farm to anyone you do not trust; `setup.sh --no-auth` (or
`ARCADIA_AUTH_REQUIRED=false` in `.env`) turns the sign-in off for a private machine.

## 4. Using it

1. **Set up a farm.** The first visit opens a welcome dialog: search for the place (the search is only in this
   dialog), then draw the field boundary on the satellite map, 0.2 to 200 hectares. The **Farm** view walks through site analysis (roads and obstacles from
   imagery, 10 years of ERA5 climate, SoilGrids soil), the adaptive bed layout, the crop choice (a
   Monte Carlo season for each crop) and activation. `make seed-demo` does all of this for a demo farm
   (North Field, an irrigated field west of Madera, California). The site analysis reports whether the
   boundary is flat farmland (buildings and roads inside it, real slope and relief); the map is used
   only for this first step, and once a layout exists the Farm view shows the planned farm in 3D.
2. **Watch the farm.** The **World** view shows weather, soil water, crop stages, the yield forecast,
   field-operation campaigns and statistical anomalies. **Operations** is the live 3D farm with the fleet
   and the RTS controls; **3D Twin** is the same farm with the camera controls and LiDAR (and Webots' own
   camera when it is running); **Alerts** and **Analytics** hold the history and the audit log.
3. **Real-time or simulation.** The switch in the status bar picks the timeline:
   * **Real-time** (default, always on start-up): farm time runs 1:1 with the wall clock, in the farm's
     local solar time. Daily records arrive once a day; after downtime the twin catches up.
   * **Simulation**: a sandbox copied from the live farm, with its own history. The amber bar under the
     status bar has pause, speed (1 day per 2 min to 1 day per 4 s), **Restart from live** and
     **Back to real-time**. What-if scenarios (drought, heatwave, frost, storm, pests, irrigation failure)
     run only here. Nothing done in the sandbox changes the real-time farm.
4. **Command robots.** Robots work the campaign queues on their own. To take over, select a unit on the
   3D Operations view and use the command bar (keys and rules under *RTS unit control* below). Faults raise an
   incident; a tow is dispatched only after you confirm it in the maintenance dialog.
5. **Safety.** **E-STOP** in the status bar halts every robot and blocks dispatch until released. In
   Operations, the **Zones** panel draws keep-out and slow zones on the ground of the 3D farm (click the
   corners, Enter or double-click to close, Esc to cancel); routes go round keep-outs, a ground robot whose way runs through a new one is stopped, beds inside one
   wait until it is lifted, and a ground robot stops if it finds itself in one. The drone may cross one in
   the air but is never sent into it.
6. **Sign-in and roles.** The dashboard and API require a sign-in (`ARCADIA_AUTH_REQUIRED=true`, what
   `setup.sh` writes; `setup.sh --no-auth` or `false` in `.env` opens it). The demo account is
   **Admin / @dm1n** (`ARCADIA_ADMIN_USER` / `ARCADIA_ADMIN_PASSWORD`, created once when no users exist).
   Admins add accounts in **Alerts → Users**:
   *viewer* (read only), *operator* (every farm and fleet action), *admin* (also accounts). The audit
   log names the signed-in user. Scripts sign in with `ARCADIA_USER` / `ARCADIA_PASSWORD`
   (`scripts/seed_demo.py` does).
7. **Field data in and out.** Step 1 of the wizard also takes a boundary file: GeoJSON, KML / KMZ or a
   zipped Shapefile in WGS84 (`POST /api/farms/import`). Every farm exports as GeoJSON (boundary, bed
   sections with their live state, tracks, yard, zones: `GET /api/farms/{id}/export.geojson`) and as an
   as-applied CSV (every work pass and harvest: `GET /api/farms/{id}/records.csv`), from the buttons next
   to the farm's name. ISOXML / ADAPT are not generated: the GeoJSON carries the geometry and section ids
   a converter needs.
8. **3D graphics.** Everything in the 3D farm is generated in the browser; there is nothing to download.
   The picture adapts to the graphics chip: the corner of the view shows the frame rate and the detail
   level (*low* to *ultra*) it settled on. To look at a single model, run `npx vite` in `frontend/` and
   open `http://localhost:5173/lab.html`.

### The views, one by one

| Key | View | What you do there |
|---|---|---|
| **1** | **Farm** | The setup wizard: draw or import the field boundary (satellite map), read the site analysis (roads, buildings, flat farmland or not, climate, soil), optimise the bed layout, choose the crop from the Monte Carlo season results, go live. Once a layout exists the field is shown in 3D here. Export buttons (GeoJSON, as-applied CSV) sit next to the farm's name. |
| **2** | **World** | The agronomic twin: weather now and the 7-day outlook, soil water, crop stages, yield forecast (P10/P50/P90), field-operation campaigns, anomaly alerts, irrigation settings. The **Simulation** switch in the status bar opens the sandbox with speed controls and what-if scenarios. |
| **3** | **Operations** | The farm as an RTS map. Drag, arrow keys or push the mouse to the edge to pan; wheel to zoom. Click a unit (or its card) to select it, right-click the ground to send it there, shift+right-click to lay waypoints then press the button beside the loop switch: **Patrol** while the switch is on (as it is at first), **Go** when it is off. The command bar also arms a task (Sow, Fertilise, Weed, Spray, Harvest, Survey) that you drop on a bed section. **Zones** draws keep-out and slow zones on the ground; **E-STOP** halts the fleet. |
| **4** | **3D twin** | The same farm with the camera controls: **Map**, **Top**, **Follow** and **POV** (keys O, T, F, P), the simulated LiDAR with its bird's-eye panel and per-object detections, the **Sensors** style (key V, also in Operations), and Webots' own camera when the physics simulator runs. |
| **5** | **Alerts** | Anomalies, robot incidents (acknowledge, confirm a tow), the chaos engine, the live event feed, the audit log of every action, and (admins) user accounts. |
| **6** | **Analytics** | Harvest totals, water balance, energy, fleet statistics, the season's daily records. |

### Sensor view

Press **V** (or pick **Sensors** beside *Farm* and *Satellite*) on a live farm. The world disappears and
only readings are drawn, for the robots that are switched on; press **V** again to return. All four
cameras work, and units are selected and moved as usual; picking a bed for a task switches back to the farm
picture, and zones are drawn there. A robot is its outline. The map stays with the tracked robot until you pan away.

| Sensor | What you see | Where it comes from |
|---|---|---|
| **LiDAR** | Points coloured by height above the ground, up to 10 m. Older points fade and go after 90 s | The robot's own scans when it sends them, otherwise simulated |
| **Radar** | Diamonds up to 60 m ahead: red closing, blue moving away, grey still, larger when the echo is strong or moves by itself | Simulated |
| **Proximity** | Arcs round the body, up to 5 m (drone 10 m), green to red as things get close | Simulated |
| **Motion** | Heading, the track driven, rings at 10, 20 and 40 m | Telemetry; roll and pitch simulated |
| **Crop** | NDVI patches on the beds the drone has read, and the drone's reading circle | Telemetry |

The panel on the right switches each one on and off, shows a top-down scope with the robot's nose up, and
lists the numbers with their source.

### RTS unit control

| Action | How |
|---|---|
| Select / add to selection | click a unit; ctrl- or shift-click adds |
| Move | right-click the ground |
| Waypoints then Go / Patrol | shift+right-click each point; with the loop switch on (as it is at first) the button reads **Patrol** and repeats the lap, with it off **Go** and drives once; Backspace removes the last point |
| Task on a bed | press the task button, click a bed section |
| Stop / dock / hand back to automation | **S** / **H** / **Auto** |
| Keep-out or slow zone | **Zones → Draw**, click the corners, Enter or double-click to close, Esc cancels |
| Fleet emergency stop | **E-STOP** in the status bar; the same button releases it |

## 5. Operating it

* **Health and readiness.** `GET /api/health` (liveness: the process answers) and `GET /api/ready`
  (readiness: PostgreSQL and Redis answer; 503 otherwise). Both are open, no sign-in.
* **Metrics.** `GET /api/metrics` in Prometheus format: bridge link and mode, telemetry / event /
  command counters, telemetry age, robots by status, e-stop, missions by status, open incidents.
* **Logs.** `docker compose logs -f api worker`; set `ARCADIA_LOG_JSON=true` for one JSON object per
  line. Every operator action is also in the audit log (`GET /api/audit`, Alerts view).
* **Backup and restore.** `scripts/backup.sh` writes `backups/arcadia-<stamp>.tar.gz` (pg_dump of
  TimescaleDB + the Redis snapshot); `scripts/backup.sh restore <archive>` loads the archive
  next to the live database (which needs disk space for a second copy), stops the app, swaps the two in
  one step, restores Redis and starts the app again. A damaged archive or an interruption before the swap changes
  nothing and leaves no copy behind. Both commands refuse when the running stack belongs to another folder. Archives hold password hashes and the audit log: keep them private. The satellite tile cache is not backed up (it is re-fetched).
* **Kubernetes.** `deploy/helm/arcadia` is a Helm chart: api / worker / beat / web Deployments,
  TimescaleDB and Redis StatefulSets, an Ingress routing `/api` and `/ws` to the API and `/` to the
  dashboard, readiness and liveness probes on the endpoints above. Build and push the two images
  (`docker compose build`, then tag `arcadia-backend` and `arcadia-web`), set `image.*`,
  `ingress.host` and the secrets in `values.yaml`, `helm install arcadia deploy/helm/arcadia`. With GitOps or
  `helm template`, set `secrets.ARCADIA_SECRET_KEY` yourself: only `helm install` / `upgrade` can keep a generated one.

## 6. Stopping and clean-up

| To | Run |
|---|---|
| Stop the simulation | `Ctrl+C` in the `make sim` terminal |
| Stop the web stack (data kept) | `docker compose down` (or `make down`) |
| ... also a tunnel started with `--tunnel` | `docker compose --profile tunnel --profile tunnel-named down` |
| Stop the native dev backend | `scripts/dev_backend.sh stop` (and `Ctrl+C` the Vite dev server) |
| Pause the sim agent until next login / turn it off / remove it | `systemctl --user stop arcadia-sim` / `systemctl --user disable --now arcadia-sim` / `make sim-agent-uninstall` |
| Check nothing is left running | `docker compose ps` (empty) and `pgrep -x webots-bin` (no output) |

`docker compose down` keeps the database, Redis, map-tile cache and certificates in Docker volumes, so
the farm, its history and the simulation sandbox are there on the next `docker compose up -d`.

**Removing everything** (this deletes all farms and history and cannot be undone):

```bash
make sim-agent-uninstall                            # if it was installed
docker compose down -v --rmi local                  # containers, volumes (all data), built images
docker rmi arcadia-backend:latest arcadia-web:latest 2>/dev/null
make clean                                          # ROS 2 build output and the frontend build
rm -rf ~/opt/webots                                 # Webots, if installed by the script
rm -f .env                                          # local settings and the database password
```

ROS 2 was installed with apt (`ros-lyrical-*` packages) and is removed the same way if no other project uses it.
