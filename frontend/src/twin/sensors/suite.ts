/** The sensor view: what the robots measure, and nothing of the world they measure it in. All of it lives on its own
 * render layer (points.ts); while the view is on, the camera renders only that layer, so beds, ground, sky,
 * buildings and the drawn machines cannot show, whatever is added to the scene later. */
import * as THREE from 'three'
import { ROBOT_COLOR } from '../../lib/types'
import type { WorldConfig } from '../../lib/world'
import { sectionColor } from '../../lib/sectionColor'
import { liveRegistry, sectionOverrides } from '../../store/live'
import { disposeObject } from '../farm'
import type { RobotBody } from '../robots'
import { EchoMarks, SENSOR_LAYER, VoxelCloud } from './points'
import { PROX_RANGE, RADAR, RobotSensors, type Echo } from './robot'

export type SensorId = 'lidar' | 'radar' | 'proximity' | 'nav' | 'crop'
export const SENSORS: { id: SensorId; label: string; colour: string; title: string }[] = [
  { id: 'lidar', label: 'LiDAR', colour: '#4dcce6', title: 'Laser returns, coloured by height above the ground; older ones fade' },
  { id: 'radar', label: 'Radar', colour: '#f0a05a', title: 'Echoes ahead, coloured by the speed along the beam' },
  { id: 'proximity', label: 'Proximity', colour: '#7ce38b', title: 'Ultrasonic arcs round the robot, red when close' },
  { id: 'nav', label: 'Motion', colour: '#e8efe9', title: 'Position track, heading, range rings and attitude' },
  { id: 'crop', label: 'Crop', colour: '#9fc24a', title: 'NDVI readings the drone has taken, on the spot where it took them' },
]
const CAPACITY = 90_000                                // points of the LiDAR map, all robots together
const ARC_STEPS = 8, ARCS = 3, PROX_CONE = 0.24
const RINGS = [10, 20, 40]
const TRAIL = 400

const CLOSING = new THREE.Color('#f07a5a'), OPENING = new THREE.Color('#5fade8'), STEADY = new THREE.Color('#c9d3cc')
/** Red: coming closer; blue: going away; grey: no relative motion. */
export const echoColour = (e: Echo, out: THREE.Color) => out.copy(STEADY).lerp(e.speed < 0 ? CLOSING : OPENING, Math.min(1, Math.max(0, Math.abs(e.speed) - 0.1) / 0.5))
/** Half a metre to the crop is normal on a lane: red only from 35 cm (the drone 70 cm). */
export const tooClose = (d: number, range: number) => d < range * 0.07
export const proxColour = (d: number, range: number) => (tooClose(d, range) ? '#f06464' : d < range * 0.3 ? '#e2b44a' : '#5fd68e')

const line = (material: THREE.LineBasicMaterialParameters) => new THREE.LineBasicMaterial({ transparent: true, depthWrite: false, fog: false, toneMapped: false, ...material })
const circle = (r: number, n = 96) => new THREE.BufferGeometry().setFromPoints(Array.from({ length: n }, (_, i) => new THREE.Vector3(Math.cos((i / n) * 2 * Math.PI) * r, Math.sin((i / n) * 2 * Math.PI) * r, 0)))

/** What is drawn for one robot, in its own frame. */
interface Rig {
  sensors: RobotSensors
  frame: THREE.Group                                   // moves and turns with the robot
  nav: THREE.Group
  rings: THREE.Group
  arcs: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>
  arcsAt: number
  fan: THREE.Group
  pulse: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>
  swath: THREE.LineLoop | null                         // the drone's camera footprint on the ground
  track: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>
  trackAt: string
}

export class SensorSuite {
  readonly group = new THREE.Group()
  readonly show: Record<SensorId, boolean> = { lidar: true, radar: true, proximity: true, nav: true, crop: true }
  private rigs = new Map<string, Rig>()
  private cloud = new VoxelCloud(CAPACITY)
  private echoes = new EchoMarks(256)
  private crop: THREE.InstancedMesh
  private cropVersion = -1
  private col = new THREE.Color()
  private readonly world: WorldConfig
  private readonly ground: Float32Array
  private readonly groundAt: (x: number, y: number) => number
  private readonly obstacles: () => THREE.Object3D[]
  private readonly bodies: Map<string, RobotBody>

