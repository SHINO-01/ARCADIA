/** Camera rig for the 3D twin: overview orbit, top-down, chase (follow) and robot POV. */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

export type CamMode = 'overview' | 'top' | 'follow' | 'pov'
export const CAM_MODES: { value: CamMode; label: string; key: string }[] = [
  { value: 'overview', label: 'Overview', key: 'O' }, { value: 'top', label: 'Top', key: 'T' },
  { value: 'follow', label: 'Follow', key: 'F' }, { value: 'pov', label: 'POV', key: 'P' },
]

export interface Pose { x: number; y: number; z: number; heading: number }

const UP = new THREE.Vector3(0, 0, 1)
const _target = new THREE.Vector3(), _want = new THREE.Vector3(), _look = new THREE.Vector3(), _fwd = new THREE.Vector3()

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera
  readonly controls: OrbitControls
  mode: CamMode = 'overview'
  private centre = new THREE.Vector3()
  private span = 300

  constructor(dom: HTMLElement, aspect: number) {
    this.camera = new THREE.PerspectiveCamera(55, aspect, 0.3, 4000)
    this.camera.up.copy(UP)
    this.controls = new OrbitControls(this.camera, dom)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03  // never below the ground
    this.controls.minDistance = 3
    this.controls.maxDistance = 2500
  }

  setFarm(centre: THREE.Vector3, span: number) {
    this.centre.copy(centre); this.span = span
    this.overview()
  }

  overview() {
    this.mode = 'overview'
    this.camera.fov = 55
    this.camera.position.set(this.centre.x, this.centre.y - this.span * 0.85, this.span * 0.55)
    this.controls.target.copy(this.centre)
    this.controls.enabled = true
    this.camera.updateProjectionMatrix()
  }

  top() {
    this.mode = 'top'
    this.camera.fov = 50
    this.camera.position.set(this.centre.x, this.centre.y - 0.5, this.span * 1.1)
    this.controls.target.copy(this.centre)
    this.controls.enabled = true
    this.camera.updateProjectionMatrix()
  }

  setMode(mode: CamMode) {
    if (mode === 'overview') this.overview()
    else if (mode === 'top') this.top()
    else { this.mode = mode; this.controls.enabled = false; this.camera.fov = mode === 'pov' ? 78 : 60; this.camera.updateProjectionMatrix() }
  }

  /** Per-frame update: `pose` of the tracked robot (null when none), `cam` its POV camera spec. */
  update(dt: number, pose: Pose | null, cam: { offset: THREE.Vector3; pitch: number } | null) {
    if (this.mode === 'overview' || this.mode === 'top' || !pose) { this.controls.update(); return }
    _fwd.set(Math.cos(pose.heading), Math.sin(pose.heading), 0)
    _target.set(pose.x, pose.y, pose.z)
    if (this.mode === 'follow') {
      const back = pose.z > 2 ? 14 : 9, up = pose.z > 2 ? 6 : 4
      _want.copy(_target).addScaledVector(_fwd, -back).add(new THREE.Vector3(0, 0, up))
      const k = 1 - Math.exp(-dt * 4)
      this.camera.position.lerp(_want, k)
      _look.copy(_target).addScaledVector(_fwd, 3).setZ(pose.z + 0.8)
      this.camera.lookAt(_look)
    } else {
      const off = cam?.offset ?? new THREE.Vector3(0.6, 0, 1.2), pitch = cam?.pitch ?? -0.15
      // offset in the robot frame -> world
      _want.set(pose.x + off.x * _fwd.x - off.y * _fwd.y, pose.y + off.x * _fwd.y + off.y * _fwd.x, pose.z + off.z)
      this.camera.position.copy(_want)
      _look.copy(_want).addScaledVector(_fwd, 10 * Math.cos(pitch)).add(new THREE.Vector3(0, 0, 10 * Math.sin(pitch)))
      this.camera.lookAt(_look)
    }
  }

  dispose() { this.controls.dispose() }
}
