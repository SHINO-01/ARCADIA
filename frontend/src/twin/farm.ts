/** Static farm meshes for the 3D twin, built from the world config, plus the live bed state. */
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { INFRA_COLOR, TRACK_COLOR } from '../lib/types'
import type { WorldConfig } from '../lib/world'
import { loadModel } from './robots'

export interface FarmScene {
  group: THREE.Group
  beds: THREE.InstancedMesh
  weeds: THREE.InstancedMesh
  sectionIndex: Map<string, number>
  ground: Float32Array          // ground height under each section centre
  setSection(id: string, visual: number[]): void
  setColor(id: string, color: string | null): void   // a layer colour on top of the crop look (null = back to the crop)
}

const BED_MIN_H = 0.05
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color()
const Z = new THREE.Vector3(0, 0, 1)

export function buildFarm(world: WorldConfig, groundAt: (x: number, y: number) => number): FarmScene {
  const group = new THREE.Group()
  group.name = 'farm'

  // bed sections: one instanced box, height and colour driven by field_state
  const n = world.sections.length
  const beds = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), n)
  const weeds = new THREE.InstancedMesh(new THREE.ConeGeometry(0.3, 0.7, 5), new THREE.MeshLambertMaterial({ color: 0xc9ff5a }), n)
  const sectionIndex = new Map<string, number>()
  const ground = new Float32Array(n)
  const override = new Map<string, THREE.Color>()
  const lastVisual = new Map<string, number[]>()
  world.sections.forEach((sec, i) => {
    sectionIndex.set(sec.id, i)
    ground[i] = groundAt(sec.x, sec.y)
    _q.setFromAxisAngle(Z, sec.angle)
    _m.compose(_p.set(sec.x, sec.y, ground[i] + BED_MIN_H / 2), _q, _s.set(sec.length, sec.width, BED_MIN_H))
    beds.setMatrixAt(i, _m)
    beds.setColorAt(i, _c.setRGB(0.46, 0.34, 0.2))
    _m.compose(_p.set(sec.x, sec.y, ground[i] + 0.4), _q, _s.set(0, 0, 0))
    weeds.setMatrixAt(i, _m)
  })
  beds.instanceMatrix.needsUpdate = true
  if (beds.instanceColor) beds.instanceColor.needsUpdate = true
  weeds.instanceMatrix.needsUpdate = true
  beds.name = 'beds'
  group.add(beds, weeds)

  // tracks: flat ribbons (two triangles per leg), one merged geometry per kind
  const byKind = new Map<string, THREE.BufferGeometry[]>()
  for (const t of world.tracks) {
    const geoms = byKind.get(t.kind) ?? []
    for (let k = 0; k + 1 < t.coords.length; k++) {
      const [ax, ay] = t.coords[k], [bx, by] = t.coords[k + 1]
      const len = Math.hypot(bx - ax, by - ay)
      if (len < 0.05) continue
      const g = new THREE.PlaneGeometry(len + Math.min(t.width, 12) * 0.5, Math.min(t.width, 12))
      const mx = (ax + bx) / 2, my = (ay + by) / 2
      g.rotateZ(Math.atan2(by - ay, bx - ax))
      g.translate(mx, my, groundAt(mx, my) + 0.06)
      geoms.push(g)
    }
    byKind.set(t.kind, geoms)
  }
  for (const [kind, geoms] of byKind) {
    if (!geoms.length) continue
    const merged = mergeGeometries(geoms, false)
    geoms.forEach((g) => g.dispose())
    if (!merged) continue
    const mesh = new THREE.Mesh(merged, new THREE.MeshLambertMaterial({ color: kind === 'road' ? '#6f7275' : TRACK_COLOR[kind] ?? TRACK_COLOR.headland, polygonOffset: true, polygonOffsetFactor: -1 }))
    mesh.name = `tracks-${kind}`
    group.add(mesh)
  }

  // hazards: waterlogged spots
  for (const h of world.hazards ?? []) {
    const disc = new THREE.Mesh(new THREE.CircleGeometry(h.r, 20), new THREE.MeshLambertMaterial({ color: 0x3f6f9e, transparent: true, opacity: 0.75 }))
    disc.position.set(h.x, h.y, groundAt(h.x, h.y) + 0.09)
    group.add(disc)
  }

  // yard: pads with a structure per kind
  for (const site of world.infrastructure ?? []) {
    const z = groundAt(site.x, site.y)
    const pad = new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.12), new THREE.MeshLambertMaterial({ color: 0x6b6f72 }))
    pad.position.set(site.x, site.y, z + 0.06)
    pad.name = 'tracks-pad'  // flat: the LiDAR treats it as ground
    group.add(pad)
    const structure = new THREE.Group()                      // primitives now, a low-poly model when one loads
    structure.userData.kind = 'yard'
    structure.position.set(site.x, site.y, z)
    group.add(structure)
    loadModel(site.kind).then((model) => {
      if (!model) return
      structure.children.slice().forEach((o) => { o.visible = false })
      if (site.kind === 'solar_dock') model.position.y = 1.2
      if (site.kind === 'wind_dock') model.position.y = 2.2
      structure.add(model)
    })
    const colour = new THREE.Color(INFRA_COLOR[site.kind] ?? '#9aa3a7')
    if (site.kind === 'solar_dock') {
      const panel = new THREE.Mesh(new THREE.BoxGeometry(3.2, 2.0, 0.08), new THREE.MeshLambertMaterial({ color: 0x1d2b4f }))
      panel.rotation.x = -0.45
      panel.position.set(site.x, site.y + 1.4, z + 1.6)
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 1.6, 8), new THREE.MeshLambertMaterial({ color: colour }))
      mast.rotation.x = Math.PI / 2; mast.position.set(site.x, site.y + 1.4, z + 0.8)
      panel.position.sub(structure.position); mast.position.sub(structure.position)
      structure.add(panel, mast)
    } else if (site.kind === 'wind_dock') {
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.22, 9, 10), new THREE.MeshLambertMaterial({ color: 0xd8dde0 }))
      mast.rotation.x = Math.PI / 2; mast.position.set(site.x, site.y + 2.2, z + 4.5)
      const hub = new THREE.Group(); hub.position.set(site.x, site.y + 2.2 - 0.3, z + 9)
      for (let b = 0; b < 3; b++) {
        const blade = new THREE.Mesh(new THREE.BoxGeometry(0.18, 3.2, 0.05), new THREE.MeshLambertMaterial({ color: 0xeef2f4 }))
        blade.position.y = 1.6
        const arm = new THREE.Group(); arm.add(blade); arm.rotation.x = (b * 2 * Math.PI) / 3
        hub.add(arm)
      }
      hub.userData.spin = true
      mast.position.sub(structure.position); hub.position.sub(structure.position)
      structure.add(mast, hub)
    } else if (site.kind === 'storage') {
      const shed = new THREE.Mesh(new THREE.BoxGeometry(5, 4, 2.6), new THREE.MeshLambertMaterial({ color: colour }))
      shed.position.set(0, 0, 1.3)
      structure.add(shed)
    } else if (site.kind === 'repair_station') {
      const shed = new THREE.Mesh(new THREE.BoxGeometry(4.5, 4, 2.4), new THREE.MeshLambertMaterial({ color: colour }))
      const roof = new THREE.Mesh(new THREE.ConeGeometry(3.4, 1.2, 4), new THREE.MeshLambertMaterial({ color: 0x4a4f54 }))
      roof.rotation.x = Math.PI / 2; roof.rotation.y = Math.PI / 4; roof.position.set(0, 0, 3.0)
      shed.position.set(0, 0, 1.2)
      structure.add(shed, roof)
    }
  }

  const setSection = (id: string, v: number[]) => {
    const i = sectionIndex.get(id)
    if (i === undefined || v.length < 5) return
    lastVisual.set(id, v)
    const sec = world.sections[i]
    const h = Math.max(BED_MIN_H, v[0])
    _q.setFromAxisAngle(Z, sec.angle)
    _m.compose(_p.set(sec.x, sec.y, ground[i] + h / 2), _q, _s.set(sec.length, sec.width, h))
    beds.setMatrixAt(i, _m)
    beds.setColorAt(i, override.get(id) ?? _c.setRGB(v[1], v[2], v[3]))
    const w = v[4] ? 1 : 0
    _m.compose(_p.set(sec.x, sec.y, ground[i] + h + 0.3), _q, _s.set(w, w, w))
    weeds.setMatrixAt(i, _m)
    beds.instanceMatrix.needsUpdate = true
    if (beds.instanceColor) beds.instanceColor.needsUpdate = true
    weeds.instanceMatrix.needsUpdate = true
  }
  const setColor = (id: string, color: string | null) => {
    const i = sectionIndex.get(id)
    if (i === undefined) return
    if (color) override.set(id, new THREE.Color(color)); else override.delete(id)
    const v = lastVisual.get(id)
    beds.setColorAt(i, override.get(id) ?? (v ? _c.setRGB(v[1], v[2], v[3]) : _c.setRGB(0.46, 0.34, 0.2)))
    if (beds.instanceColor) beds.instanceColor.needsUpdate = true
  }
  return { group, beds, weeds, sectionIndex, ground, setSection, setColor }
}

export function disposeObject(root: THREE.Object3D) {
  root.traverse((o) => {
    const m = o as THREE.Mesh
    if (m.geometry) m.geometry.dispose()
    const mat = m.material as THREE.Material | THREE.Material[] | undefined
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose())
    else if (mat) { const t = (mat as THREE.MeshLambertMaterial).map; if (t) t.dispose(); mat.dispose() }
  })
}
