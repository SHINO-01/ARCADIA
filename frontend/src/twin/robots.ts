/** Robot bodies for the 3D twin: the generated machine of each type (gen/machines.ts), the status halo on
 * the ground, the pole and name tag that keep a unit findable on the map, and the POV camera placement. */
import * as THREE from 'three'
import { ROBOT_COLOR, STATUS_COLOR } from '../lib/types'
import { createMachine, type Machine } from './gen/machines'
import { noHit, proxyBox } from './gen/mesh'

export interface RobotBody {
  group: THREE.Group
  ring: THREE.Mesh
  marker: THREE.Group                                 // pole + name tag, scaled with camera distance so the unit is always findable on the map
  spinners: THREE.Object3D[]
  camera: { offset: THREE.Vector3; pitch: number }   // POV camera: offset in the robot frame, pitch down (rad)
  machine: Machine
}

function nameTag(text: string, colour: string): THREE.Sprite {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64
  const ctx = c.getContext('2d')!
  ctx.fillStyle = 'rgba(10,16,13,0.82)'; ctx.beginPath(); ctx.roundRect(4, 8, 248, 48, 10); ctx.fill()
  ctx.strokeStyle = colour; ctx.lineWidth = 3; ctx.stroke()
  ctx.fillStyle = '#eef3ee'; ctx.font = 'bold 30px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  ctx.fillText(text, 128, 33)
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }))
  s.scale.set(2.2, 0.55, 1); s.renderOrder = 20
  s.raycast = noHit                                    // never picked (by the LiDAR or a click): a sprite raycast needs a camera
  return s
}

/** The halo: a thin crisp line with a soft falloff on both sides, one unit in radius. Shared by all robots. */
const HALO = (() => {
  const seg = 72, bands = [[0.88, 0], [0.972, 0.2], [0.98, 1], [1.02, 1], [1.028, 0.2], [1.12, 0]] as const
  const pos: number[] = [], col: number[] = [], idx: number[] = []
  bands.forEach(([r, a], j) => {
    for (let i = 0; i <= seg; i++) {
      const t = (i / seg) * Math.PI * 2
      pos.push(r * Math.cos(t), r * Math.sin(t), 0); col.push(1, 1, 1, a)
      if (i && j) { const b = j * (seg + 1) + i, p = b - seg - 1; idx.push(p - 1, b - 1, b, p - 1, b, p) }
    }
  })
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4)); g.setIndex(idx)
  g.userData.shared = true
  return g
})()

export function createRobot(type: string): RobotBody {
  const group = new THREE.Group(), color = new THREE.Color(ROBOT_COLOR[type] ?? '#ffffff'), machine = createMachine(type)
  group.userData.type = type
  group.add(machine.root, proxyBox(machine.size, machine.centre, 'robot'))
  const ring = new THREE.Mesh(HALO, new THREE.MeshBasicMaterial({ color: STATUS_COLOR.idle, vertexColors: true, transparent: true, opacity: 0.8, depthTest: false, depthWrite: false }))
  ring.position.z = 0.03; ring.renderOrder = 19; ring.raycast = noHit; ring.scale.setScalar(machine.halo)
  group.add(ring)
  const marker = new THREE.Group()
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1, 6), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }))
  pole.rotation.x = Math.PI / 2; pole.position.z = 0.5; pole.renderOrder = 19
  pole.raycast = noHit
  const tag = nameTag(type === 'scout_uav' ? 'UAV' : type === 'logistics_agv' ? 'AGV' : 'UGV', `#${color.getHexString()}`)
  tag.position.z = 1.4
  marker.add(pole, tag)
  marker.userData.tag = tag
  group.add(marker)
  return { group, ring, marker, spinners: machine.spinners, camera: { offset: new THREE.Vector3(...machine.camera.offset), pitch: machine.camera.pitch }, machine }
}

/** Set the robot's display name on its map tag (once the fleet roster is known). */
export function setRobotName(body: RobotBody, name: string) {
  if (body.marker.userData.name === name) return
  body.marker.userData.name = name
  const old = body.marker.userData.tag as THREE.Sprite
  const tag = nameTag(name, `#${(ROBOT_COLOR[body.group.userData.type as string] ? new THREE.Color(ROBOT_COLOR[body.group.userData.type as string]) : new THREE.Color('#ffffff')).getHexString()}`)
  tag.position.copy(old.position)
  body.marker.remove(old); (old.material as THREE.SpriteMaterial).map?.dispose(); (old.material as THREE.SpriteMaterial).dispose()
  body.marker.add(tag); body.marker.userData.tag = tag
}