  /** `obstacles`: the scenery the beams can meet; `ground`: the height under each bed section. */
  constructor(world: WorldConfig, ground: Float32Array, groundAt: (x: number, y: number) => number, obstacles: () => THREE.Object3D[], bodies: Map<string, RobotBody>) {
    this.world = world; this.ground = ground; this.groundAt = groundAt; this.obstacles = obstacles; this.bodies = bodies
    this.group.name = 'sensors'
    this.crop = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.16, depthWrite: false, fog: false, toneMapped: false }), Math.max(1, world.sections.length))
    this.crop.count = 0; this.crop.frustumCulled = false
    this.group.add(this.crop, this.cloud.points, this.echoes.points)
    this.group.traverse((o) => o.layers.set(SENSOR_LAYER))
  }

  private rigFor(id: string, type: string, body: RobotBody): Rig {
    const known = this.rigs.get(id)
    if (known) return known
    const others = () => [...this.obstacles(), ...[...this.bodies.entries()].filter(([k]) => k !== id).map(([, b]) => b.group)]
    const sensors = new RobotSensors(id, type, body.machine.size, others, this.groundAt)
    sensors.velocityOf = (other, now) => { const r = liveRegistry.get(other); return r && !RobotSensors.lost(r, now) ? [r.speed * Math.cos(r.heading), r.speed * Math.sin(r.heading)] : null }
    const colour = ROBOT_COLOR[type] ?? '#ffffff', frame = new THREE.Group(), nav = new THREE.Group(), rings = new THREE.Group(), fan = new THREE.Group()
    // the robot is its outline and its heading: where its own position says it is
    const [l, w, h] = body.machine.size, box = new THREE.BoxGeometry(l, w, h), outline = new THREE.LineSegments(new THREE.EdgesGeometry(box), line({ color: colour, opacity: 0.9 }))
    box.dispose()
    outline.position.set(...body.machine.centre)
    const nose = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(l / 2, 0, 0.1), new THREE.Vector3(l / 2 + 1.4, 0, 0.1), new THREE.Vector3(l / 2 + 1.05, 0.22, 0.1), new THREE.Vector3(l / 2 + 1.4, 0, 0.1), new THREE.Vector3(l / 2 + 1.05, -0.22, 0.1)]), line({ color: colour }))
    for (const r of RINGS) rings.add(new THREE.LineLoop(circle(r), line({ color: 0x72857a, opacity: 0.28 })))
    nav.add(nose, rings)
    const arcs = new THREE.LineSegments(new THREE.BufferGeometry(), line({ vertexColors: true }))
    const nv = sensors.prox.length * ARCS * ARC_STEPS * 2
    arcs.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nv * 3), 3)); arcs.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(nv * 4), 4))
    arcs.frustumCulled = false
    const edge = (a: number) => new THREE.Vector3(Math.cos(a) * RADAR.range, Math.sin(a) * RADAR.range, 0), zero = new THREE.Vector3()
    fan.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([zero, edge(RADAR.half), zero, edge(-RADAR.half)]), line({ color: 0xf0a05a, opacity: 0.16 })))
    const pulse = new THREE.Line(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 41 }, (_, i) => { const a = (i / 20 - 1) * RADAR.half; return new THREE.Vector3(Math.cos(a), Math.sin(a), 0) })), line({ color: 0xf0a05a }))
    fan.add(pulse); fan.position.z = 0.6
    const reach = this.world.robots.find((r) => r.id === id) as { spec?: { sensor_radius_m?: number } } | undefined
    const swath = sensors.aerial ? new THREE.LineLoop(circle(reach?.spec?.sensor_radius_m ?? 9, 64), line({ color: 0x9fc24a, opacity: 0.7 })) : null
    frame.add(outline, nav, arcs, fan)
    if (swath) frame.add(swath)
    const track = new THREE.Line(new THREE.BufferGeometry(), line({ color: colour, opacity: 0.55 }))
    track.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL * 3), 3)); track.frustumCulled = false
    this.group.add(frame, track)
    this.group.traverse((o) => o.layers.set(SENSOR_LAYER))
    const rig: Rig = { sensors, frame, nav, rings, arcs, arcsAt: 0, fan, pulse, swath, track, trackAt: '' }
    this.rigs.set(id, rig)
    return rig
  }

  /** The sensors of a robot, once it has been seen working. */
  of(id: string | null): RobotSensors | null { return (id && this.rigs.get(id)?.sensors) || null }

  /** Once a frame while the view is on. `active`: the robots that are switched on; `tracked` carries the range rings and the radar fan. */
  update(now: number, dt: number, active: Set<string>, tracked: string | null, pixel: number, cropVersion: number) {
    const s = this.show
    this.echoes.begin()
    for (const [id, body] of this.bodies) {
      const r = liveRegistry.get(id), on = !!r && active.has(id)
      // the name tag and the status halo are telemetry: they stay, for robots that are switched on
      body.marker.traverse((o) => { if (on) o.layers.enable(SENSOR_LAYER); else o.layers.disable(SENSOR_LAYER) })
      if (on) body.ring.layers.enable(SENSOR_LAYER); else body.ring.layers.disable(SENSOR_LAYER)
      const rig = on ? this.rigFor(id, r.type, body) : this.rigs.get(id)
      if (!rig) continue
      rig.frame.visible = on; rig.track.visible = on && s.nav
      if (!on) continue
      const at = body.group.position, pose = { x: at.x, y: at.y, z: at.z, heading: body.group.rotation.z }, q = rig.sensors, main = id === tracked, lost = RobotSensors.lost(r, now)
      q.step(r, pose, now, dt, this.cloud)
      rig.frame.position.copy(at); rig.frame.rotation.z = pose.heading
      rig.nav.visible = s.nav; rig.rings.visible = main
      rig.fan.visible = s.radar && main && !lost
      const beat = (now / 1400) % 1
      rig.pulse.scale.setScalar(Math.max(0.01, beat * RADAR.range)); rig.pulse.material.opacity = 0.4 * (1 - beat)
      rig.arcs.visible = s.proximity && !lost
      if (q.proxAt !== rig.arcsAt) { rig.arcsAt = q.proxAt; this.drawArcs(rig) }
      if (rig.swath) { rig.swath.visible = s.crop && !lost && (q.altitude ?? 0) > 1; rig.swath.position.z = this.groundAt(at.x, at.y) + 0.1 - at.z }
      if (s.radar) for (const e of q.echoes) this.echoes.push(e.x, e.y, e.z, echoColour(e, this.col), (e.moving ? 15 : 8) + Math.min(6, Math.max(0, (e.db - 15) / 5)))
      if (s.nav) this.drawTrack(rig, r.trail)
    }
    for (const [id, rig] of this.rigs) if (!this.bodies.has(id)) rig.frame.visible = rig.track.visible = false
    this.echoes.end()
    this.echoes.points.material.uniforms.uPixel.value = pixel
    this.cloud.points.visible = s.lidar
    this.cloud.update(now / 1000, pixel)
    this.crop.visible = s.crop
    if (cropVersion !== this.cropVersion) { this.cropVersion = cropVersion; this.drawCrop() }
  }

  /** Three echoes one behind the other in each cone that sees something, in the robot's frame. */
  private drawArcs(rig: Rig) {
    const p = rig.arcs.geometry.attributes.position as THREE.BufferAttribute, c = rig.arcs.geometry.attributes.color as THREE.BufferAttribute
    const range = rig.sensors.aerial ? PROX_RANGE.air : PROX_RANGE.ground, z = rig.sensors.aerial ? 0 : 0.35
    let v = 0
    for (const q of rig.sensors.prox) {
      if (q.distance === null) continue
      this.col.set(proxColour(q.distance, range))
      for (let k = 0; k < ARCS; k++) {
        const r = q.mount + q.distance * (1 - k * 0.22), alpha = [1, 0.45, 0.2][k]
        for (let i = 0; i < ARC_STEPS; i++) for (const j of [i, i + 1]) {
          const a = q.azimuth + (j / ARC_STEPS - 0.5) * 2 * PROX_CONE
          p.setXYZ(v, Math.cos(a) * r, Math.sin(a) * r, z); c.setXYZW(v++, this.col.r, this.col.g, this.col.b, alpha)
        }
      }
    }
    rig.arcs.geometry.setDrawRange(0, v); p.needsUpdate = c.needsUpdate = true
  }

  /** The positions the robot has reported. */
  private drawTrack(rig: Rig, trail: { x: number; y: number; t: number }[]) {
    const mark = `${trail.length}:${trail[trail.length - 1]?.t ?? 0}`
    if (mark === rig.trackAt) return
    rig.trackAt = mark
    const p = rig.track.geometry.attributes.position as THREE.BufferAttribute, n = Math.min(TRAIL, trail.length)
    for (let i = 0; i < n; i++) { const q = trail[trail.length - n + i]; p.setXYZ(i, q.x, q.y, this.groundAt(q.x, q.y) + 0.08) }
    p.needsUpdate = true; rig.track.geometry.setDrawRange(0, n)
  }

  /** Readings taken before this page was opened, from the field record. Newer ones come live and win. */
  recall(readings: Map<string, number>) { this.stored = readings; this.cropVersion = -1 }
  private stored = new Map<string, number>()
  private ndviOf(id: string): number | null {
    const o = sectionOverrides.get(id), v = o && 'ndvi' in o ? o.ndvi : this.stored.get(id)
    return v == null ? null : Number(v)
  }

  /** One patch per bed section the drone has measured, in the colour of its NDVI reading. Beds never flown over stay dark. */
  private drawCrop() {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 0, 1)
    let n = 0
    this.world.sections.forEach((sec, i) => {
      const ndvi = this.ndviOf(sec.id)
      if (ndvi === null) return
      m.compose(new THREE.Vector3(sec.x, sec.y, this.ground[i] + 0.03), q.setFromAxisAngle(up, sec.angle), new THREE.Vector3(sec.length * 0.94, sec.width * 0.86, 1))
      this.crop.setMatrixAt(n, m); this.crop.setColorAt(n++, this.col.set(sectionColor('ndvi', { ...sec, ndvi })))
    })
    this.crop.count = n; this.crop.instanceMatrix.needsUpdate = true
    if (this.crop.instanceColor) this.crop.instanceColor.needsUpdate = true
  }

  /** How many beds the drone has read, and their mean NDVI. */
  cropReadings(): { beds: number; mean: number } {
    let n = 0, sum = 0
    for (const sec of this.world.sections) { const v = this.ndviOf(sec.id); if (v !== null) { n++; sum += v } }
    return { beds: n, mean: n ? sum / n : 0 }
  }

  /** Top-down scope round a robot, its nose up: the latest LiDAR sweep, radar echoes and proximity arcs. */
  drawScope(ctx: CanvasRenderingContext2D, id: string, size: number) {
    const q = this.of(id), body = this.bodies.get(id), s = this.show, mid = size / 2
    ctx.clearRect(0, 0, size, size)
    if (!q || !body) return
    const range = 24, k = (mid - 4) / range, c = Math.cos(Math.PI / 2 - body.group.rotation.z), n = Math.sin(Math.PI / 2 - body.group.rotation.z), { x: ox, y: oy } = body.group.position
    ctx.strokeStyle = 'rgba(114,133,122,0.35)'; ctx.lineWidth = 1
    for (const r of [8, 16, 24]) { ctx.beginPath(); ctx.arc(mid, mid, r * k, 0, Math.PI * 2); ctx.stroke() }
    if (s.radar) {
      ctx.fillStyle = 'rgba(240,160,90,0.07)'; ctx.beginPath(); ctx.moveTo(mid, mid); ctx.arc(mid, mid, range * k, -Math.PI / 2 - RADAR.half, -Math.PI / 2 + RADAR.half); ctx.fill()
    }
    const put = (x: number, y: number): [number, number] => { const dx = x - ox, dy = y - oy; return [mid + (dx * c - dy * n) * k, mid - (dx * n + dy * c) * k] }
    if (s.lidar) for (let i = 0; i < q.recentCount; i++) {
      const [px, py] = put(q.recent[i * 3], q.recent[i * 3 + 1]), h = q.recent[i * 3 + 2]
      if (Math.hypot(px - mid, py - mid) > range * k) continue
      ctx.fillStyle = h < 0.3 ? 'rgba(60,120,140,0.55)' : h < 1.2 ? '#4dcce6' : h < 3 ? '#73e085' : '#f2c757'
      ctx.fillRect(px - 0.75, py - 0.75, 1.5, 1.5)
    }
    if (s.radar) for (const e of q.echoes) {
      const [px, py] = put(e.x, e.y), r = e.moving ? 5 : 3
      if (Math.hypot(px - mid, py - mid) > range * k) continue
      ctx.strokeStyle = `#${echoColour(e, this.col).getHexString()}`; ctx.lineWidth = 1.4
      ctx.beginPath(); ctx.moveTo(px, py - r); ctx.lineTo(px + r, py); ctx.lineTo(px, py + r); ctx.lineTo(px - r, py); ctx.closePath(); ctx.stroke()
    }
    if (s.proximity) for (const p of q.prox) if (p.distance !== null) {
      ctx.strokeStyle = proxColour(p.distance, q.aerial ? PROX_RANGE.air : PROX_RANGE.ground); ctx.lineWidth = 2
      ctx.beginPath(); ctx.arc(mid, mid, (p.mount + p.distance) * k, -Math.PI / 2 - p.azimuth - PROX_CONE, -Math.PI / 2 - p.azimuth + PROX_CONE); ctx.stroke()
    }
    ctx.fillStyle = '#e8efe9'; ctx.beginPath(); ctx.moveTo(mid, mid - 6); ctx.lineTo(mid - 4, mid + 4); ctx.lineTo(mid + 4, mid + 4); ctx.closePath(); ctx.fill()
    ctx.fillStyle = 'rgba(170,185,175,0.9)'; ctx.font = '9px ui-monospace, monospace'; ctx.fillText(`${range} m`, mid + 3, 12)
  }

  /** The view was closed: take the tags off this layer and forget what was scanned (it would be out of date). */
  stop() {
    for (const b of this.bodies.values()) { b.marker.traverse((o) => o.layers.disable(SENSOR_LAYER)); b.ring.layers.disable(SENSOR_LAYER) }
    for (const rig of this.rigs.values()) rig.frame.visible = rig.track.visible = false
    this.cloud.clear()
  }

  dispose() { this.stop(); disposeObject(this.group) }
}
