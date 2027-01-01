/** The sensors of one robot. Ranging sensors (LiDAR, radar, proximity) measure the invisible stand-ins of what is
 * really there and keep only what such an instrument would report: distances, angles, closing speeds, never what
 * the thing is. A robot that sends its own LiDAR scans replaces the simulated LiDAR. Motion, position and machine
 * readings come from its telemetry. */
import * as THREE from 'three'
import { liveScans, type LiveRobot } from '../../store/live'
import { NOTHING, Solids, flatRing, robotRoot } from '../solids'
import type { VoxelCloud } from './points'

const MAST = 0.6                                       // m: the LiDAR and radar above a rover's wheels
const RINGS = [-0.34, -0.26, -0.2, -0.155, -0.12, -0.092, -0.07, -0.05, -0.034, -0.02, 0, 0.03, 0.07, 0.12, 0.19, 0.28]   // rad: 16 channels, closer together towards the horizon
const AZIMUTHS = 240, LIDAR_RATE = 14000               // beams a second: about 3.6 turns
const LIDAR_RANGE = { ground: 40, air: 90 }, LIDAR_NOISE = 0.02
const SCAN_COLS = 48, SCAN_ROWS = 32                   // the drone's downward scan
export const RADAR = { range: 60, half: Math.PI / 3, period: 0.15, maxEchoes: 32, binRange: 1.5, binAngle: 0.07 }
const PROX_PERIOD = 0.1, PROX_HEIGHT = 0.35, PROX_HALF = 0.24
export const PROX_RANGE = { ground: 5, air: 10 }
const RECENT = 3000                                    // points of the latest sweep kept for the top-down scope
const STALE = 3000                                     // ms without telemetry: the robot is out of contact
const G = 9.81

export interface Echo { x: number; y: number; z: number; range: number; azimuth: number /* rad, from the nose, left positive */; speed: number /* m/s along the beam, negative = closing */; db: number; moving: boolean }
export interface ProxSensor { azimuth: number; mount: number /* m from the robot's centre */; distance: number | null }
export interface SensorPose { x: number; y: number; z: number; heading: number }

const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 1.15     // close enough to a unit normal
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))

export class RobotSensors {
  readonly id: string
  readonly aerial: boolean
  readonly prox: ProxSensor[]
  echoes: Echo[] = []
  /** The drone's height over the ground from its downward rangefinder. */
  altitude: number | null = null
  lidarLive = false
  /** Distance to the nearest LiDAR return that stands clear of the ground. */
  nearest: number | null = null
  pointRate = 0
  /** The latest sweep, for the scope: x, y, height per point, the first `recentCount` of them. */
  readonly recent = new Float32Array(RECENT * 3)
  recentCount = 0
  beam = 0                                             // rad in the robot frame: where the LiDAR points now
  radarAt = -1e9
  proxAt = -1e9
  private recentNext = 0
  private near = Infinity
  private counted = 0
  private countedAt = 0
  private cursor = 0
  private owed = 0
  private lastScan: unknown = null
  private readonly solids: Solids
  private readonly groundAt: (x: number, y: number) => number

  constructor(id: string, type: string, size: readonly number[], targets: () => THREE.Object3D[], groundAt: (x: number, y: number) => number) {
    this.id = id; this.aerial = type === 'scout_uav'; this.groundAt = groundAt
    this.solids = new Solids(targets, groundAt)
    const hx = size[0] / 2, hy = size[1] / 2, around = this.aerial ? [0, 0.5, 1, 1.5] : [0, 0.13, 0.5, 0.87, 1, 1.13, 1.5, 1.87]
    this.prox = around.map((k) => { const a = wrap(k * Math.PI); return { azimuth: a, mount: Math.min(hx / Math.max(1e-6, Math.abs(Math.cos(a))), hy / Math.max(1e-6, Math.abs(Math.sin(a)))), distance: null } })
  }

  /** Out of contact: nothing it measured lately is true any more. */
  static lost(r: LiveRobot, now: number) { return now - r.tLast > STALE }

  private silence() {
    this.echoes = []; this.nearest = this.altitude = null; this.near = Infinity; this.pointRate = this.counted = 0; this.recentCount = this.recentNext = 0
    for (const p of this.prox) p.distance = null
  }