/** `camDist`: camera distance to the robot; the ring and marker scale with it so a 1.5 m robot stays findable from 300 m. */
export function animateRobot(body: RobotBody, dt: number, speed: number, airborne: boolean, status: string, now: number, selected: boolean, camDist = 20) {
  body.machine.animate(dt, speed, airborne, status, now)
  const mat = body.ring.material as THREE.MeshBasicMaterial
  mat.color.set(STATUS_COLOR[status] ?? '#a3b8aa')
  const pulse = status === 'stranded' || status === 'fault' ? 1 + 0.2 * Math.sin(now / 160) : 1
  const k = Math.max(1, camDist / 28)                 // screen-constant beyond ~28 m; a thin halo up close
  body.ring.scale.setScalar(pulse * (selected ? 1.15 : 1) * Math.max(body.machine.halo, 0.6 + 0.4 * k))
  const near = camDist < 25
  mat.depthTest = near                                // up close the halo lies on the ground around the machine; from afar it shows through crops
  mat.opacity = near ? 0.7 : selected ? 1 : 0.85
  body.marker.visible = camDist > 18                  // close up the model speaks for itself
  body.marker.scale.setScalar(k * 1.1)
  body.marker.position.z = body.machine.size[2] * 0.87   // the pole starts at the machine's top, so it never hides the machine
}

/** Keep the name tags of robots standing together readable: a tag that would cover a lower one moves up, on screen. */
export function spreadTags(bodies: Iterable<RobotBody>, camera: THREE.PerspectiveCamera) {
  const tan = Math.tan((camera.fov * Math.PI) / 360), placed: { x: number; y: number; w: number; h: number }[] = []
  const tags = [...bodies].filter((b) => b.marker.visible).map((b) => {
    const tag = b.marker.userData.tag as THREE.Sprite, p = tag.getWorldPosition(_tag), d = Math.max(1, p.distanceTo(camera.position)), k = b.marker.scale.x
    p.project(camera)
    return { tag, x: p.x, y: p.y, front: p.z < 1, w: (2.2 * k) / (d * tan * camera.aspect), h: (0.55 * k) / (d * tan) }
  }).sort((a, b) => a.y - b.y)
  for (const t of tags) {
    let y = t.y
    if (t.front) for (const o of placed) if (Math.abs(o.x - t.x) < (o.w + t.w) / 2 && y < o.y + (o.h + t.h) / 2) y = Math.max(y, o.y + (o.h + t.h) / 2)
    t.tag.center.y = 0.5 - (y - t.y) / t.h
    if (t.front) { placed.push({ ...t, y }); placed.sort((a, b) => a.y - b.y) }
  }
}
const _tag = new THREE.Vector3()

const TYPES = ['scout_uav', 'seeder_ugv', 'cropcare_ugv', 'harvester_ugv', 'logistics_agv']
/** A working robot for the model lab; `camDist` as in the twin (the tag shows from afar only). */
function labRobot(type: string, camDist = 6, status = 'active'): THREE.Group {
  const body = createRobot(type), up = type === 'scout_uav' && status === 'active'
  if (camDist < 18) body.group.remove(body.marker)     // hidden there, and it would only widen the framing
  if (up) body.group.position.z = 0.8
  body.group.userData.tick = (dt: number, t: number) => animateRobot(body, dt, status === 'active' ? 0.6 : 0, up, status, t * 1000, false, camDist)
  return body.group
}
function lineup(gap: number, camDist: number, status?: string): THREE.Group {
  const g = new THREE.Group()
  TYPES.forEach((type, i) => { const r = labRobot(type, camDist, status); r.position.y = (2 - i) * gap; g.add(r) })
  return g
}
export const lab: Record<string, () => THREE.Object3D> = {
  ...Object.fromEntries(TYPES.map((type) => [type, () => labRobot(type)])),
  ...Object.fromEntries(TYPES.map((type) => [`${type}-parked`, () => labRobot(type, 6, 'idle')])),
  lineup: () => lineup(2.6, 12, 'idle'),
  'pov-lineup': () => {                                 // a white ball at every POV camera position
    const g = lineup(2.6, 12, 'idle')
    TYPES.forEach((type, i) => { const [x, , z] = createMachine(type).camera.offset, m = new THREE.Mesh(new THREE.SphereGeometry(0.05, 16, 12), new THREE.MeshBasicMaterial()); m.position.set(x, (2 - i) * 2.6, z); g.add(m) })
    return g
  },
  'lineup-stranded': () => lineup(2.6, 12, 'stranded'),
  'lineup-map': () => lineup(9, 95),
}
