/** Camera rig for the 3D twin.
 *
 * Overview and Top are an RTS map camera (think Age of Empires): a fixed tilt, no horizon ever in
 * frame, pan by dragging, by the arrow keys / WASD or by pushing the mouse against the edge of the
 * view, zoom between a close and a far limit, and the view is clamped to the farm so the camera can
 * never wander off the map. Follow is a high chase camera behind the tracked robot; POV sits on it. */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

export type CamMode = 'overview' | 'top' | 'follow' | 'pov'
export const CAM_MODES: { value: CamMode; label: string; key: string }[] = [
  { value: 'overview', label: 'Map', key: 'O' }, { value: 'top', label: 'Top', key: 'T' },
  { value: 'follow', label: 'Follow', key: 'F' }, { value: 'pov', label: 'POV', key: 'P' },
]

export interface Pose { x: number; y: number; z: number; heading: number }
export interface Bounds { minX: number; maxX: number; minY: number; maxY: number }

const UP = new THREE.Vector3(0, 0, 1)
const TILT = THREE.MathUtils.degToRad(44)        // overview: angle from straight down; the horizon stays well out of frame
const TOP_TILT = THREE.MathUtils.degToRad(6)
const FOV_MAP = 38                               // a long lens flattens the perspective, as an RTS does
const _target = new THREE.Vector3(), _want = new THREE.Vector3(), _look = new THREE.Vector3(), _fwd = new THREE.Vector3(), _off = new THREE.Vector3()

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera
  readonly controls: OrbitControls
  mode: CamMode = 'overview'
  private centre = new THREE.Vector3()
  private span = 300
  private bounds: Bounds = { minX: -150, maxX: 150, minY: -150, maxY: 150 }
  private edge = new THREE.Vector2()             // edge-scroll push (-1..1 per axis), set from the pointer
  private lookSmooth = new THREE.Vector3()       // low-passed look-at for the chase and POV cameras (no shake from 10 Hz pose samples)
  private povSmooth = new THREE.Vector3()
  private settled = false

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
    this.controls.zoomSpeed = 1.4
    this.controls.panSpeed = 1.2
  }

  private start = new THREE.Vector3()

  setFarm(centre: THREE.Vector3, span: number, bounds?: Bounds, start?: THREE.Vector3) {
    this.centre.copy(centre); this.span = span
    this.start.copy(start ?? centre)
    if (bounds) this.bounds = bounds
    this.controls.minDistance = Math.max(12, span * 0.05)
    this.controls.maxDistance = span * 0.42                  // the far limit still fills the frame with farm
    this.overview()
  }

  private place(tilt: number, distance: number) {
    this.controls.minPolarAngle = this.controls.maxPolarAngle = tilt
    this.camera.fov = FOV_MAP
    const at = this.mode === 'top' ? this.centre : this.start
    this.camera.position.set(at.x, at.y - Math.sin(tilt) * distance, Math.cos(tilt) * distance)
    this.controls.target.copy(at)
    this.controls.enabled = true
    this.camera.updateProjectionMatrix()
    this.controls.update()
  }

  overview() { this.mode = 'overview'; this.controls.maxDistance = this.span * 0.42; this.place(TILT, this.span * 0.2) }   // a 1.5 m robot is ~20 px: an RTS unit at default zoom
  top() { this.mode = 'top'; this.controls.maxDistance = this.span * 0.7; this.place(TOP_TILT, this.span * 0.62) }      // Top means the whole field

  setMode(mode: CamMode) {
    this.settled = false
    if (mode === 'overview') this.overview()
    else if (mode === 'top') this.top()
    else { this.mode = mode; this.controls.enabled = false; this.camera.fov = mode === 'pov' ? 75 : 55; this.camera.updateProjectionMatrix() }
  }

  /** Edge scrolling: pointer position normalised to -1..1 across the view (NaN clears it). */
  setEdge(nx: number, ny: number) {
    const push = (v: number) => (Math.abs(v) > 0.94 ? Math.sign(v) * (Math.abs(v) - 0.94) / 0.06 : 0)
    this.edge.set(Number.isNaN(nx) ? 0 : push(nx), Number.isNaN(ny) ? 0 : push(ny))
  }

  /** Centre the map on a point (a unit picked in the fleet list), keeping the tilt and zoom. */
  focusOn(x: number, y: number) {
    if (this.mode !== 'overview' && this.mode !== 'top') return
    _off.set(x - this.controls.target.x, y - this.controls.target.y, 0)
    this.controls.target.add(_off); this.camera.position.add(_off)
    this.clampToFarm()
  }

  /** Pan the map by a fraction of the current view width (keys, edge scroll). */
  pan(dx: number, dy: number) {
    const d = this.camera.position.distanceTo(this.controls.target)
    const step = d * 0.9
    _off.set(dx * step, dy * step, 0)
    this.controls.target.add(_off); this.camera.position.add(_off)
  }

  private clampToFarm() {
    const b = this.bounds, t = this.controls.target
    const d = this.camera.position.distanceTo(this.controls.target)
    const m = Math.min(d * 0.35, this.span * 0.12)        // keep some farm beyond the edge of the view
    const x = THREE.MathUtils.clamp(t.x, b.minX + m, b.maxX - m), y = THREE.MathUtils.clamp(t.y, b.minY + m, b.maxY - m)
    if (x !== t.x || y !== t.y) { _off.set(x - t.x, y - t.y, 0); t.add(_off); this.camera.position.add(_off) }
    if (t.z !== 0) { this.camera.position.z -= t.z; t.z = 0 }
  }

  /** Per-frame update: `pose` of the tracked robot (null when none), `cam` its POV camera spec. */
  update(dt: number, pose: Pose | null, cam: { offset: THREE.Vector3; pitch: number } | null) {
    if (this.mode === 'overview' || this.mode === 'top' || !pose) {
      if (this.edge.x || this.edge.y) this.pan(this.edge.x * dt * 1.2, -this.edge.y * dt * 1.2)
      this.controls.update()
      this.clampToFarm()
      return
    }
    _fwd.set(Math.cos(pose.heading), Math.sin(pose.heading), 0)
    _target.set(pose.x, pose.y, pose.z)
    // the pose is interpolated between 10 Hz telemetry samples and the heading twitches between them:
    // both cameras follow a low-passed position and look-at instead of the raw pose
    if (this.mode === 'follow') {   // high chase camera: mostly ground in frame, the robot in the lower third
      const back = pose.z > 2 ? 11 : 7, up = pose.z > 2 ? 7 : 4
      _want.copy(_target).addScaledVector(_fwd, -back).add(new THREE.Vector3(0, 0, up))
      _look.copy(_target).addScaledVector(_fwd, 1.5).setZ(pose.z + 0.5)
      if (!this.settled) { this.camera.position.copy(_want); this.lookSmooth.copy(_look); this.settled = true }
      this.camera.position.lerp(_want, 1 - Math.exp(-dt * 4))
      this.lookSmooth.lerp(_look, 1 - Math.exp(-dt * 5))
      this.camera.lookAt(this.lookSmooth)
    } else {
      const off = cam?.offset ?? new THREE.Vector3(0.6, 0, 1.2), pitch = pose.z > 2 ? (cam?.pitch ?? -0.3) - 0.12 : Math.max(cam?.pitch ?? -0.3, -0.22)   // rovers: horizon in the upper third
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

  dispose() { this.controls.dispose() }
}