  /** Measure for one frame; `now` in ms. */
  step(r: LiveRobot, pose: SensorPose, now: number, dt: number, cloud: VoxelCloud) {
    if (RobotSensors.lost(r, now)) { this.silence(); return }
    if (now - this.countedAt > 1000) { this.pointRate = Math.round((this.counted * 1000) / Math.max(1, now - this.countedAt)); this.counted = 0; this.countedAt = now }
    if (now - this.proxAt > PROX_PERIOD * 1000) { this.proxAt = now; this.measureProximity(pose) }
    if (now - this.radarAt > RADAR.period * 1000) { this.radarAt = now; this.measureRadar(r, pose, now) }
    const real = liveScans.get(this.id)
    this.lidarLive = !!real && Date.now() - real.t < STALE
    if (this.lidarLive) { if (real !== this.lastScan) { this.lastScan = real; this.takeScan(real!.xyz, pose, now, cloud) } } else this.sweep(pose, now, dt, cloud)
  }

  private keep(x: number, y: number, z: number, d: number, now: number, cloud: VoxelCloud, raised = false) {
    const h = z - this.groundAt(x, y), i = this.recentNext * 3
    cloud.add(x, y, z, h, now / 1000)
    this.recent[i] = x; this.recent[i + 1] = y; this.recent[i + 2] = h
    this.recentNext = (this.recentNext + 1) % RECENT; this.recentCount = Math.min(RECENT, this.recentCount + 1)
    this.counted++
    if ((raised || h > 0.3) && d < this.near) this.near = d
  }

  /** A scan the robot sent itself (robot frame). */
  private takeScan(xyz: number[], pose: SensorPose, now: number, cloud: VoxelCloud) {
    const c = Math.cos(pose.heading), s = Math.sin(pose.heading)
    const { flat, lift } = this.aerial ? { flat: false, lift: 0 } : flatRing(xyz)
    this.recentCount = this.recentNext = 0; this.near = Infinity
    for (let i = 0; i + 2 < xyz.length; i += 3) this.keep(pose.x + xyz[i] * c - xyz[i + 1] * s, pose.y + xyz[i] * s + xyz[i + 1] * c, pose.z + xyz[i + 2] + lift, Math.hypot(xyz[i], xyz[i + 1], xyz[i + 2]), now, cloud, flat)
    this.nearest = Number.isFinite(this.near) ? this.near : null
  }

  /** The simulated LiDAR: this frame's share of a turn (rover) or of a downward raster (drone). */
  private sweep(pose: SensorPose, now: number, dt: number, cloud: VoxelCloud) {
    const range = this.aerial ? LIDAR_RANGE.air : LIDAR_RANGE.ground, oz = pose.z + (this.aerial ? 0 : MAST)
    const ch = Math.cos(pose.heading), sh = Math.sin(pose.heading), total = this.aerial ? SCAN_COLS * SCAN_ROWS : RINGS.length * AZIMUTHS
    this.owed = Math.min(500, this.owed + dt * (this.aerial ? LIDAR_RATE / 2.5 : LIDAR_RATE))
    this.solids.cull(pose.x, pose.y, oz, range)
    for (; this.owed >= 1; this.owed--) {
      let x: number, y: number, z: number
      if (this.aerial) {
        const ax = ((this.cursor % SCAN_COLS) + Math.random()) / SCAN_COLS - 0.5, ay = (Math.floor(this.cursor / SCAN_COLS) + Math.random()) / SCAN_ROWS - 0.5
        x = Math.tan(ay * 1.5) + 0.2; y = Math.tan(ax * 2); z = -1
        const l = Math.hypot(x, y, z); x /= l; y /= l; z /= l
      } else {
        const el = RINGS[this.cursor % RINGS.length], az = (Math.floor(this.cursor / RINGS.length) / AZIMUTHS) * Math.PI * 2
        this.beam = az; x = Math.cos(az) * Math.cos(el); y = Math.sin(az) * Math.cos(el); z = Math.sin(el)
      }
      const dx = x * ch - y * sh, dy = x * sh + y * ch
      let d = this.solids.cast(dx, dy, z, range)
      if (d > 0) { d += gauss() * LIDAR_NOISE; this.keep(pose.x + dx * d, pose.y + dy * d, oz + z * d, d, now, cloud) }
      if (++this.cursor >= total) { this.cursor = 0; this.nearest = Number.isFinite(this.near) ? this.near : null; this.near = Infinity }
    }
  }

