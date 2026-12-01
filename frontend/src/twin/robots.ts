/** Robot bodies for the 3D twin: stylised low-poly meshes built from primitives (swapped for GLB
 * models when assets are available), with spinning rotors/wheels and a status ring. */
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { ROBOT_COLOR, STATUS_COLOR } from '../lib/types'

/** Optional low-poly models: `public/models/<type>.glb` (credits in public/models/CREDITS.md). When one
 * exists it replaces the procedural body; Z-up, metres, facing +x. Missing files are silently skipped. */
const MODEL_URL = (type: string) => `/models/${type}.glb`
const modelProbe = new Map<string, Promise<boolean>>()
const loader = new GLTFLoader()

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

async function loadModel(type: string): Promise<THREE.Object3D | null> {
  if (!modelProbe.has(type)) modelProbe.set(type, fetch(MODEL_URL(type), { method: 'HEAD' }).then((r) => r.ok && (r.headers.get('content-type') ?? '').includes('model')).catch(() => false))
  if (!(await modelProbe.get(type))) return null
  return new Promise((resolve) => loader.load(MODEL_URL(type), (gltf) => resolve(gltf.scene), undefined, () => resolve(null)))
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
