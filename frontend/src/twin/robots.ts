/** Robot bodies for the 3D twin: stylised low-poly meshes built from primitives (swapped for GLB
 * models when assets are available), with spinning rotors/wheels and a status ring. */
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { ROBOT_COLOR, STATUS_COLOR } from '../lib/types'

/** Optional low-poly models from public/models/manifest.json (credits in CREDITS.md): each entry is
 * normalised from glTF's Y-up to the scene's Z-up, scaled to `size` metres, yawed to face +x and set
 * on the ground. A slot without a model keeps its procedural body. */
interface ModelSpec { file: string; size: number; yaw: number; vertical?: boolean }
let manifest: Promise<Record<string, ModelSpec>> | null = null
const loader = new GLTFLoader()
const cache = new Map<string, Promise<THREE.Object3D | null>>()

export function loadModel(slot: string): Promise<THREE.Object3D | null> {
  manifest ??= fetch('/models/manifest.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
  if (!cache.has(slot)) {
    cache.set(slot, manifest.then((m) => {
      const spec = m[slot]
      if (!spec) return null
      return new Promise<THREE.Object3D | null>((resolve) => loader.load(`/models/${spec.file}`, (gltf) => {
        const model = gltf.scene
        model.rotation.x = Math.PI / 2                                   // Y-up -> Z-up
        model.rotation.z = (spec.yaw * Math.PI) / 180
        model.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(model)
        const ext = box.getSize(new THREE.Vector3())
        const longest = spec.vertical ? ext.z : Math.max(ext.x, ext.y)
        const k = spec.size / Math.max(1e-6, longest)
        const wrap = new THREE.Group()
        wrap.add(model)
        wrap.scale.setScalar(k)
        const c = box.getCenter(new THREE.Vector3())
        model.position.set(-c.x, -c.y, -box.min.z)                      // centred, resting on z = 0
        wrap.traverse((o) => { const mm = o as THREE.Mesh; if (mm.isMesh) { mm.castShadow = false; mm.receiveShadow = false } })
        resolve(wrap)
      }, undefined, () => resolve(null)))
    }))
  }
  return cache.get(slot)!.then((o) => (o ? o.clone() : null))
}

export interface RobotBody {
  group: THREE.Group
  ring: THREE.Mesh
  spinners: THREE.Object3D[]
  camera: { offset: THREE.Vector3; pitch: number }   // POV camera: offset in the robot frame, pitch down (rad)
}

const lam = (color: THREE.ColorRepresentation) => new THREE.MeshLambertMaterial({ color })

function wheel(x: number, y: number, r = 0.22, w = 0.18): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, w, 12), lam(0x1a1d1f))
  m.position.set(x, y, r)
  return m
}

export function createRobot(type: string): RobotBody {
  const group = new THREE.Group()
  const color = new THREE.Color(ROBOT_COLOR[type] ?? '#ffffff')
  const spinners: THREE.Object3D[] = []
  let camera = { offset: new THREE.Vector3(0.6, 0, 1.2), pitch: -0.15 }
  if (type === 'scout_uav') {
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.14), lam(color))
    group.add(body)
    const nose = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.12, 0.08), lam(0x101418)); nose.position.set(0.3, 0, -0.02); group.add(nose)
    for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.06, 0.04), lam(0x2a2f33))
      arm.rotation.z = Math.atan2(sy, sx); arm.position.set(sx * 0.2, sy * 0.2, 0)
      const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.015, 10), new THREE.MeshLambertMaterial({ color: 0xdde3e6, transparent: true, opacity: 0.55 }))
      rotor.rotation.x = Math.PI / 2; rotor.position.set(sx * 0.4, sy * 0.4, 0.06)
      spinners.push(rotor)
      group.add(arm, rotor)
    }
    camera = { offset: new THREE.Vector3(0.3, 0, -0.08), pitch: -0.6 }
  } else if (type === 'logistics_agv') {
    const hull = new THREE.Mesh(new THREE.BoxGeometry(2.0, 1.1, 0.5), lam(color)); hull.position.z = 0.5; group.add(hull)
    for (const sy of [-0.62, 0.62]) { const tr = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.26, 0.34), lam(0x1a1d1f)); tr.position.set(0, sy, 0.17); group.add(tr) }
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 1.1), lam(0x3a3f44)); post.position.set(-0.6, 0, 1.3)
    const boom = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.12, 0.12), lam(0x3a3f44)); boom.position.set(-1.1, 0, 1.8)
    group.add(post, boom)
    camera = { offset: new THREE.Vector3(0.9, 0, 1.0), pitch: -0.12 }
  } else {
    const wide = type === 'harvester_ugv'
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.8, 0.4), lam(color)); chassis.position.z = 0.42; group.add(chassis)
    const cab = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.6, 0.34), lam(0x1b2126)); cab.position.set(0.25, 0, 0.79); group.add(cab)
    group.add(wheel(0.45, 0.48), wheel(0.45, -0.48), wheel(-0.45, 0.48), wheel(-0.45, -0.48))
    if (wide) { const header = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.6, 0.3), lam(0xb24a3a)); header.position.set(0.85, 0, 0.3); group.add(header) }
    else if (type === 'seeder_ugv') { const drill = new THREE.Mesh(new THREE.BoxGeometry(0.25, 1.2, 0.25), lam(0x3a3f44)); drill.position.set(-0.8, 0, 0.35); group.add(drill) }
    else { const boom = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.5, 0.08), lam(0x3a3f44)); boom.position.set(0.75, 0, 0.5); group.add(boom) }
    camera = { offset: new THREE.Vector3(0.5, 0, 1.05), pitch: -0.14 }
  }
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.1, 24), new THREE.MeshBasicMaterial({ color: STATUS_COLOR.idle, transparent: true, opacity: 0.8, side: THREE.DoubleSide }))
  ring.position.z = 0.03
  const procedural = [...group.children]
  group.add(ring)
  group.userData.type = type
  const body: RobotBody = { group, ring, spinners, camera }
  loadModel(type).then((model) => {
    if (!model) return
    procedural.forEach((o) => { o.visible = false })
    body.spinners.length = 0
    group.add(model)
  })
  return body
}

export function animateRobot(body: RobotBody, dt: number, speed: number, airborne: boolean, status: string, now: number, selected: boolean) {
  const spin = body.group.userData.type === 'scout_uav' ? (airborne || speed > 0.05 ? 40 : 0) : speed * 4
  for (const s of body.spinners) s.rotation.y += spin * dt
  const mat = body.ring.material as THREE.MeshBasicMaterial
  mat.color.set(STATUS_COLOR[status] ?? '#a3b8aa')
  const pulse = status === 'stranded' || status === 'fault' ? 1 + 0.2 * Math.sin(now / 160) : 1
  body.ring.scale.setScalar(pulse * (selected ? 1.35 : 1))
  mat.opacity = selected ? 1 : 0.7
}