  /** A forward radar: one echo per resolution cell, with its range, angle, strength and the speed along the beam. Crop leaves are left out: their echo is too weak. */
  private measureRadar(r: LiveRobot, pose: SensorPose, now: number) {
    const oz = pose.z + (this.aerial ? 0 : MAST), vx = r.speed * Math.cos(pose.heading), vy = r.speed * Math.sin(pose.heading)
    const cells = new Map<number, Echo>()
    this.solids.cull(pose.x, pose.y, oz, RADAR.range, 'bed')
    const found: [number, number, number, number, number, number][] = []               // slot, direction, distance to the centre, face area
    this.solids.eachNear((slot, x, y, z, hx, hy, hz) => {
      const dx = x - pose.x, dy = y - pose.y, dz = Math.max(z - hz, Math.min(z + hz, oz)) - oz, d = Math.hypot(dx, dy, dz)
      if (d < 0.5 || d - Math.hypot(hx, hy) > RADAR.range || Math.abs(wrap(Math.atan2(dy, dx) - pose.heading)) > RADAR.half) return
      found.push([slot, dx / d, dy / d, dz / d, d, Math.max(0.05, 4 * Math.max(hx, hy) * hz)])
    })
    for (const [slot, dx, dy, dz, , area] of found) {
      const d = this.solids.cast(dx, dy, dz, RADAR.range, false)
      if (d < 0 || this.solids.slot !== slot) continue                                 // something nearer is in the way
      const solid = this.solids.solidAt(slot), owner = solid.kind === 'robot' ? (robotRoot(solid.mesh).userData.robotId as string) : null
      const t = owner ? this.velocityOf(owner, now) : null
      const ego = -(vx * dx + vy * dy), closing = ego + (t ? t[0] * dx + t[1] * dy : 0)
      const reflect = solid.kind === 'tree' ? 0.12 : solid.kind === 'robot' ? 2.5 : 1
      const db = 10 * Math.log10((area * reflect * 1e6) / Math.max(1, d) ** 4) + 30 + gauss()       // the radar equation: echoes fall with the fourth power of distance
      if (db < 8) continue
      const range = d + gauss() * 0.08, azimuth = wrap(Math.atan2(dy, dx) - pose.heading) + gauss() * 0.008, speed = closing + gauss() * 0.05
      const cell = Math.floor(range / RADAR.binRange) * 1000 + Math.floor((azimuth + RADAR.half) / RADAR.binAngle), known = cells.get(cell)
      if (known && known.db > db) continue
      const a = pose.heading + azimuth, flat = Math.hypot(dx, dy)
      cells.set(cell, { x: pose.x + Math.cos(a) * range * flat, y: pose.y + Math.sin(a) * range * flat, z: oz + dz * range, range, azimuth, speed, db, moving: Math.abs(speed - ego) > 0.3 })   // its own speed taken out: what is left moves by itself
    }
    this.echoes = [...cells.values()].sort((a, b) => b.db - a.db).slice(0, RADAR.maxEchoes)
  }
  /** Set by the suite: the velocity of another robot, for the Doppler shift of its echo. */
  velocityOf: (id: string, now: number) => [number, number] | null = () => null

  /** Ultrasonic sensors round the body: the nearest thing in each cone. The drone's look sideways, plus a rangefinder straight down. */
  private measureProximity(pose: SensorPose) {
    const range = this.aerial ? PROX_RANGE.air : PROX_RANGE.ground, oz = pose.z + (this.aerial ? 0 : PROX_HEIGHT)
    this.solids.cull(pose.x, pose.y, oz, range + 3)
    for (const p of this.prox) {
      let best = Infinity
      for (const off of [-1, -0.5, 0, 0.5, 1]) {
        const a = pose.heading + p.azimuth + off * PROX_HALF, d = this.solids.cast(Math.cos(a), Math.sin(a), 0, range + p.mount, false)
        if (this.solids.slot !== NOTHING && d < best) best = d
      }
      p.distance = best < Infinity ? Math.max(0.02, best - p.mount + gauss() * 0.01) : null
    }
    if (this.aerial) { const d = this.solids.cast(0, 0, -1, 120); this.altitude = d > 0 ? d + gauss() * 0.02 : Math.max(0, pose.z - this.groundAt(pose.x, pose.y)) }
  }

  /** Roll (right side down positive) and pitch (nose up positive), rad: a rover lies on the slope it stands on, a drone leans into its acceleration. */
  attitude(r: LiveRobot, pose: SensorPose): { roll: number; pitch: number } {
    if (this.aerial) return { roll: -Math.atan((r.speed * r.yawRate) / G), pitch: -Math.atan(r.accel / G) }
    const c = Math.cos(pose.heading), s = Math.sin(pose.heading), g = this.groundAt, e = 0.6
    return { pitch: Math.atan((g(pose.x + c * e, pose.y + s * e) - g(pose.x - c * e, pose.y - s * e)) / (2 * e)), roll: Math.atan((g(pose.x - s * e, pose.y + c * e) - g(pose.x + s * e, pose.y - c * e)) / (2 * e)) }
  }
}
