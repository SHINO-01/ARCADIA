/** The 3D twin: the live farm rendered in the browser from the world config, the world model's
 * field state and the robots' telemetry (no video stream). Everything in it is generated in code (gen/). Cameras: overview, top, follow, robot POV.
 * One WebGL context, created on mount and disposed on unmount; the loop pauses while hidden. */
import { useCallback, useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { clsx } from 'clsx'
import { Box, Camera, Crosshair, Eye, Palette, Radar, Video } from 'lucide-react'
import { api } from '../lib/api'
import { ROBOT_COLOR } from '../lib/types'
import { worldApi, type WorldConfig } from '../lib/world'
import { fieldDirty, fieldVisuals, liveRegistry, liveScans, sectionOverrides, useLive } from '../store/live'
import { sectionColor } from '../lib/sectionColor'
import { useUI, type DrawPurpose } from '../store/ui'
import { CommandBar } from '../components/CommandBar'
import { Legend } from '../components/Legend'
import { ZonesPanel } from '../components/ZonesPanel'
import { useWorld } from '../store/world'
import { Segmented } from '../components/ui'
import { WebotsView } from '../components/WebotsView'
import { CAM_MODES, CameraRig, type CamMode } from './cameras'
import { buildFarm, disposeObject, type FarmScene } from './farm'
import { cropSpec } from './gen/crops'
import { Origin, fieldRing, groundHit, lerpAngle } from './geo'
import { buildNeighbours, buildYard } from './gen/buildings'
import { buildGround, type Ground } from './gen/ground'
import { WIND } from './gen/materials'
import { GrassField, hedgeSpots, plantTrees, standSpots } from './gen/vegetation'
import { LIDAR_UAV, LIDAR_UGV, Lidar, type Detection } from './lidar'
import { animateRobot, createRobot, setRobotName, spreadTags, type RobotBody } from './robots'
import { QualityGovernor } from './quality'
import { SensorPanel } from './SensorPanel'
import { SENSOR_LAYER } from './sensors/points'
import { SensorSuite, type SensorId } from './sensors/suite'
import { applySun, disposeSky, fitShadow, makeSky, setupRenderer, sunPosition } from './sun'
import { heightSampler, satelliteTexture } from './terrain'

THREE.Object3D.DEFAULT_UP.set(0, 0, 1)

/** 'sensors': nothing of the world, only what the robots' sensors measure. */
type Style = 'model' | 'satellite' | 'sensors'
interface Engine { world: WorldConfig; rig: CameraRig; bodies: Map<string, RobotBody>; farm: FarmScene; ground: Ground; neighbours: THREE.Object3D[]; solids: THREE.Object3D[]; scene: THREE.Scene; origin: Origin; groundAt: (x: number, y: number) => number; restyle: (s: Style) => Promise<void>; lidar: Lidar | null; lidarFor: string | null; makeLidar: (robotId: string) => void; dropLidar: () => void; sensors: SensorSuite; hour: number | null /* a fixed time of day, for scripted pictures */ }

/** Distance from a point to the segment a-b. */
function nearSegment(x: number, y: number, a: number[], b: number[]) {
  const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy)
}

type ZoneKind = Exclude<DrawPurpose, 'boundary'>
interface DrawApi { start(kind: ZoneKind): void; finish(): void; cancel(): void }

/** `rts`: the Operations view. Left click selects a robot (ctrl/shift adds), right click sends the
 * selection there, shift+right click adds a route waypoint (then Go / Patrol in the command bar),
 * an armed task is dropped onto a bed section, hovering a section shows what is growing there.
 * Zones are drawn here too: corners clicked on the ground, Enter or a double click to close.
 * A planned (not yet live) farm is shown as a preview of its layout with the crop at mid-season. */
