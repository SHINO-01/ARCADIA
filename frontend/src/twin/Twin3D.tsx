/** The 3D twin: the live farm rendered in the browser from the world config, the world model's
 * field state and the robots' telemetry (no video stream). Cameras: overview, top, follow, robot POV.
 * One WebGL context, created on mount and disposed on unmount; the loop pauses while hidden. */
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { clsx } from 'clsx'
import { Box, Camera, Crosshair, Eye, Palette, Radar, Video } from 'lucide-react'
import { api } from '../lib/api'
import { CROP_COLORS, ROBOT_COLOR } from '../lib/types'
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
import { Origin, lerpAngle } from './geo'
import { buildHedgerow, buildLowPolyTerrain, buildObstacles, fieldRing } from './lowpoly'
import { LIDAR_UAV, LIDAR_UGV, Lidar, type Detection } from './lidar'
import { animateRobot, createRobot, setRobotName, type RobotBody } from './robots'
import { applySun, makeSky, sunPosition } from './sun'
import { buildTerrain, heightSampler } from './terrain'

THREE.Object3D.DEFAULT_UP.set(0, 0, 1)

type Style = 'lowpoly' | 'satellite'
interface Engine { world: WorldConfig; rig: CameraRig; bodies: Map<string, RobotBody>; farm: FarmScene; terrain: THREE.Mesh; obstacles: THREE.Group | null; scene: THREE.Scene; origin: Origin; groundAt: (x: number, y: number) => number; restyle: (s: Style) => Promise<void>; lidar: Lidar | null; lidarFor: string | null; makeLidar: (robotId: string) => void; dropLidar: () => void }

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
  const [style, setStyle] = useState<Style>('lowpoly')
  const [lidarOn, setLidarOn] = useState(true)
  const [scan, setScan] = useState<{ pts: number; objs: Detection[]; real: boolean }>({ pts: 0, objs: [], real: false })
  const bevRef = useRef<HTMLCanvasElement>(null)
  const lidarRef = useRef(true)
  const [physics, setPhysics] = useState(false)
  const [loaded, setLoaded] = useState<string | null>(null)   // farm id whose scene is built
  const [drawing, setDrawing] = useState<{ kind: ZoneKind; n: number } | null>(null)
  const drawApi = useRef<DrawApi | null>(null)
  const [error, setError] = useState('')
  const [stats, setStats] = useState({ fps: 0, tris: 0 })
  const mount = useRef<HTMLDivElement>(null)
  const engine = useRef<Engine | null>(null)
  const modeRef = useRef<CamMode>('overview')
  const styleRef = useRef<Style>('lowpoly')
  const trackedRef = useRef<string | null>(null)
  const beaconRef = useRef<THREE.Mesh | null>(null)

  const active = Object.values(fleet).filter((r) => r.active).sort((a, b) => a.id.localeCompare(b.id))
  const tracked = selectedRobot && fleet[selectedRobot]?.active ? selectedRobot : (active[0]?.id ?? null)
  const live = !!farm && farm.status === 'active'
  const planKey = farm?.plan?.layout ? `${farm.plan.layout.sections}:${farm.plan.layout.cropped_pct}:${farm.crop_plan?.crop ?? ''}` : ''
  const status = !farm?.plan ? 'idle' : error ? 'error' : loaded === farm.id ? 'ready' : 'loading'
  useEffect(() => { trackedRef.current = tracked; modeRef.current = mode; styleRef.current = style; lidarRef.current = lidarOn; rtsRef.current = rts })

  // keyboard: camera modes (ignored while typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT' || e.metaKey || e.ctrlKey) return
      if (e.key === 'Enter') { drawApi.current?.finish(); return }
      if (e.key === 'Escape') { drawApi.current?.cancel(); return }
      const panKey: Record<string, [number, number]> = { ArrowLeft: [-0.08, 0], ArrowRight: [0.08, 0], ArrowUp: [0, 0.08], ArrowDown: [0, -0.08], a: [-0.08, 0], d: [0.08, 0], w: [0, 0.08], s: [0, -0.08] }
      if (panKey[e.key] && !e.shiftKey && (engine.current?.rig.mode === 'overview' || engine.current?.rig.mode === 'top')) { e.preventDefault(); engine.current!.rig.pan(...panKey[e.key]); return }
      const m = CAM_MODES.find((c) => c.key.toLowerCase() === e.key.toLowerCase())
      if (m) { setMode(m.value); engine.current?.rig.setMode(m.value) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    const el = mount.current
    if (!el || physics || !farm?.plan) return
    const isLive = farm.status === 'active'
    setLoaded(null)
    let cancelled = false
    let raf = 0
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25))  // integrated graphics
    renderer.setSize(el.clientWidth, el.clientHeight)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const sky = makeSky(scene)
    const rig = new CameraRig(renderer.domElement, el.clientWidth / Math.max(1, el.clientHeight))
    const bodies = new Map<string, RobotBody>()
    const raycaster = new THREE.Raycaster()
    const pointer = new THREE.Vector2()
    let down: { x: number; y: number } | null = null

    const init = async () => {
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
      const makeTerrain = (s: Style) => s === 'satellite' ? buildTerrain(world.terrain, grid, origin) : Promise.resolve(buildLowPolyTerrain(world.terrain, grid, ring))
      const makeObstacles = () => (analysis?.imagery?.obstacles?.length ? buildObstacles(analysis.imagery.obstacles, origin, groundAt) : null)
      const terrain = await makeTerrain(styleRef.current)
      if (cancelled) { disposeObject(terrain); return }
      scene.add(terrain)
      // the map camera is clamped to the farm, but the ground still continues under its edges: one big grass plane
      const apron = new THREE.Mesh(new THREE.PlaneGeometry((world.terrain.max_x - world.terrain.min_x) * 4, (world.terrain.max_y - world.terrain.min_y) * 4), new THREE.MeshLambertMaterial({ color: 0x66843a }))
      const zFloor = grid && grid.z.length ? grid.z.reduce((a, b) => Math.min(a, b), Infinity) : groundAt((world.terrain.min_x + world.terrain.max_x) / 2, (world.terrain.min_y + world.terrain.max_y) / 2)
      apron.position.set((world.terrain.min_x + world.terrain.max_x) / 2, (world.terrain.min_y + world.terrain.max_y) / 2, zFloor - 0.3)   // under the lowest point of the terrain, never through it
      apron.name = 'terrain'
      scene.add(apron)
      const obstacles = styleRef.current === 'lowpoly' ? makeObstacles() : null
      if (obstacles) scene.add(obstacles)
      if (ring) {   // a hedgerow round the field, kept off the tracks and the yard
        const clear = (x: number, y: number) => world.tracks.some((t) => t.coords.some(([tx, ty]) => Math.hypot(tx - x, ty - y) < 7)) || (world.infrastructure ?? []).some((s) => Math.hypot(s.x - x, s.y - y) < 14)
        scene.add(buildHedgerow(ring, groundAt, clear))
      }
      const restyle = async (s: Style) => {
        const e = engine.current
        if (!e) return
        const next = await makeTerrain(s)
        const e2 = engine.current
        if (!e2 || cancelled) { disposeObject(next); return }
        e2.scene.remove(e2.terrain); disposeObject(e2.terrain); e2.terrain = next; e2.scene.add(next)
        if (e2.obstacles) { e2.scene.remove(e2.obstacles); disposeObject(e2.obstacles); e2.obstacles = null }
        if (s === 'lowpoly') { e2.obstacles = makeObstacles(); if (e2.obstacles) e2.scene.add(e2.obstacles) }
      }
      const fs = buildFarm(world, groundAt)
      scene.add(fs.group)
      for (const [id, v] of Object.entries(visuals)) { fs.setSection(id, v); if (isLive && !fieldVisuals.has(id)) fieldVisuals.set(id, v) }
      if (isLive) { for (const [id, v] of fieldVisuals) fs.setSection(id, v); fieldDirty.clear() }
      else for (const sec of world.sections) { const c = new THREE.Color(CROP_COLORS[sec.crop] ?? '#8fd17a'); fs.setSection(sec.id, [0.5, c.r, c.g, c.b, 0]) }  // preview: mid-season
      for (const r of world.robots) {
        const body = createRobot(r.type)
        body.group.position.set(r.x, r.y, groundAt(r.x, r.y) + (r.type === 'scout_uav' ? r.z : 0))
        body.group.userData.robotId = r.id
        bodies.set(r.id, body)
        scene.add(body.group)
      }
      const centre = new THREE.Vector3((world.terrain.min_x + world.terrain.max_x) / 2, (world.terrain.min_y + world.terrain.max_y) / 2, 0)
      // the map opens on the farmstead (docks and sheds, where the robots start), a third of the way into the field
      const yard = world.infrastructure ?? []
      const start = yard.length ? new THREE.Vector3(yard.reduce((a, s) => a + s.x, 0) / yard.length, yard.reduce((a, s) => a + s.y, 0) / yard.length, 0).lerp(centre, 0.12) : centre.clone()
      const span = Math.max(world.terrain.max_x - world.terrain.min_x, world.terrain.max_y - world.terrain.min_y)
      scene.fog = new THREE.Fog(0xb9cfa8, span * 1.6, span * 5)   // haze the colour of distant farmland, never a sky line
      rig.setFarm(centre, span, { minX: world.terrain.min_x, maxX: world.terrain.max_x, minY: world.terrain.min_y, maxY: world.terrain.max_y }, start)
      fs.updateLod(start.x, start.y, span * 0.2)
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
        // beds are scanned through their slabs (cheap, one box per section); the instanced plants and row hedges are far too heavy to raycast
        const targets = () => [fs.beds, ...fs.group.children.filter((c) => c !== fs.beds && c !== fs.weeds && !c.name.startsWith('tracks') && !c.name.startsWith('plants-') && c.name !== 'canopy'),
          ...(e.obstacles ? [e.obstacles] : []), ...[...e.bodies.entries()].filter(([id]) => id !== robotId).map(([, b]) => b.group)]
        const lidar = new Lidar(type === 'scout_uav' ? LIDAR_UAV : LIDAR_UGV, targets, groundAt, sectionInfo)
        e.scene.add(lidar.points, lidar.boxes, lidar.labels)
        e.lidar = lidar; e.lidarFor = robotId
      }
      engine.current = { world, rig, bodies, farm: fs, terrain, obstacles, scene, origin, groundAt, restyle, lidar: null, lidarFor: null, makeLidar, dropLidar }
      ;(window as unknown as { __twin?: Engine }).__twin = engine.current   // for scripted inspection (audit tooling)
      setError('')
      setLoaded(farm.id)
      loop(performance.now())
    }

    let last = performance.now(), frames = 0, lastFps = last, lastSun = 0
    let lastReal: { t: number } | null = null
    let lastLod = 0
    const realT = (r: { t: number }) => performance.now() - (Date.now() - r.t)   // scan wall time on the frame clock
    const loop = (now: number) => {
      if (cancelled) return
      raf = requestAnimationFrame(loop)
      if (document.hidden) return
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
        body.group.position.set(x, y, e.groundAt(x, y) + (airborne ? r.z : 0))
        body.group.rotation.z = heading
        const fleetRow = useLive.getState().fleet[r.id]
        if (fleetRow?.name) setRobotName(body, fleetRow.name)
        animateRobot(body, dt, r.speed, airborne && r.z > 0.5, r.status, now, r.id === trackedRef.current, e.rig.camera.position.distanceTo(body.group.position))
      }
      if (now - lastLod > 400) {   // plant detail follows the camera focus (the map target, or the tracked robot)
        lastLod = now
        const tr = trackedRef.current ? e.bodies.get(trackedRef.current) : null
        const focus = (modeRef.current === 'follow' || modeRef.current === 'pov') && tr ? tr.group.position : e.rig.controls.target
        e.farm.updateLod(focus.x, focus.y, e.rig.camera.position.distanceTo(focus))
      }
      if (isLive && fieldDirty.size) { for (const id of fieldDirty) { const v = fieldVisuals.get(id); if (v) e.farm.setSection(id, v) } fieldDirty.clear() }
      e.farm.group.traverse((o) => { if (o.userData.spin) o.rotation.y += dt * 1.2 })
      if (beaconRef.current) { const b = beaconRef.current; const age = (now - b.userData.t0) / 1000; b.position.z = b.userData.z + 1.2 + 0.3 * Math.sin(now / 150); if (age > 4) { e.scene.remove(b); disposeObject(b); beaconRef.current = null } }
      if (now - lastSun > 5000) {
        lastSun = now
        const clock = useWorld.getState().clock, wx = useWorld.getState().weather
        const { el: sunEl, az } = clock ? sunPosition(farm.centroid_lat, clock.doy, clock.hour) : { el: 0.9, az: 3.6 }
        applySun(sky, e.scene, sunEl, az, wx?.cloud ?? 0.2, e.rig.controls.target)
      }
      const t = trackedRef.current ? liveRegistry.get(trackedRef.current) : null
      const tb = trackedRef.current ? e.bodies.get(trackedRef.current) : null
      const pose = t && tb ? { x: tb.group.position.x, y: tb.group.position.y, z: tb.group.position.z, heading: tb.group.rotation.z } : null
      e.rig.update(dt, pose, tb?.camera ?? null)
      // LiDAR: around the tracked robot in follow and POV views
      const wantLidar = lidarRef.current && (modeRef.current === 'follow' || modeRef.current === 'pov') && !!trackedRef.current && !!pose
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
      renderer.render(e.scene, e.rig.camera)
      frames++
      if (now - lastFps > 1000) { setStats({ fps: frames, tris: renderer.info.render.triangles }); frames = 0; lastFps = now }
    }

    const onResize = () => { const w = el.clientWidth, h = el.clientHeight; renderer.setSize(w, h); rig.camera.aspect = w / Math.max(1, h); rig.camera.updateProjectionMatrix() }
    const ro = new ResizeObserver(onResize); ro.observe(el)
    const castAt = (ev: { clientX: number; clientY: number }) => {
      const e = engine.current!
      const rect = renderer.domElement.getBoundingClientRect()
      pointer.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1)
      raycaster.setFromCamera(pointer, e.rig.camera)
      let robot: string | null = null
      const hr = raycaster.intersectObjects([...e.bodies.values()].map((b) => b.group), true)[0]
      if (hr) { let o: THREE.Object3D | null = hr.object; while (o && !o.userData.robotId) o = o.parent; robot = (o?.userData.robotId as string) ?? null }
      const hit = raycaster.intersectObjects([e.farm.beds, e.terrain], false)[0]
      const section = hit && hit.object === e.farm.beds && hit.instanceId !== undefined ? e.world.sections[hit.instanceId] : null
      return { robot, point: hit?.point ?? null, section }
    }
    const dropBeacon = (p: THREE.Vector3, colour: string) => {
      const e = engine.current!
      const beacon = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.6, 8), new THREE.MeshBasicMaterial({ color: colour }))
      beacon.rotation.x = Math.PI / 2; beacon.position.set(p.x, p.y, p.z + 1.2); beacon.userData = { t0: performance.now(), z: p.z }
      if (beaconRef.current) { e.scene.remove(beaconRef.current); disposeObject(beaconRef.current) }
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
      const text = robot ? `${robot} · ${fleet[robot]?.name ?? ''}` : section ? sectionText(section) : null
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
        } else if (section) ui.setHoverInfo(sectionText(section))
        return
      }
      // plain 3D twin: a click on the ground sends the tracked robot there
      if (!trackedRef.current) return
      const id = trackedRef.current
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
      dropBeacon(point, '#7ce38b')
      for (const rid of ui.selected) {
        try { await api.dispatch(rid, { kind: 'goto', lat, lng }) } catch (err) { notify(`${rid}: ${(err as Error).message}`, 'err') }
      }
      notify(`Move → ${ui.selected.join(', ')}`, 'ok')
    }
    renderer.domElement.addEventListener('pointerdown', onDown)
    renderer.domElement.addEventListener('pointerdown', onRightDown)
    renderer.domElement.addEventListener('pointerup', onUp)
    renderer.domElement.addEventListener('pointermove', onMove)
    renderer.domElement.addEventListener('pointerleave', () => engine.current?.rig.setEdge(NaN, NaN))
    renderer.domElement.addEventListener('contextmenu', onContext)
    renderer.domElement.addEventListener('dblclick', onDouble)
    init().catch((err) => { if (!cancelled) setError((err as Error).message) })

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      renderer.domElement.removeEventListener('pointerdown', onDown)
      renderer.domElement.removeEventListener('pointerdown', onRightDown)
      renderer.domElement.removeEventListener('pointerup', onUp)
      renderer.domElement.removeEventListener('pointermove', onMove)
      renderer.domElement.removeEventListener('contextmenu', onContext)
      renderer.domElement.removeEventListener('dblclick', onDouble)
      drawApi.current = null
      useUI.getState().setHoverInfo(null)
      useUI.getState().setDrawPurpose('boundary')
      const e = engine.current
      if (e) { disposeObject(e.scene); e.rig.dispose() }
      engine.current = null
      beaconRef.current = null
      renderer.dispose()
      renderer.forceContextLoss()
      el.removeChild(renderer.domElement)
    }
  }, [farm?.id, farm?.status, planKey, physics])  // eslint-disable-line react-hooks/exhaustive-deps

  // picking a unit in the fleet list centres the map on it (Age-of-Empires style)
  useEffect(() => {
    const e = engine.current
    if (!e || !selectedRobot) return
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
      m.rotation.x = Math.PI / 2; m.position.set(x, y, e.groundAt(x, y) + 0.4); m.userData.label = `waypoint ${n}`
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
      line.computeLineDistances()
      g.add(line)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [route, routeLoop, selectedRobot, rts, loaded])

  const pick = (id: string) => select([id], id)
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
      <div ref={mount} className="h-full w-full" />
      {status !== 'ready' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-bg/80 text-center text-xs text-fg-3">
          {status === 'loading' && <><span className="h-5 w-5 animate-spin rounded-full border-2 border-leaf border-t-transparent" />Building the farm from the world model and satellite imagery…</>}
          {status === 'idle' && <><Box size={22} /><span className="text-sm text-fg-2">No farm layout yet</span>Draw a field and optimise its layout in the Farm view; the 3D twin builds itself from the plan.</>}
          {status === 'error' && <><span className="text-sm text-alert">The 3D twin could not load</span>{error}</>}
        </div>)}
      <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-1.5 rounded bg-bg/80 px-2 py-1 text-[10px] text-fg-2">
        <Box size={11} className="text-sky" />{live ? '3D twin' : 'Planned layout · preview'} · {CAM_MODES.find((c) => c.value === mode)?.label}{(mode === 'follow' || mode === 'pov') && tracked ? ` · ${tracked}` : ''}
      </div>
      <div className="absolute right-2 top-2 flex items-center gap-1 rounded-md border border-line bg-bg/85 p-1 text-[10px]">
        <Palette size={11} className="ml-1 text-fg-3" />
        <Segmented<Style> size="xs" value={style} onChange={(s) => { setStyle(s); styleRef.current = s; engine.current?.restyle(s) }}
          options={[{ value: 'lowpoly', label: 'Low-poly', title: 'Flat-shaded terrain, buildings and trees from the site analysis' }, { value: 'satellite', label: 'Satellite', title: 'The satellite photo draped on the terrain' }]} />
        <span className="mx-1 h-4 w-px bg-line" />
        <Camera size={11} className="text-fg-3" />
        <Segmented<CamMode> size="xs" value={mode} onChange={(m) => { setMode(m); engine.current?.rig.setMode(m) }}
          options={CAM_MODES.map((c) => ({ value: c.value, label: c.label, title: `${c.label} camera (${c.key})` }))} />
        {live && <><span className="mx-1 h-4 w-px bg-line" />
        <Eye size={11} className="text-fg-3" /></>}
        {live && active.map((r) => <button key={r.id} className={clsx('rounded px-1.5 py-0.5', tracked === r.id ? 'bg-leaf-2/20 text-leaf' : 'text-fg-2 hover:bg-line')} onClick={() => pick(r.id)}>{r.id}</button>)}
        <span className="mx-1 h-4 w-px bg-line" />
        <button className={clsx('rounded px-1.5 py-0.5', lidarOn ? 'bg-leaf-2/20 text-leaf' : 'text-fg-2 hover:bg-line')} title="Simulated LiDAR around the tracked robot (follow and POV views)" onClick={() => setLidarOn((v) => !v)}><Radar size={11} className="mr-1 inline" />LiDAR</button>
        {rosLive && <><span className="mx-1 h-4 w-px bg-line" /><button className="rounded px-1.5 py-0.5 text-fg-2 hover:bg-line" title="Webots' own camera (video stream)" onClick={() => setPhysics(true)}><Video size={11} className="mr-1 inline" />physics camera</button></>}
      </div>
      {status === 'ready' && <div className="pointer-events-none absolute left-2 top-9 z-10"><Legend compact /></div>}
      {rts && live && status === 'ready' && <ZonesPanel className="right-2 top-12" onDraw={(p) => { if (p !== 'boundary') drawApi.current?.start(p) }} />}
      {drawing && <div className="pointer-events-none absolute left-1/2 top-9 z-20 -translate-x-1/2 rounded-md border bg-bg/90 px-3 py-1.5 text-xs" style={{ borderColor: drawing.kind === 'keepout' ? '#f06464' : '#e2b44a' }}>
        Drawing a <b>{drawing.kind === 'keepout' ? 'keep-out' : 'slow'} zone</b> · {drawing.n} corner{drawing.n === 1 ? '' : 's'} · click the ground · <span className="kbd">Enter</span> or double-click to finish · <span className="kbd">Esc</span> cancels</div>}
      {rts && dispatchArm && <div className="pointer-events-none absolute left-1/2 top-9 z-20 -translate-x-1/2 rounded-md border border-leaf-2 bg-bg/90 px-3 py-1.5 text-xs text-leaf">Click a bed section for <b>{dispatchArm.robotId}</b> · {dispatchArm.kind} <span className="kbd ml-2">Esc</span></div>}
      {rts && !dispatchArm && hoverInfo && <div className="pointer-events-none absolute left-1/2 top-9 z-20 -translate-x-1/2 rounded-md border border-line bg-bg/90 px-2.5 py-1 font-mono text-[11px] text-fg shadow-lg">{hoverInfo}</div>}
      {rts && <CommandBar />}
      {live && trackedRobot && status === 'ready' && !(rts && selectedCount) && (
        <div className="absolute left-2 top-[72px] flex items-center gap-3 rounded-md border border-line bg-bg/85 px-3 py-1.5 text-[11px]">
          <span className="h-2 w-2 rounded-full" style={{ background: ROBOT_COLOR[trackedRobot.type] ?? '#fff' }} />
          <span className="font-semibold">{trackedRobot.name}</span><span className="text-fg-3">{trackedRobot.status}</span>
          <span className="mono text-fg-2">{(liveRegistry.get(trackedRobot.id)?.speed ?? 0).toFixed(1)} m/s</span>
          <span className="mono text-fg-2">{Math.round(trackedRobot.battery_pct)}%</span>
          {trackedRobot.current_mission_id && <span className="mono text-fg-3">mission</span>}
          <span className="flex items-center gap-1 text-fg-3"><Crosshair size={11} />{rts ? 'click a unit · right-click the ground to move it · drag or arrow keys to pan · wheel to zoom' : 'click the ground to send it there · drag to pan'}</span>
        </div>)}
      {lidarOn && (mode === 'follow' || mode === 'pov') && status === 'ready' && (
        <div className={clsx('pointer-events-none absolute right-2 flex flex-col items-end gap-1.5', rts && live ? 'top-[88px]' : 'top-12')}>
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
        <span className="mono">{stats.fps} fps · {(stats.tris / 1000).toFixed(0)}k tris</span> · Imagery © Esri, Maxar, Earthstar Geographics
      </div>
    </div>
  )
}
