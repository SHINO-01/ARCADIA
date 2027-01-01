/** Camera rig for the 3D twin.
 *
 * Overview and Top are an RTS map camera (think Age of Empires): a fixed tilt, no horizon ever in
 * frame, pan by dragging, by the arrow keys or by pushing the mouse against the edge of the
 * view, zoom between a close and a far limit. The ground the view covers is worked out from the lens, and
 * both the zoom and the pan are limited so that this footprint stays inside the map: its edge is never in
 * sight. Follow is a high chase camera behind the tracked robot; POV sits on it. */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

export type CamMode = 'overview' | 'top' | 'follow' | 'pov'
export const CAM_MODES: { value: CamMode; label: string; key: string }[] = [
  { value: 'overview', label: 'Map', key: 'O' }, { value: 'top', label: 'Top', key: 'T' },
  { value: 'follow', label: 'Follow', key: 'F' }, { value: 'pov', label: 'POV', key: 'P' },
]

export interface Pose { x: number; y: number; z: number; heading: number; airborne: boolean }
export interface Bounds { minX: number; maxX: number; minY: number; maxY: number }

const UP = new THREE.Vector3(0, 0, 1)
const TILT = THREE.MathUtils.degToRad(44)        // overview: angle from straight down; the horizon stays well out of frame
const TOP_TILT = THREE.MathUtils.degToRad(6)
const OPENING = 60                               // m: the first look at the farm, close enough to tell robots, rows and plants apart
const FOV_MAP = 38                               // a long lens flattens the perspective, as an RTS does
const _target = new THREE.Vector3(), _want = new THREE.Vector3(), _look = new THREE.Vector3(), _fwd = new THREE.Vector3(), _off = new THREE.Vector3()

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera
  readonly controls: OrbitControls
  mode: CamMode = 'overview'
  private centre = new THREE.Vector3()
  private span = 300
  private lens: 'map' | 'follow' | 'pov' = 'map'  // what the camera is set up for; follows `mode` once there is a robot to look from
  private low = 0                                // how far the terrain drops below zero: lower ground means a wider view
  private cover = { near: 0, far: 0, half: 0 }   // the ground in view per metre of camera distance: below, above and beside the target
  private margin = { near: 0, far: 0, side: 0 }  // and the extra metres `low` adds
  private bounds: Bounds = { minX: -150, maxX: 150, minY: -150, maxY: 150 }
  private edge = new THREE.Vector2()             // edge-scroll push (-1..1 per axis), set from the pointer
  private lookSmooth = new THREE.Vector3()       // low-passed look-at for the chase and POV cameras (no shake from 10 Hz pose samples)
  private povSmooth = new THREE.Vector3()
  private settled = false
  loose = false                                  // the sensor view has no map edge to hide: a robot at the edge may be centred
  private carried: { ox: number; oy: number; tx: number; ty: number } | null = null   // the robot the map stays with: wanted offset from it, and the target as last set here
  private press: { x: number; y: number } | null = null                              // where a button went down on the map itself
  private pressed = (e: PointerEvent) => { this.press = { x: e.clientX, y: e.clientY } }
  private dragged = (e: PointerEvent) => { if (!e.buttons) this.press = null; else if (this.press && Math.hypot(e.clientX - this.press.x, e.clientY - this.press.y) > 5) this.carried = null }   // as far as a click may wander

  constructor(dom: HTMLElement, aspect: number) {
    this.camera = new THREE.PerspectiveCamera(FOV_MAP, aspect, 0.3, 4000)
    this.camera.up.copy(UP)
    this.controls = new OrbitControls(this.camera, dom)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.1
    this.controls.enableRotate = false                       // a fixed map orientation, north up
    this.controls.screenSpacePanning = false                 // drag pans along the ground
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }
    this.controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN }
    this.controls.zoomToCursor = true
    this.controls.zoomSpeed = 1.4
    this.controls.panSpeed = 1.2
    dom.addEventListener('pointerdown', this.pressed); dom.addEventListener('pointermove', this.dragged)
  }

  private start = new THREE.Vector3()

  setFarm(centre: THREE.Vector3, span: number, bounds?: Bounds, start?: THREE.Vector3, low = 0) {
    this.centre.copy(centre); this.span = span
    this.start.copy(start ?? centre)
    if (bounds) this.bounds = bounds
    this.low = Math.max(0, low)
    this.controls.minDistance = 11
    this.overview()
  }

  private place(tilt: number, distance: number) {
    this.lens = 'map'
    this.controls.minPolarAngle = this.controls.maxPolarAngle = tilt
    this.camera.fov = FOV_MAP
    this.camera.updateProjectionMatrix()
    this.fit()
    const at = this.mode === 'top' ? this.centre : this.start, d = Math.min(distance, this.controls.maxDistance)
    this.camera.position.set(at.x, at.y - Math.sin(tilt) * d, Math.cos(tilt) * d)
    this.controls.target.copy(at)
    this.controls.enabled = true
    this.controls.update()
    this.clampToFarm()
  }

  /** How much ground the map camera covers at its tilt, and the farthest zoom at which that still fits the map. */
  fit() {
    const tilt = this.controls.maxPolarAngle, v = THREE.MathUtils.degToRad(FOV_MAP / 2), c = Math.cos(tilt)
    const far = Math.tan(tilt + v) * c - Math.sin(tilt), near = Math.sin(tilt) - Math.tan(tilt - v) * c
    this.cover = { near, far, half: (c / Math.cos(tilt + v)) * Math.sin(v) * this.camera.aspect }        // half the width along the far edge, the widest line in view
    const m = this.margin = { near: this.low * Math.max(0, Math.tan(v - tilt)), far: this.low * Math.tan(tilt + v), side: (this.low * Math.sin(v) * this.camera.aspect) / Math.cos(tilt + v) }
    const b = this.bounds, room = Math.min((b.maxX - b.minX - 2 * m.side) / (2 * this.cover.half), (b.maxY - b.minY - m.near - m.far) / (near + far)) * 0.98
    this.controls.maxDistance = Math.min(room, this.mode === 'top' ? this.span : this.span * 0.42)
  }

  overview() { this.mode = 'overview'; this.place(TILT, OPENING) }
  top() { this.mode = 'top'; this.place(TOP_TILT, Infinity) }      // Top means as much of the field as the map edge allows

  setMode(mode: CamMode) {
    this.settled = false
    if (mode === 'overview') this.overview()
    else if (mode === 'top') this.top()
    else this.mode = mode                                   // the lens changes in update(), as soon as there is a robot to follow
  }

  /** Edge scrolling: pointer position normalised to -1..1 across the view (NaN clears it). */
  setEdge(nx: number, ny: number) {
    const push = (v: number) => (Math.abs(v) > 0.94 ? Math.sign(v) * (Math.abs(v) - 0.94) / 0.06 : 0)
    this.edge.set(Number.isNaN(nx) ? 0 : push(nx), Number.isNaN(ny) ? 0 : push(ny))
  }

  /** Centre the map on a point (a unit picked in the fleet list), keeping the tilt and zoom. */
  focusOn(x: number, y: number) {
    if (this.lens !== 'map') return
    _off.set(x - this.controls.target.x, y - this.controls.target.y, 0)
    this.controls.target.add(_off); this.camera.position.add(_off)
    this.clampToFarm()
  }

  /** Let the map move along with the tracked robot until the user pans away (the sensor view: there is nothing to see elsewhere). */
  carry(on: boolean) { this.carried = on ? { ox: 0, oy: 0, tx: this.controls.target.x, ty: this.controls.target.y } : null }

  /** Pan the map by a fraction of the current view width (keys, edge scroll). */
  pan(dx: number, dy: number) {
    const d = this.camera.position.distanceTo(this.controls.target)
    const step = d * 0.9
    this.carried = null
    _off.set(dx * step, dy * step, 0)
    this.controls.target.add(_off); this.camera.position.add(_off)
  }

  private clampToFarm() {
    const b = this.bounds, t = this.controls.target, { near, far, half } = this.cover, m = this.margin
    let d = this.camera.position.distanceTo(t)
    if (d > this.controls.maxDistance) { this.camera.position.sub(t).multiplyScalar(this.controls.maxDistance / d).add(t); d = this.controls.maxDistance }   // the window became wider
    const between = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : THREE.MathUtils.clamp(v, lo, hi))
    const x = this.loose ? between(t.x, b.minX, b.maxX) : between(t.x, b.minX + m.side + half * d, b.maxX - m.side - half * d)
    const y = this.loose ? between(t.y, b.minY, b.maxY) : between(t.y, b.minY + m.near + near * d, b.maxY - m.far - far * d)
    if (x !== t.x || y !== t.y) { _off.set(x - t.x, y - t.y, 0); t.add(_off); this.camera.position.add(_off) }
    if (t.z !== 0) { this.camera.position.z -= t.z; t.z = 0 }
  }

  /** The circle of ground in view (for the shadow map), or null in the chase and robot views. */
  view(): { centre: THREE.Vector3; radius: number } | null {
    if (this.lens !== 'map') return null
    const d = this.camera.position.distanceTo(this.controls.target), { near, far, half } = this.cover
    return { centre: _look.copy(this.controls.target).setY(this.controls.target.y + ((far - near) / 2) * d), radius: Math.hypot(half, (near + far) / 2) * d }
  }

  /** Per-frame update: `pose` of the tracked robot (null when none), `cam` its POV camera spec. */
  update(dt: number, pose: Pose | null, cam: { offset: THREE.Vector3; pitch: number } | null) {
    if (this.mode === 'overview' || this.mode === 'top' || !pose) {     // Follow and POV with nothing to follow stay a map
      if (this.lens !== 'map') this.place(TILT, OPENING)
      const c = pose ? this.carried : null, t = this.controls.target
      if ((this.edge.x || this.edge.y) && !this.carried) this.pan(this.edge.x * dt * 1.2, -this.edge.y * dt * 1.2)
      if (c && pose) {
        c.ox += t.x - c.tx; c.oy += t.y - c.ty                              // the wheel zooms towards the pointer and moves the target itself
        _off.set(pose.x + c.ox - t.x, pose.y + c.oy - t.y, 0); t.add(_off); this.camera.position.add(_off)
      }
      this.controls.update()
      if (c && pose) { c.ox = t.x - pose.x; c.oy = t.y - pose.y }
      this.clampToFarm()
      if (c) { c.tx = t.x; c.ty = t.y }                                     // what the map edge took away is not part of the offset
      return
    }
    if (this.lens !== this.mode) {
      this.lens = this.mode; this.settled = false
      this.controls.enabled = false
      this.camera.fov = this.mode === 'pov' ? 75 : 55; this.camera.updateProjectionMatrix()
    }
    _fwd.set(Math.cos(pose.heading), Math.sin(pose.heading), 0)
    _target.set(pose.x, pose.y, pose.z)
    // the pose is interpolated between 10 Hz telemetry samples and the heading twitches between them:
    // both cameras follow a low-passed position and look-at instead of the raw pose
    if (this.mode === 'follow') {   // high chase camera: mostly ground in frame, the robot in the lower third
      const back = pose.airborne ? 11 : 7, up = pose.airborne ? 7 : 4
      _want.copy(_target).addScaledVector(_fwd, -back).add(new THREE.Vector3(0, 0, up))
      _look.copy(_target).addScaledVector(_fwd, 1.5).setZ(pose.z + 0.5)
      if (!this.settled) { this.camera.position.copy(_want); this.lookSmooth.copy(_look); this.settled = true }
      this.camera.position.lerp(_want, 1 - Math.exp(-dt * 4))
      this.lookSmooth.lerp(_look, 1 - Math.exp(-dt * 5))
      this.camera.lookAt(this.lookSmooth)
    } else {
      const off = cam?.offset ?? new THREE.Vector3(0.6, 0, 1.2), pitch = pose.airborne ? (cam?.pitch ?? -0.3) - 0.12 : Math.max(cam?.pitch ?? -0.3, -0.22)   // rovers: horizon in the upper third
      // offset in the robot frame -> world
      _want.set(pose.x + off.x * _fwd.x - off.y * _fwd.y, pose.y + off.x * _fwd.y + off.y * _fwd.x, pose.z + off.z)
      _look.copy(_want).addScaledVector(_fwd, 10 * Math.cos(pitch)).add(new THREE.Vector3(0, 0, 10 * Math.sin(pitch)))
      if (!this.settled) { this.povSmooth.copy(_want); this.lookSmooth.copy(_look); this.settled = true }
      this.povSmooth.lerp(_want, 1 - Math.exp(-dt * 10))        // position tracks closely (no lag on the robot's motion)...
      this.lookSmooth.lerp(_look, 1 - Math.exp(-dt * 4))        // ...the view direction more slowly (no heading twitch)
      this.camera.position.copy(this.povSmooth)
      this.camera.lookAt(this.lookSmooth)
    }
  }

  dispose() { const d = this.controls.domElement as HTMLElement | null; d?.removeEventListener('pointerdown', this.pressed); d?.removeEventListener('pointermove', this.dragged); this.controls.dispose() }
}
