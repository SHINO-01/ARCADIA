/** Robot bodies for the 3D twin: the Poly Pizza model for each robot type (a primitive stand-in
 * only while the model loads or if it is missing), a status ring, and the POV camera placement. */
import * as THREE from 'three'
import { ROBOT_COLOR, STATUS_COLOR } from '../lib/types'
import { loadModel } from './models'

export { loadModel } from './models'

export interface RobotBody {
  group: THREE.Group
  ring: THREE.Mesh
  marker: THREE.Group                                 // pole + name tag, scaled with camera distance so the unit is always findable on the map
  spinners: THREE.Object3D[]
  camera: { offset: THREE.Vector3; pitch: number }   // POV camera: offset in the robot frame, pitch down (rad)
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
  s.raycast = () => {}                                 // never picked (by the LiDAR or a click): a sprite raycast needs a camera
  return s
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
    camera = { offset: new THREE.Vector3(0.3, 0, -0.08), pitch: -0.75 }
  } else if (type === 'logistics_agv') {
    const hull = new THREE.Mesh(new THREE.BoxGeometry(2.0, 1.1, 0.5), lam(color)); hull.position.z = 0.5; group.add(hull)
    for (const sy of [-0.62, 0.62]) { const tr = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.26, 0.34), lam(0x1a1d1f)); tr.position.set(0, sy, 0.17); group.add(tr) }
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 1.1), lam(0x3a3f44)); post.position.set(-0.6, 0, 1.3)
    const boom = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.12, 0.12), lam(0x3a3f44)); boom.position.set(-1.1, 0, 1.8)
    group.add(post, boom)
    camera = { offset: new THREE.Vector3(1.3, 0, 1.4), pitch: -0.22 }
  } else {
    const wide = type === 'harvester_ugv'
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.8, 0.4), lam(color)); chassis.position.z = 0.42; group.add(chassis)
    const cab = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.6, 0.34), lam(0x1b2126)); cab.position.set(0.25, 0, 0.79); group.add(cab)
    group.add(wheel(0.45, 0.48), wheel(0.45, -0.48), wheel(-0.45, 0.48), wheel(-0.45, -0.48))
    if (wide) { const header = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.6, 0.3), lam(0xb24a3a)); header.position.set(0.85, 0, 0.3); group.add(header) }
    else if (type === 'seeder_ugv') { const drill = new THREE.Mesh(new THREE.BoxGeometry(0.25, 1.2, 0.25), lam(0x3a3f44)); drill.position.set(-0.8, 0, 0.35); group.add(drill) }
    else { const boom = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.5, 0.08), lam(0x3a3f44)); boom.position.set(0.75, 0, 0.5); group.add(boom) }
    camera = { offset: new THREE.Vector3(1.0, 0, 1.35), pitch: -0.22 }
  }
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.1, 24), new THREE.MeshBasicMaterial({ color: STATUS_COLOR.idle, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthTest: false }))
  ring.position.z = 0.03; ring.renderOrder = 19
  const procedural = [...group.children]
  procedural.forEach((o) => { o.visible = false })
  group.add(ring)
  group.userData.type = type
  const marker = new THREE.Group()
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1, 6), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }))
  pole.rotation.x = Math.PI / 2; pole.position.z = 0.5; pole.renderOrder = 19
  pole.raycast = () => {}
  const tag = nameTag(type === 'scout_uav' ? 'UAV' : type === 'logistics_agv' ? 'AGV' : 'UGV', `#${color.getHexString()}`)
  tag.position.z = 1.4
  marker.add(pole, tag)
  marker.userData.tag = tag
  group.add(marker)
  const body: RobotBody = { group, ring, marker, spinners, camera }
  loadModel(type).then((model) => {
    if (!model) { procedural.forEach((o) => { o.visible = true }); return }
    body.spinners.length = 0
    // a team-colour livery: the model's own materials lifted and tinted towards the unit colour (own copies per robot)
    model.traverse((o) => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      const mats = Array.isArray(m.material) ? m.material : [m.material]
      const tinted = mats.map((mat) => { const c = (mat as THREE.MeshStandardMaterial).clone(); if (c.color) { c.color.lerp(color, 0.35); c.color.offsetHSL(0, 0, 0.08) } return c })
      m.material = Array.isArray(m.material) ? tinted : tinted[0]
    })
    group.add(model)
  })
  return body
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
  const spin = body.group.userData.type === 'scout_uav' ? (airborne || speed > 0.05 ? 40 : 0) : speed * 4
  for (const s of body.spinners) s.rotation.y += spin * dt
  const mat = body.ring.material as THREE.MeshBasicMaterial
  mat.color.set(STATUS_COLOR[status] ?? '#a3b8aa')
  const pulse = status === 'stranded' || status === 'fault' ? 1 + 0.2 * Math.sin(now / 160) : 1
  const k = Math.max(1, camDist / 28)                 // screen-constant beyond ~28 m; a thin halo up close
  body.ring.scale.setScalar(pulse * (selected ? 1.15 : 1) * (camDist < 25 ? 0.85 : 0.6 + 0.4 * k))
  mat.opacity = camDist < 25 ? 0.45 : selected ? 1 : 0.75
  body.marker.visible = camDist > 18                  // close up the model speaks for itself
  body.marker.scale.setScalar(k * 1.1)
  body.marker.position.z = airborne ? 0 : 0.2
}