export function Twin3D({ rts = false }: { rts?: boolean }) {
  const farm = useUI((s) => s.farm)
  const selectedRobot = useUI((s) => s.selectedRobot)
  const select = useUI((s) => s.select)
  const layer = useUI((s) => s.layer)
  const route = useUI((s) => s.route)
  const routeLoop = useUI((s) => s.routeLoop)
  const dispatchArm = useUI((s) => s.dispatchArm)
  const hoverInfo = useUI((s) => s.hoverInfo)
  const selectedCount = useUI((s) => s.selected.length)
  const cellVersion = useLive((s) => s.cellVersion)
  const rtsRef = useRef(rts)
  const notify = useUI((s) => s.notify)
  const fleet = useLive((s) => s.fleet)
  const bridge = useLive((s) => s.bridge)
  const zones = useLive((s) => s.zones)
  const [mode, setMode] = useState<CamMode>('overview')
  useEffect(() => { useUI.getState().setHoverInfo(null) }, [mode])   // what was under the pointer is not there any more
  const [picked, setStyle] = useState<Style>('model')
  const style: Style = picked === 'sensors' && farm?.status !== 'active' ? 'model' : picked      // a planned farm has no robots at work
  const sensing = style === 'sensors'
  const [shown, setShown] = useState<Record<SensorId, boolean>>({ lidar: true, radar: true, proximity: true, nav: true, crop: true })
  const [lidarOn, setLidarOn] = useState(true)
  const [scan, setScan] = useState<{ pts: number; objs: Detection[]; real: boolean }>({ pts: 0, objs: [], real: false })
  const bevRef = useRef<HTMLCanvasElement>(null)
  const lidarRef = useRef(true)
  const [physics, setPhysics] = useState(false)
  const [loaded, setLoaded] = useState<string | null>(null)   // farm id whose scene is built
  const [drawing, setDrawing] = useState<{ kind: ZoneKind; n: number } | null>(null)
  const drawApi = useRef<DrawApi | null>(null)
  const [error, setError] = useState('')
  const [stats, setStats] = useState({ fps: 0, tris: 0, quality: '' })
  const mount = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const modeRef = useRef<CamMode>('overview')
  const styleRef = useRef<Style>('model')
  const trackedRef = useRef<string | null>(null)
  const beaconRef = useRef<THREE.Mesh | null>(null)

  const active = Object.values(fleet).filter((r) => r.active).sort((a, b) => a.id.localeCompare(b.id))
  const tracked = selectedRobot && fleet[selectedRobot]?.active ? selectedRobot : (active[0]?.id ?? null)
  const live = !!farm && farm.status === 'active'
  const planKey = farm?.plan?.layout ? `${farm.plan.layout.sections}:${farm.plan.layout.cropped_pct}:${farm.crop_plan?.crop ?? ''}` : ''
  const status = !farm?.plan ? 'idle' : error ? 'error' : loaded === farm.id ? 'ready' : 'loading'
  useEffect(() => { trackedRef.current = tracked; modeRef.current = mode; styleRef.current = style; lidarRef.current = lidarOn; rtsRef.current = rts; if (engine.current) Object.assign(engine.current.sensors.show, shown) })
  const dress = (next: Style) => {
    setStyle(next); styleRef.current = next
    const e = engine.current, ui = useUI.getState()
    if (next !== 'sensors') { worldStyle.current = next; void e?.restyle(next); return }
    drawApi.current?.cancel(); ui.setHoverInfo(null)                             // zones and beds are not sensor data: they cannot be seen or drawn here
    if (ui.dispatchArm && ui.dispatchArm.kind !== 'goto') ui.armDispatch(null)   // nor can one be picked for a task
  }
  const worldStyle = useRef<Style>('model')                   // the style to go back to
  const dressRef = useRef(dress)
  useEffect(() => { dressRef.current = dress })

  useEffect(() => {
    if (!sensing || !dispatchArm || dispatchArm.kind === 'goto') return
    dressRef.current(worldStyle.current)
    useUI.getState().notify('Back to the farm picture: a bed can only be picked there', 'ok')
  }, [sensing, dispatchArm])
  // the map is dark where nothing is measured, so in the sensor view it stays with the tracked robot until the user pans away
  const attend = useCallback((id: string | null) => {
    const e = engine.current, b = id ? e?.bodies.get(id) : null
    if (e && b) { e.rig.focusOn(b.group.position.x, b.group.position.y); e.rig.carry(true) }
  }, [])
  const look = useCallback((m: CamMode) => {
    setMode(m); engine.current?.rig.setMode(m)
    if (styleRef.current === 'sensors') attend(trackedRef.current)
  }, [attend])
  const attended = useRef<string | null>(null)
  useEffect(() => {
    const was = attended.current, rig = engine.current?.rig
    attended.current = sensing && status === 'ready' ? tracked : null
    if (!attended.current) { rig?.carry(false); return }
    if (!was || tracked === selectedRobot) attend(tracked)       // on entering, or when the user picks a unit
    else if (was !== tracked) rig?.carry(false)                 // it only fell back to another robot: the map stays where it is
  }, [sensing, tracked, selectedRobot, status, attend])

  // keyboard: camera modes (ignored while typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement | null
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(at?.tagName ?? '') || at?.isContentEditable || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Enter') { drawApi.current?.finish(); return }
      if (e.key === 'Escape') { drawApi.current?.cancel(); return }
      const panKey: Record<string, [number, number]> = { ArrowLeft: [-0.08, 0], ArrowRight: [0.08, 0], ArrowUp: [0, 0.08], ArrowDown: [0, -0.08] }   // not WASD: S orders the selected units to stop
      if (panKey[e.key] && !e.shiftKey && (engine.current?.rig.mode === 'overview' || engine.current?.rig.mode === 'top')) { e.preventDefault(); engine.current!.rig.pan(...panKey[e.key]); return }
      const m = CAM_MODES.find((c) => c.key.toLowerCase() === e.key.toLowerCase())
      if (m) look(m.value)
      if (e.key.toLowerCase() === 'v' && !e.repeat && useUI.getState().farm?.status === 'active') dressRef.current(styleRef.current === 'sensors' ? worldStyle.current : 'sensors')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [look])

  useEffect(() => {
    const el = mount.current
    if (!el || physics || !farm?.plan) return
    const isLive = farm.status === 'active'
    setLoaded(null)
    let cancelled = false
    let raf = 0
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    const governor = new QualityGovernor()
    const applyQuality = () => renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, governor.current.pixelRatio))
    applyQuality()
    renderer.setSize(el.clientWidth, el.clientHeight)
    setupRenderer(renderer)
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const sky = makeSky(scene, renderer, governor.current.shadow)
    const rig = new CameraRig(renderer.domElement, el.clientWidth / Math.max(1, el.clientHeight))
    const bodies = new Map<string, RobotBody>()
    const updates: ((eye: THREE.Vector3, focus: THREE.Vector3) => void)[] = []      // scenery that follows the camera: tree detail, grass
    const moving: THREE.Object3D[] = []                                              // parts with a tick: turbine blades
    const raycaster = new THREE.Raycaster()
    const pointer = new THREE.Vector2()
    let down: { x: number; y: number } | null = null
    let photo: ReturnType<typeof satelliteTexture> | null = null

    const init = async () => {
      if (isLive) fieldDirty.clear()                             // from here on it holds what arrives while the state is fetched
      const [world, grid, visuals, analysis] = await Promise.all([
        isLive ? worldApi.active() : (api.world(farm.id) as Promise<WorldConfig>),
        isLive ? worldApi.terrain().catch(() => null) : Promise.resolve(null),
        isLive ? worldApi.fieldState().catch(() => ({}) as Record<string, number[]>) : Promise.resolve({} as Record<string, number[]>),
        worldApi.analysis(farm.id).catch(() => null),
      ])
      if (cancelled) return
      const origin = new Origin(farm.centroid_lat, farm.centroid_lng)
      const groundAt = heightSampler(grid)
      const ring = fieldRing(farm.boundary, origin)
      const ground = buildGround({ world, grid, ring, groundAt })
      scene.add(ground.group)
      const yard = world.infrastructure ?? []
      // the robots come from the access point on the track: the open side of each yard building faces it
      const buildings = buildYard(yard, groundAt, (site) => { const a = (site as (typeof yard)[number] & { access?: number[] }).access; return a ? Math.atan2(a[1] - site.y, a[0] - site.x) : 0 })
      scene.add(buildings)
      buildings.traverse((o) => { if (o.userData.tick) moving.push(o) })
      const obstacles = analysis?.imagery?.obstacles ?? []
      const houses = buildNeighbours(obstacles, (lat, lng) => origin.toXY(lat, lng), groundAt, yard)
      const clear = (x: number, y: number) => world.tracks.some((t) => t.coords.some(([tx, ty], k) => k > 0 && nearSegment(x, y, t.coords[k - 1], [tx, ty]) < t.width / 2 + 2.5)) || yard.some((s) => Math.hypot(s.x - x, s.y - y) < 11)
      const stands = obstacles.filter((o) => o.kind !== 'building' && o.kind !== 'water').map((o) => o.lnglat.map(([lng, lat]) => origin.toXY(lat, lng))).filter((r) => r.length > 2)
      const trees = plantTrees([...ground.trees, ...(ring ? hedgeSpots(ring, groundAt, clear) : []), ...stands.flatMap((r) => standSpots(r, groundAt))])
      const grass = new GrassField(groundAt, ground.isGrass)
      scene.add(houses, trees.group, grass.group)
      updates.push((eye) => trees.update(eye), (eye, focus) => grass.update(eye, focus))
      const neighbours = [houses, trees.group, grass.group]      // the satellite photo shows these itself
      const restyle = async (style: Style) => {
        const tex = style === 'satellite' ? await (photo ??= satelliteTexture(world.terrain, origin)) : null
        if (cancelled || styleRef.current !== style) return
        ground.setSatellite(tex)
        for (const o of neighbours) o.visible = style !== 'satellite'
      }
      const fs = buildFarm(world, groundAt, ground)
      scene.add(fs.group)
      if (isLive) {                                              // the fetched state is the truth, except where a newer update came in meanwhile
        for (const [id, v] of Object.entries(visuals)) if (!fieldDirty.has(id)) fieldVisuals.set(id, v)
        for (const sec of world.sections) { const v = fieldVisuals.get(sec.id); if (v) fs.setSection(sec.id, v) }
        fieldDirty.clear()
      }
      else for (const sec of world.sections) fs.setSection(sec.id, [cropSpec(sec.crop).hMature * 0.85, 0.2, 0.55, 0.17, 0])   // preview: a healthy crop at mid-season
      for (const r of world.robots) {
        const body = createRobot(r.type)
        body.group.position.set(r.x, r.y, groundAt(r.x, r.y) + (r.type === 'scout_uav' ? r.z : 0))
        body.group.userData.robotId = r.id
        bodies.set(r.id, body)
        scene.add(body.group)
      }
      const centre = new THREE.Vector3((world.terrain.min_x + world.terrain.max_x) / 2, (world.terrain.min_y + world.terrain.max_y) / 2, 0)
      // the map opens on the dock where the first robot stands, with the crop beside it in view
      const first = world.robots.find((r) => r.active && r.type !== 'scout_uav') ?? world.robots[0]
      const start = first ? new THREE.Vector3(first.x, first.y, 0).lerp(centre, 0.1) : centre.clone()
      const span = Math.max(world.terrain.max_x - world.terrain.min_x, world.terrain.max_y - world.terrain.min_y)
      rig.setFarm(centre, span, { minX: world.terrain.min_x, maxX: world.terrain.max_x, minY: world.terrain.min_y, maxY: world.terrain.max_y }, start, -(grid?.z ?? []).reduce((a, z) => Math.min(a, z), 0))
      rig.setMode(modeRef.current)
      const sectionInfo = (i: number) => {
        const sec = world.sections[i]
        if (!sec) return null
        const h = Math.max(0.3, fieldVisuals.get(sec.id)?.[0] ?? 0.3)
        let state = String(sectionOverrides.get(sec.id)?.state ?? 'fallow')
        if (state === 'fallow' && (fieldVisuals.get(sec.id)?.[0] ?? 0) >= 0.06) state = 'growing'
        const c = Math.abs(Math.cos(sec.angle)), s = Math.abs(Math.sin(sec.angle))
        const hx = (sec.length * c + sec.width * s) / 2, hy = (sec.length * s + sec.width * c) / 2
        const z = fs.ground[i]
        return { id: sec.id, label: `${sec.id} ${sec.crop} · ${state}`, box: new THREE.Box3(new THREE.Vector3(sec.x - hx, sec.y - hy, z), new THREE.Vector3(sec.x + hx, sec.y + hy, z + h)) }
      }
      const dropLidar = () => { const e = engine.current; if (!e?.lidar) return; e.scene.remove(e.lidar.points, e.lidar.boxes, e.lidar.labels); e.lidar.dispose(); e.lidar = null; e.lidarFor = null }
      const makeLidar = (robotId: string) => {
        const e = engine.current
        if (!e) return
        dropLidar()
        const type = liveRegistry.get(robotId)?.type ?? e.bodies.get(robotId)?.group.userData.type ?? 'seeder_ugv'
        // the beam hits invisible stand-ins (one box per bed section, tree, building and robot): the drawn models are far too fine to raycast
        const targets = () => [fs.beds, ...e.solids, ...[...e.bodies.entries()].filter(([id]) => id !== robotId).map(([, b]) => b.group)]
        const lidar = new Lidar(type === 'scout_uav' ? LIDAR_UAV : LIDAR_UGV, targets, groundAt, sectionInfo)
        e.scene.add(lidar.points, lidar.boxes, lidar.labels)
        e.lidar = lidar; e.lidarFor = robotId
      }
      const solids = [buildings, houses, trees.group]
      const sensors = new SensorSuite(world, fs.ground, groundAt, () => [fs.beds, ...solids], bodies)
      scene.add(sensors.group)
      engine.current = { world, rig, bodies, farm: fs, ground, neighbours, solids, scene, origin, groundAt, restyle, lidar: null, lidarFor: null, makeLidar, dropLidar, sensors, hour: null }
      ;(window as unknown as { __twin?: Engine }).__twin = engine.current   // for scripted inspection (audit tooling)
      if (styleRef.current === 'satellite') void restyle('satellite')
      setError('')
      setLoaded(farm.id)
      loop(performance.now())
    }

    let last = performance.now(), frames = 0, lastFps = last, lastSun = -1e9, lastScenery = 0, frame = 0
    const eye = new THREE.Vector3(), focusAt = new THREE.Vector3()
    let lastReal: { t: number } | null = null
    let sensed = false                                          // the last frame was the sensor view
    const realT = (r: { t: number }) => performance.now() - (Date.now() - r.t)   // scan wall time on the frame clock
    const loop = (now: number) => {
      if (cancelled) return
      raf = requestAnimationFrame(loop)
      if (document.hidden) { governor.pause(2); return }
      const dt = Math.min(0.1, (now - last) / 1000); last = now
      const e = engine.current!
      // robots: interpolate between the last two telemetry samples (a planned farm shows them parked at the yard)
      for (const r of isLive ? liveRegistry.values() : []) {
        let body = e.bodies.get(r.id)
        if (!body) { body = createRobot(r.type); body.group.userData.robotId = r.id; e.bodies.set(r.id, body); e.scene.add(body.group) }
        const k = Math.min(1, Math.max(0, (now - r.tPrev) / Math.max(1, r.tNext - r.tPrev)))
        const x = r.prevX + (r.x - r.prevX) * k, y = r.prevY + (r.y - r.prevY) * k
        const heading = lerpAngle(r.prevHeading, r.heading, k)
        const airborne = r.type === 'scout_uav'
        const onPad = (e.world.infrastructure ?? []).some((s) => Math.abs(s.x - x) < 3.5 && Math.abs(s.y - y) < 3.5)
        body.group.position.set(x, y, e.groundAt(x, y) + (onPad ? 0.045 : 0) + (airborne ? r.z : 0))
        body.group.rotation.z = heading
        const fleetRow = useLive.getState().fleet[r.id]
        if (fleetRow?.name) setRobotName(body, fleetRow.name)
        animateRobot(body, dt, r.speed, airborne && r.z > 0.5, r.status, now, r.id === trackedRef.current, e.rig.camera.position.distanceTo(body.group.position))
      }
      if (!isLive) for (const b of e.bodies.values()) animateRobot(b, dt, 0, false, 'idle', now, false, e.rig.camera.position.distanceTo(b.group.position))
      if (isLive && fieldDirty.size) { for (const id of fieldDirty) { const v = fieldVisuals.get(id); if (v) e.farm.setSection(id, v) } fieldDirty.clear() }
      if (beaconRef.current) { const b = beaconRef.current; const age = (now - b.userData.t0) / 1000; b.position.z = b.userData.z + 1.2 + 0.3 * Math.sin(now / 150); if (age > 4) { e.scene.remove(b); disposeObject(b); beaconRef.current = null } }
      if (now - lastSun > 5000) {
        lastSun = now
        const clock = useWorld.getState().clock, wx = useWorld.getState().weather
        const { el: sunEl, az } = clock ? sunPosition(farm.centroid_lat, clock.doy, e.hour ?? clock.hour) : { el: 0.9, az: 3.6 }
        renderer.toneMappingExposure = applySun(sky, e.scene, sunEl, az, wx?.cloud ?? 0.2)
        WIND.strength.value = THREE.MathUtils.clamp((wx?.wind ?? 2.5) / 8, 0.12, 1)
      }
      const tid = isLive ? trackedRef.current : e.world.robots.find((r) => r.type !== 'scout_uav')?.id ?? null      // a preview has no fleet: look from a parked robot
      const tb = tid && (!isLive || liveRegistry.has(tid)) ? e.bodies.get(tid) : null
      const at = tb?.group.position
      const pose = tb && at ? { x: at.x, y: at.y, z: at.z, heading: tb.group.rotation.z, airborne: at.z - e.groundAt(at.x, at.y) > 1.5 } : null
      e.rig.update(dt, pose, tb?.camera ?? null)
      e.rig.camera.updateMatrixWorld()
      const sensing = isLive && styleRef.current === 'sensors'
      spreadTags(sensing ? [...e.bodies].filter(([id]) => useLive.getState().fleet[id]?.active).map(([, b]) => b) : e.bodies.values(), e.rig.camera)   // tags that are not drawn take no room
      if (sensing !== sensed) {                                  // on its own layer the camera sees no world, no light and no sky
        sensed = sensing
        e.rig.camera.layers.set(sensing ? SENSOR_LAYER : 0); e.rig.loose = sensing
        renderer.setClearColor(sensing ? 0x060b0a : 0x000000)
        if (sensing) { if (e.lidar) e.dropLidar() } else { e.sensors.stop(); lastScenery = 0 }
      }
      if (sensing) {
        const fleet = useLive.getState().fleet
        e.sensors.update(now, dt, new Set(Object.values(fleet).filter((r) => r.active).map((r) => r.id)), trackedRef.current, renderer.getPixelRatio(), useLive.getState().cellVersion)
        governor.pause(2)                                        // so light a picture says nothing about what the farm costs
        draw(e, now)
        return
      }
      // the world moves: wind, turbine blades, and detail that follows the camera
      WIND.time.value = now / 1000; sky.uniforms.uTime.value = now / 1000
      for (const o of moving) o.userData.tick(dt, now / 1000)
      const chasing = (modeRef.current === 'follow' || modeRef.current === 'pov') && !!pose
      eye.copy(e.rig.camera.position)
      focusAt.copy(chasing ? tb!.group.position : e.rig.controls.target)
      e.farm.update(e.rig.camera, governor.current.detail)
      if (now - lastScenery > 300) { lastScenery = now; for (const f of updates) f(eye, focusAt) }
      e.ground.update(now / 1000)
      // shadows: round the robot when chasing it, else the ground in view; redrawn every other frame
      const seen = chasing ? null : e.rig.view()
      if (frame++ % 2 === 0) { if (seen) fitShadow(sky, seen.centre, Math.min(130, seen.radius)); else fitShadow(sky, focusAt, 45); renderer.shadowMap.needsUpdate = sky.sun.castShadow }
      // LiDAR: around the tracked robot in follow and POV views
      const wantLidar = isLive && lidarRef.current && (modeRef.current === 'follow' || modeRef.current === 'pov') && !!trackedRef.current && !!pose
      if (wantLidar) {
        if (e.lidarFor !== trackedRef.current) e.makeLidar(trackedRef.current!)
        const real = liveScans.get(trackedRef.current!)
        if (e.lidar && pose && real && now - realT(real) < 3000) {   // a real sensor is reporting: draw its scan, not the simulated one
          if (real !== lastReal) {
            lastReal = real
            e.lidar.showExternal(real.xyz, pose)
            const bev = bevRef.current
            if (bev) e.lidar.drawBev(bev.getContext('2d')!, pose, bev.width)
            setScan({ pts: e.lidar.pointCount, objs: [], real: true })
          }
        } else if (e.lidar && pose && e.lidar.step(pose)) {
          const bev = bevRef.current
          if (bev) e.lidar.drawBev(bev.getContext('2d')!, pose, bev.width)
          setScan({ pts: e.lidar.pointCount, objs: e.lidar.objects.slice(0, 12), real: false })
        }
      } else if (e.lidar) { e.dropLidar(); setScan({ pts: 0, objs: [], real: false }) }
      draw(e, now)
    }
    const draw = (e: Engine, now: number) => {
      // three.js counts frames after the shadow pass, so the frame that follows one starts with the same number and skips
      // its instance uploads: plants vanish and wheels lag for that frame. Counting here gives every frame its own number.
      renderer.info.render.frame++
      renderer.render(e.scene, e.rig.camera)
      frames++
      if (now - lastFps > 1000) { frames = Math.round((frames * 1000) / (now - lastFps)); if (governor.sample(frames)) { applyQuality(); const px = governor.current.shadow; if (sky.sun.shadow.mapSize.x !== px) { sky.sun.shadow.mapSize.set(px, px); sky.sun.shadow.map?.dispose(); sky.sun.shadow.map = null } } setStats({ fps: frames, tris: renderer.info.render.triangles, quality: governor.current.name }); frames = 0; lastFps = now }
    }

    const onResize = () => { const w = el.clientWidth, h = el.clientHeight; renderer.setSize(w, h); rig.camera.aspect = w / Math.max(1, h); rig.camera.updateProjectionMatrix(); rig.fit() }
    const ro = new ResizeObserver(onResize); ro.observe(el)
    const castAt = (ev: { clientX: number; clientY: number }) => {
      const e = engine.current!
      const rect = renderer.domElement.getBoundingClientRect()
      pointer.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1)
      raycaster.setFromCamera(pointer, e.rig.camera)
      let robot: string | null = null
      const hr = raycaster.intersectObjects([...e.bodies].filter(([id]) => styleRef.current !== 'sensors' || useLive.getState().fleet[id]?.active).map(([, b]) => b.group), true)[0]   // one that is off is not in the sensor view: a click passes through it
      if (hr) { let o: THREE.Object3D | null = hr.object; while (o && !o.userData.robotId) o = o.parent; robot = (o?.userData.robotId as string) ?? null }
      const hit = groundHit(raycaster.ray.origin, raycaster.ray.direction, e.groundAt)
      const i = hit ? e.farm.sectionAt(hit.x, hit.y) : -1
      return { robot, point: hit && new THREE.Vector3(hit.x, hit.y, hit.z), section: i >= 0 ? e.world.sections[i] : null }
    }
    const dropBeacon = (p: THREE.Vector3, colour: string) => {
      const e = engine.current!
      const beacon = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.6, 8), new THREE.MeshBasicMaterial({ color: colour }))
      beacon.rotation.x = Math.PI / 2; beacon.position.set(p.x, p.y, p.z + 1.2); beacon.userData = { t0: performance.now(), z: p.z }
      if (beaconRef.current) { e.scene.remove(beaconRef.current); disposeObject(beaconRef.current) }
      beacon.layers.enable(SENSOR_LAYER)                          // the operator's own marks show in every style
      beaconRef.current = beacon; e.scene.add(beacon)
    }
    const sectionText = (sec: WorldConfig['sections'][number]) => {
      const o = sectionOverrides.get(sec.id) ?? {}
      let state = String(o.state ?? 'fallow')
      if (state === 'fallow' && (fieldVisuals.get(sec.id)?.[0] ?? 0) >= 0.06) state = 'growing'
      const bits = [sec.id, sec.crop, state]
      if (o.ndvi != null) bits.push(`NDVI ${Number(o.ndvi).toFixed(2)}`)
      if (o.moisture != null) bits.push(`water ${Math.round(Number(o.moisture) * 100)}%`)
      if (o.weeds) bits.push('weeds')
      return bits.join(' · ')
    }
    // zone drawing: corners on the ground, a line between them, closed with Enter or a double click
    let drawKind: ZoneKind | null = null
    const drawPts: THREE.Vector3[] = []
    const redrawDraw = () => {
      const e = engine.current
      if (!e) return
      const old = e.scene.getObjectByName('draw')
      if (old) { e.scene.remove(old); disposeObject(old) }
      if (!drawKind) return
      const g = new THREE.Group(); g.name = 'draw'
      const colour = drawKind === 'keepout' ? 0xf06464 : 0xe2b44a
      for (const p of drawPts) {
        const m = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, 0.3, 12), new THREE.MeshBasicMaterial({ color: colour }))
        m.rotation.x = Math.PI / 2; m.position.set(p.x, p.y, p.z + 0.3)
        g.add(m)
      }
      if (drawPts.length > 1) {
        const pts = [...drawPts, drawPts[0]].map((p) => new THREE.Vector3(p.x, p.y, p.z + 0.35))
        g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: colour })))
      }
      e.scene.add(g)
    }
    const clearDraw = () => {
      drawKind = null; drawPts.length = 0; redrawDraw()
      setDrawing(null); useUI.getState().setDrawPurpose('boundary'); renderer.domElement.style.cursor = ''
    }
    drawApi.current = {
      start: (kind) => { drawKind = kind; drawPts.length = 0; redrawDraw(); setDrawing({ kind, n: 0 }); useUI.getState().setDrawPurpose(kind); renderer.domElement.style.cursor = 'crosshair' },
      cancel: clearDraw,
      finish: async () => {
        const e = engine.current
        if (!drawKind || !e) return
        const pts = drawPts.slice()
        if (pts.length > 1 && pts[pts.length - 1].distanceTo(pts[pts.length - 2]) < 0.5) pts.pop()   // the double click's second click
        if (pts.length < 3) { notify('A zone needs at least 3 corners', 'err'); return }
        const kind = drawKind
        const ring = pts.map((p) => { const [lat, lng] = e.origin.toLatLng(p.x, p.y); return [lng, lat] })
        ring.push(ring[0])
        clearDraw()
        const n = useLive.getState().zones.filter((z) => z.kind === kind).length + 1
        try {
          await api.createZone({ kind, name: kind === 'keepout' ? `Keep-out ${n}` : `Slow zone ${n}`, polygon: ring, speed_mps: kind === 'slow' ? 0.8 : undefined })
          notify(kind === 'keepout' ? 'Keep-out zone added: routes now go round it' : 'Slow zone added (0.8 m/s)', 'ok')
        } catch (err) { notify((err as Error).message, 'err') }
      },
    }
    const onDouble = () => { if (drawKind) drawApi.current?.finish() }
    let hoverT = 0
    const onMove = (ev: PointerEvent) => {
      { const rect = renderer.domElement.getBoundingClientRect(); engine.current?.rig.setEdge(((ev.clientX - rect.left) / rect.width) * 2 - 1, ((ev.clientY - rect.top) / rect.height) * 2 - 1) }
      if (drawKind) { renderer.domElement.style.cursor = 'crosshair'; return }
      if (!rtsRef.current || !engine.current || performance.now() - hoverT < 120) return
      hoverT = performance.now()
      const { section, robot } = castAt(ev)
      const ui = useUI.getState()
      const dark = styleRef.current === 'sensors'                // what is growing there is not something a sensor in this view says
      const text = robot ? `${robot} · ${fleet[robot]?.name ?? ''}` : section && !dark ? sectionText(section) : null
      if (text !== ui.hoverInfo) ui.setHoverInfo(text)
      renderer.domElement.style.cursor = ui.dispatchArm ? 'crosshair' : robot ? 'pointer' : ''
    }
    const onDown = (ev: PointerEvent) => { down = { x: ev.clientX, y: ev.clientY } }
    const onUp = async (ev: PointerEvent) => {
      const e = engine.current
      if (!down || !e || Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 5 || ev.button !== 0) { down = null; return }
      down = null
      const ui = useUI.getState()
      const { robot, point, section } = castAt(ev)
      if (drawKind) { if (point) { drawPts.push(point.clone()); redrawDraw(); setDrawing({ kind: drawKind, n: drawPts.length }) } return }
      if (!isLive) return   // a planned farm is a preview: nothing to command yet
      const multi = ev.ctrlKey || ev.metaKey || ev.shiftKey
      if (robot && !ui.dispatchArm) {
        if (!rtsRef.current) { select([robot], robot); return }
        if (multi) ui.toggleSelect(robot); else ui.selectRobot(robot === ui.selectedRobot && ui.selected.length === 1 ? null : robot)
        return
      }
      if (!point) return
      const [lat, lng] = e.origin.toLatLng(point.x, point.y)
      if (rtsRef.current) {
        if (ui.dispatchArm) {  // an armed task lands on the bed section (or the ground for goto)
          const { robotId, kind } = ui.dispatchArm
          try {
            const m = await api.dispatch(robotId, section && kind !== 'goto' ? { kind, target_section: section.id } : { kind, lat, lng })
            notify(`${robotId} → ${m.kind}${section ? ` · section ${section.id}` : ''}${m.waypoints ? ` · ${m.waypoints.length} on-track waypoints` : ''}`, 'ok')
            dropBeacon(point, ROBOT_COLOR[fleet[robotId]?.type ?? ''] ?? '#7ce38b')
          } catch (err) { notify((err as Error).message, 'err') }
          ui.armDispatch(null)
        } else if (section && styleRef.current !== 'sensors') ui.setHoverInfo(sectionText(section))
        return
      }
      // plain 3D twin: a click on the ground sends the tracked robot there
      if (!trackedRef.current) return
      const id = trackedRef.current
      if (useLive.getState().fleet[id]?.real && !window.confirm(`${id} is a real robot. Send it to this spot?`)) return
      dropBeacon(point, ROBOT_COLOR[fleet[id]?.type ?? ''] ?? '#7ce38b')
      api.route(id, { waypoints: [{ lat, lng }], loop: false, kind: 'goto', note: '3D twin click' })
        .then((m) => notify(`${id} → ${m.waypoints?.length ?? 1} on-track waypoint${(m.waypoints?.length ?? 1) === 1 ? '' : 's'}`, 'ok'))
        .catch((err) => notify((err as Error).message, 'err'))
    }
    let rightDown: { x: number; y: number } | null = null
    const onRightDown = (ev: PointerEvent) => { if (ev.button === 2) rightDown = { x: ev.clientX, y: ev.clientY } }
    const onContext = async (ev: MouseEvent) => {
      ev.preventDefault()
      if (!rtsRef.current || !engine.current || drawKind || !isLive) return
      if (rightDown && Math.hypot(ev.clientX - rightDown.x, ev.clientY - rightDown.y) > 5) { rightDown = null; return }  // a pan, not an order
      rightDown = null
      const ui = useUI.getState()
      if (!ui.selected.length) return
      const { point } = castAt(ev)
      if (!point) return
      const [lat, lng] = engine.current.origin.toLatLng(point.x, point.y)
      if (ev.shiftKey) { ui.addRoutePoint({ lat, lng }); return }
      const sent: string[] = [], refused: string[] = []
      for (const rid of [...ui.selected]) {
        try { await api.dispatch(rid, { kind: 'goto', lat, lng }); sent.push(rid) } catch (err) { refused.push(`${rid}: ${(err as Error).message}`) }
      }
      if (sent.length && engine.current) dropBeacon(point, '#7ce38b')
      if (refused.length) notify([...refused, ...(sent.length ? [`on the way: ${sent.join(', ')}`] : [])].join(' · '), 'err')
      else notify(`Move → ${sent.join(', ')}`, 'ok')
    }
    // one signal for all of them: a listener left behind would keep the whole scene in memory
    const canvas = renderer.domElement, listeners = new AbortController(), on = { signal: listeners.signal }
    canvas.addEventListener('pointerdown', onDown, on)
    canvas.addEventListener('pointerdown', onRightDown, on)
    canvas.addEventListener('pointerup', onUp, on)
    canvas.addEventListener('pointermove', onMove, on)
    canvas.addEventListener('pointerleave', () => { rig.setEdge(NaN, NaN); useUI.getState().setHoverInfo(null) }, on)
    canvas.addEventListener('contextmenu', onContext, on)
    canvas.addEventListener('dblclick', onDouble, on)
    init().catch((err) => { if (!cancelled) setError((err as Error).message) })

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      listeners.abort()
      drawApi.current = null
      useUI.getState().setHoverInfo(null)
      useUI.getState().setDrawPurpose('boundary')
      const e = engine.current
      e?.dropLidar()
      e?.sensors.dispose()
      e?.ground.dispose()
      disposeObject(scene, true)
      rig.dispose()                                          // also when the farm never finished loading: the controls listen on the document
      disposeSky(sky)
      photo?.then((p) => p.texture.dispose(), () => {})
      updates.length = moving.length = 0
      engine.current = null
      const debug = window as unknown as { __twin?: Engine }
      if (debug.__twin === e) delete debug.__twin
      beaconRef.current = null
      renderer.dispose()
      renderer.forceContextLoss()
      el.removeChild(renderer.domElement)
    }
  }, [farm?.id, farm?.status, planKey, physics])  // eslint-disable-line react-hooks/exhaustive-deps

  // picking a unit in the fleet list centres the map on it (Age-of-Empires style)
  useEffect(() => {
    const e = engine.current
    if (!e || !selectedRobot || styleRef.current === 'sensors') return      // there it follows along (attend)
    const b = e.bodies.get(selectedRobot)
    if (b) e.rig.focusOn(b.group.position.x, b.group.position.y)
  }, [selectedRobot])

  // keep-out (red) and slow (amber) zones as translucent prisms
  useEffect(() => {
    const e = engine.current
    if (!e) return
    const old = e.scene.getObjectByName('zones')
    if (old) { e.scene.remove(old); disposeObject(old) }
    const g = new THREE.Group(); g.name = 'zones'
    for (const z of zones) {
      if (z.xy.length < 3) continue
      const shape = new THREE.Shape(z.xy.map(([x, y]) => new THREE.Vector2(x, y)))
      const zc = z.xy.reduce((a, [x, y]) => a + e.groundAt(x, y), 0) / z.xy.length
      const prism = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: z.kind === 'keepout' ? 2.5 : 1.0, bevelEnabled: false }),
        new THREE.MeshLambertMaterial({ color: z.kind === 'keepout' ? 0xf06464 : 0xe2b44a, transparent: true, opacity: 0.28, depthWrite: false }))
      prism.position.z = zc + 0.05
      prism.userData.kind = 'zone'; prism.userData.label = z.name
      const outline = new THREE.LineSegments(new THREE.EdgesGeometry(prism.geometry), new THREE.LineBasicMaterial({ color: z.kind === 'keepout' ? 0xf06464 : 0xe2b44a }))
      outline.position.z = prism.position.z
      g.add(prism, outline)
    }
    e.scene.add(g)
  }, [zones, loaded])

  // map layers on the beds: a metric colour on top of the crop look (the 'state' layer is the crop itself)
  useEffect(() => {
    const e = engine.current
    if (!e || !loaded) return
    for (const sec of e.world.sections) e.farm.setColor(sec.id, layer === 'state' ? null : sectionColor(layer, { ...sec, ...(sectionOverrides.get(sec.id) ?? {}) }))
  }, [layer, cellVersion, loaded])

  // the route being built (shift+right click): the backend's on-track preview, drawn on the ground
  useEffect(() => {
    const e = engine.current
    if (!e || !loaded) return
    const old = e.scene.getObjectByName('route')
    if (old) { e.scene.remove(old); disposeObject(old) }
    if (!rts || !route.length) return
    let cancelled = false
    const g = new THREE.Group(); g.name = 'route'
    const marker = (lat: number, lng: number, n: number) => {
      const [x, y] = e.origin.toXY(lat, lng)
      const m = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 0.3, 12), new THREE.MeshBasicMaterial({ color: 0x7ce38b }))
      m.rotation.x = Math.PI / 2; m.position.set(x, y, e.groundAt(x, y) + 0.4); m.userData.label = `waypoint ${n}`; m.layers.enable(SENSOR_LAYER)
      g.add(m)
    }
    route.forEach((p, i) => marker(p.lat, p.lng, i + 1))
    e.scene.add(g)
    const robot = selectedRobot
    if (!robot) return
    api.routePreview(robot, { waypoints: route, loop: routeLoop }).then((f) => {
      if (cancelled || !engine.current) return
      const pts = f.geometry.coordinates.map(([lng, lat]) => { const [x, y] = e.origin.toXY(lat, lng); return new THREE.Vector3(x, y, e.groundAt(x, y) + 0.35) })
      if (pts.length < 2) return
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: 0x7ce38b, dashSize: 1.2, gapSize: 0.8, linewidth: 1 }))
      line.computeLineDistances(); line.layers.enable(SENSOR_LAYER)
      g.add(line)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [route, routeLoop, selectedRobot, rts, loaded])

  // crop readings from before this page was opened
  const farmId = farm?.id
  useEffect(() => {
    if (!sensing || status !== 'ready' || !farmId) return
    let gone = false
    void api.layout(farmId).then((l) => {
      if (!gone) engine.current?.sensors.recall(new Map(l.features.filter((f) => f.properties?.surveyed && f.properties.ndvi != null).map((f) => [String(f.properties!.id), Number(f.properties!.ndvi)])))
    }).catch(() => {})                                            // without it the view starts with the readings that come in live
    return () => { gone = true }
  }, [sensing, status, farmId])
  const pick = (id: string) => { select([id], id); if (sensing) attend(id) }
  const suite = useCallback(() => engine.current?.sensors ?? null, [])
  const poseOf = useCallback((id: string) => { const g = engine.current?.bodies.get(id)?.group; return g ? { x: g.position.x, y: g.position.y, z: g.position.z, heading: g.rotation.z } : null }, [])
  const trackedRobot = tracked ? fleet[tracked] : null
  const rosLive = !!bridge?.ros_connected

  if (physics) return (
    <div className="relative h-full w-full">
      <WebotsView />
      <button className="btn absolute bottom-3 right-3 z-20" onClick={() => setPhysics(false)}><Box size={12} />Back to the 3D twin</button>
    </div>
  )
  return (
    <div className="relative h-full w-full overflow-hidden rounded-lg border border-line bg-black">
      <div ref={mount} className="absolute inset-0" />
      {status !== 'ready' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-bg/80 text-center text-xs text-fg-3">
          {status === 'loading' && <><span className="h-5 w-5 animate-spin rounded-full border-2 border-leaf border-t-transparent" />Building the farm from the world model…</>}
          {status === 'idle' && <><Box size={22} /><span className="text-sm text-fg-2">No farm layout yet</span>Draw a field and optimise its layout in the Farm view; the 3D twin builds itself from the plan.</>}
          {status === 'error' && <><span className="text-sm text-alert">The 3D twin could not load</span>{error}</>}
        </div>)}
      <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-1.5 rounded bg-bg/80 px-2 py-1 text-[10px] text-fg-2">
        <Box size={11} className="text-sky" />{sensing ? 'Sensor view' : live ? '3D twin' : 'Planned layout · preview'} · {CAM_MODES.find((c) => c.value === mode)?.label}{(mode === 'follow' || mode === 'pov') && tracked ? ` · ${tracked}` : ''}
      </div>
      <div className="absolute right-2 top-2 flex items-center gap-1 rounded-md border border-line bg-bg/85 p-1 text-[10px]">
        <Palette size={11} className="ml-1 text-fg-3" />
        <Segmented<Style> size="xs" value={style} onChange={dress}
          options={[{ value: 'model', label: 'Farm', title: 'The modelled farm: ground, crops, trees and buildings' }, { value: 'satellite', label: 'Satellite', title: 'The satellite photo draped on the terrain' },
            ...(live ? [{ value: 'sensors' as const, label: 'Sensors', title: 'Sensor view: only what the robots measure, nothing of the world itself (V)' }] : [])]} />
        <span className="mx-1 h-4 w-px bg-line" />
        <Camera size={11} className="text-fg-3" />
        <Segmented<CamMode> size="xs" value={mode} onChange={look}
          options={CAM_MODES.map((c) => ({ value: c.value, label: c.label, title: `${c.label} camera (${c.key})` }))} />
        {live && <><span className="mx-1 h-4 w-px bg-line" />
        <Eye size={11} className="text-fg-3" /></>}
        {live && active.map((r) => <button key={r.id} className={clsx('rounded px-1.5 py-0.5', tracked === r.id ? 'bg-leaf-2/20 text-leaf' : 'text-fg-2 hover:bg-line')} onClick={() => pick(r.id)}>{r.id}</button>)}
        {!sensing && <><span className="mx-1 h-4 w-px bg-line" />
        <button className={clsx('rounded px-1.5 py-0.5', lidarOn ? 'bg-leaf-2/20 text-leaf' : 'text-fg-2 hover:bg-line')} title="Simulated LiDAR around the tracked robot (follow and POV views)" onClick={() => setLidarOn((v) => !v)}><Radar size={11} className="mr-1 inline" />LiDAR</button></>}
        {rosLive && <><span className="mx-1 h-4 w-px bg-line" /><button className="rounded px-1.5 py-0.5 text-fg-2 hover:bg-line" title="Webots' own camera (video stream)" onClick={() => setPhysics(true)}><Video size={11} className="mr-1 inline" />physics camera</button></>}
      </div>
      {status === 'ready' && !sensing && <div className="pointer-events-none absolute left-2 top-9 z-10"><Legend compact /></div>}
      {rts && live && !sensing && status === 'ready' && (mode === 'overview' || mode === 'top') && <ZonesPanel className="right-2 top-12" onDraw={(p) => { if (p !== 'boundary') drawApi.current?.start(p) }} />}
      {drawing && <div className="pointer-events-none absolute left-1/2 top-12 z-20 max-w-[36%] -translate-x-1/2 rounded-md border bg-bg/90 px-3 py-1.5 text-center text-xs" style={{ borderColor: drawing.kind === 'keepout' ? '#f06464' : '#e2b44a' }}>
        Drawing a <b>{drawing.kind === 'keepout' ? 'keep-out' : 'slow'} zone</b> · {drawing.n} corner{drawing.n === 1 ? '' : 's'} · click the ground · <span className="kbd">Enter</span> or double-click to finish · <span className="kbd">Esc</span> cancels</div>}
      {rts && dispatchArm && <div className="pointer-events-none absolute left-1/2 top-12 z-20 max-w-[36%] -translate-x-1/2 rounded-md border border-leaf-2 bg-bg/90 px-3 py-1.5 text-xs text-leaf">Click a bed section for <b>{dispatchArm.robotId}</b> · {dispatchArm.kind} <span className="kbd ml-2">Esc</span></div>}
      {rts && !dispatchArm && !drawing && hoverInfo && <div className="pointer-events-none absolute left-1/2 top-12 z-20 -translate-x-1/2 rounded-md border border-line bg-bg/90 px-2.5 py-1 font-mono text-[11px] text-fg shadow-lg">{hoverInfo}</div>}
      {rts && <CommandBar />}
      {live && trackedRobot && status === 'ready' && !(rts && selectedCount) && (
        <div className={`absolute left-2 top-[72px] flex items-center gap-3 rounded-md ${rts ? 'max-w-[calc(100%-17.5rem)] whitespace-nowrap' : ''} border border-line bg-bg/85 px-3 py-1.5 text-[11px]`}>
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: ROBOT_COLOR[trackedRobot.type] ?? '#fff' }} />
          <span className="font-semibold">{trackedRobot.name}</span><span className="text-fg-3">{trackedRobot.status}</span>
          <span className="mono text-fg-2">{(liveRegistry.get(trackedRobot.id)?.speed ?? 0).toFixed(1)} m/s</span>
          <span className="mono text-fg-2">{Math.round(trackedRobot.battery_pct)}%</span>
          {trackedRobot.current_mission_id && <span className="mono text-fg-3">mission</span>}
          <span className="flex min-w-0 items-center gap-1 text-fg-3"><Crosshair size={11} className="shrink-0" /><span className="truncate">{rts ? 'click a unit · right-click the ground to move it · drag or arrow keys to pan · wheel to zoom' : 'click the ground to send it there · drag to pan'}</span></span>
        </div>)}
      {sensing && status === 'ready' && (tracked
        ? <SensorPanel suite={suite} robotId={tracked} pose={poseOf} shown={shown} onToggle={(id) => setShown((s) => ({ ...s, [id]: !s[id] }))} compact={rts && selectedCount > 0} className={rts && selectedCount ? 'bottom-40' : 'max-h-[calc(100%-5.5rem)]'} />
        : <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-center text-xs text-fg-3"><Radar size={20} /><span className="text-sm text-fg-2">No robot is switched on</span>Nothing is being measured. Power a unit on in the fleet list.</div>)}
      {!sensing && lidarOn && (mode === 'follow' || mode === 'pov') && status === 'ready' && (
        <div className="pointer-events-none absolute right-2 top-12 flex flex-col items-end gap-1.5">
          <canvas ref={bevRef} width={190} height={190} className="rounded-md border border-line" />
          <div className="w-[190px] rounded-md border border-line bg-bg/85 px-2 py-1.5 text-[10px]">
            <div className="mb-1 flex items-center gap-1 text-fg-3"><Radar size={10} />{scan.real ? 'LiDAR · live sensor' : 'LiDAR · simulated'} · {scan.pts} pts{scan.real ? '' : ` · ${scan.objs.length ? `${scan.objs.length} objects` : 'no objects'}`}</div>
            {(() => {   // beds grouped into one line; everything else listed, nearest first, at most five rows
              const beds = scan.objs.filter((o) => o.kind === 'bed'), others = scan.objs.filter((o) => o.kind !== 'bed').slice(0, 4)
              const rows: { label: string; dist: string }[] = others.map((o) => ({ label: o.label, dist: `${o.dist.toFixed(1)} m` }))
              if (beds.length) rows.unshift({ label: beds.length === 1 ? beds[0].label : `${beds.length} beds · ${beds[0].label.split(' ').slice(1).join(' ')}`, dist: beds.length === 1 ? `${beds[0].dist.toFixed(1)} m` : `${beds[0].dist.toFixed(0)}–${beds[beds.length - 1].dist.toFixed(0)} m` })
              return rows.map((r, i) => <div key={i} className="flex justify-between gap-2"><span className="truncate text-fg">{r.label}</span><span className="num shrink-0 text-fg-3">{r.dist}</span></div>)
            })()}
          </div>
        </div>)}
      <div className="pointer-events-none absolute bottom-2 right-2 rounded bg-bg/70 px-2 py-0.5 text-[10px] text-fg-3">
        <span className="mono">{stats.fps} fps · {(stats.tris / 1000).toFixed(0)}k tris · {stats.quality}</span>{style === 'satellite' && ' · Imagery © Esri, Maxar, Earthstar Geographics'}
      </div>
    </div>
  )
}
