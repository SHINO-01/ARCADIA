/** Static farm meshes for the 3D twin, built from the world config, plus the live bed state.
 * Beds are soil slabs; the crop on each section is a Poly Pizza plant model instanced along the
 * bed and scaled to the canopy height the world model reports (field_state [h, r, g, b, weeds]). */
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { INFRA_COLOR, TRACK_COLOR } from '../lib/types'
import type { WorldConfig } from '../lib/world'
import { hash2, instancedMaterial, loadModel, modelGeometry, type InstanceGeometry } from './models'

export interface FarmScene {
  group: THREE.Group
  beds: THREE.InstancedMesh
  weeds: THREE.InstancedMesh
  sectionIndex: Map<string, number>
  ground: Float32Array          // ground height under each section centre
  setSection(id: string, visual: number[]): void
  setColor(id: string, color: string | null): void   // a layer colour on top of the soil (null = back to soil)
}

const BED_H = 0.12                 // the soil slab
const PLANT_SPACING = 6            // one plant clump every 6 m along the bed
const MAX_PLANTS = 3000            // instances across the farm (iGPU budget)
const PLANT_TRI_BUDGET = 900_000   // triangles for all crop instances together
const CROP_SLOT: Record<string, string> = { maize: 'crop_maize', wheat: 'crop_wheat', soybean: 'crop_soybean', soy: 'crop_soybean', tomato: 'crop_tomato', lettuce: 'crop_lettuce' }
const SOIL = new THREE.Color(0.46, 0.34, 0.2)
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color()
const Z = new THREE.Vector3(0, 0, 1)

interface PlantSet { slot: string; mesh: THREE.InstancedMesh | null; height: number; footprint: number; clump: number; spots: { sec: number; x: number; y: number; yaw: number }[] }

/** A plain green clump used only when the crop's Poly Pizza model is not installed. */
function standInPlant(): InstanceGeometry {
  const g = new THREE.ConeGeometry(0.4, 1, 6).toNonIndexed()
  g.rotateX(Math.PI / 2); g.translate(0, 0, 0.5)
  const n = g.attributes.position.count, col = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) col.set([0.48, 0.78, 0.36], i * 3)
  g.setAttribute('color', new THREE.BufferAttribute(col, 3))
  return { geometry: g, height: 1, footprint: 0.8, tris: n / 3 }
}

export function buildFarm(world: WorldConfig, groundAt: (x: number, y: number) => number): FarmScene {
  const group = new THREE.Group()
  group.name = 'farm'

  // bed sections: one instanced soil slab per section (layer colours paint it)
  const n = world.sections.length
  const beds = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), n)
  const sectionIndex = new Map<string, number>()
  const ground = new Float32Array(n)
  const override = new Map<string, THREE.Color>()
  const lastVisual = new Map<string, number[]>()
  world.sections.forEach((sec, i) => {
    sectionIndex.set(sec.id, i)
    ground[i] = groundAt(sec.x, sec.y)
    _q.setFromAxisAngle(Z, sec.angle)
    _m.compose(_p.set(sec.x, sec.y, ground[i] + BED_H / 2), _q, _s.set(sec.length, sec.width, BED_H))
    beds.setMatrixAt(i, _m)
    beds.setColorAt(i, SOIL)
  })
  beds.instanceMatrix.needsUpdate = true
  if (beds.instanceColor) beds.instanceColor.needsUpdate = true
  beds.name = 'beds'
  group.add(beds)

  // plants: per crop, clumps along each section's long axis; the model arrives asynchronously
  const plants = new Map<string, PlantSet>()
  let total = 0
  for (const sec of world.sections) total += Math.max(1, Math.round(sec.length / PLANT_SPACING))
  const thin = Math.max(1, total / MAX_PLANTS)
  world.sections.forEach((sec, i) => {
    const slot = CROP_SLOT[sec.crop] ?? 'crop_generic'
    const set = plants.get(slot) ?? { slot, mesh: null, height: 1, footprint: 1, clump: 1, spots: [] }
    plants.set(slot, set)
    const k = Math.max(1, Math.round(sec.length / (PLANT_SPACING * thin)))
    const c = Math.cos(sec.angle), s = Math.sin(sec.angle)
    for (let j = 0; j < k; j++) {
      const t = ((j + 0.5) / k - 0.5) * sec.length
      const jitter = hash2(sec.x + j, sec.y) * Math.min(1.5, sec.width * 0.2)
      set.spots.push({ sec: i, x: sec.x + t * c - jitter * s, y: sec.y + t * s + jitter * c, yaw: hash2(j, sec.x) * Math.PI })
    }
  })
  const placePlant = (set: PlantSet, j: number, v: number[] | undefined) => {
    const sp = set.spots[j]
    const sec = world.sections[sp.sec]
    const h = v ? v[0] : 0
    if (h < 0.06) { _s.set(0, 0, 0) } else {
      const sz = h / set.height
      const wide = Math.min(sec.width * 0.85, Math.max(h * 4, 1.6) * set.clump) / set.footprint   // clumps read as a planted row from the air
      _s.set(wide, wide, sz)
    }
    _q.setFromAxisAngle(Z, sp.yaw)
    _m.compose(_p.set(sp.x, sp.y, groundAt(sp.x, sp.y) + BED_H), _q, _s)
    set.mesh!.setMatrixAt(j, _m)
    if (v) {   // keep the model's own greens, tint towards the world model's colour (yellowing, browning)
      const mx = Math.max(v[1], v[2], v[3], 1e-3)
      _c.setRGB(v[1] / mx, v[2] / mx, v[3] / mx).lerp(new THREE.Color(1, 1, 1), 0.45)
    } else _c.set(1, 1, 1)
    set.mesh!.setColorAt(j, _c)
  }
  for (const set of plants.values()) {
    modelGeometry(set.slot).then((loaded) => {
      if (!set.spots.length) return
      if (!loaded) console.warn(`3D twin: no Poly Pizza model for ${set.slot}; run frontend/scripts/fetch_models.mjs (a plain stand-in is used)`)
      const g = loaded ?? standInPlant()
      set.height = g.height; set.footprint = g.footprint
      // triangle budget: a heavier model gets fewer, larger clumps (keeps the whole farm under ~600k tris)
      const keep = Math.max(1, Math.floor(PLANT_TRI_BUDGET / Math.max(1, g.tris)))
      if (set.spots.length > keep) {
        const stride = set.spots.length / keep
        set.spots = Array.from({ length: keep }, (_, i) => set.spots[Math.floor(i * stride)])
        set.clump = Math.min(3, Math.sqrt(stride))   // wider clumps stand in for the thinned ones
      }
      const mesh = new THREE.InstancedMesh(g.geometry, instancedMaterial(), set.spots.length)
      mesh.name = `plants-${set.slot}`
      mesh.userData.kind = 'bed'                                       // the LiDAR reports the bed section
      mesh.userData.sectionOf = (j: number) => set.spots[j]?.sec
      mesh.frustumCulled = false
      set.mesh = mesh
      set.spots.forEach((sp, j) => placePlant(set, j, lastVisual.get(world.sections[sp.sec].id)))
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      group.add(mesh)
    })
  }

  // weeds: one clump per section, shown when the world model flags weeds
  const weeds = new THREE.InstancedMesh(new THREE.ConeGeometry(0.3, 0.7, 5) as THREE.BufferGeometry, new THREE.MeshLambertMaterial({ color: 0xc9ff5a }) as THREE.Material, n)
  weeds.name = 'weeds'; weeds.userData.kind = 'bed'; weeds.userData.sectionOf = (j: number) => j
  let weedH = 0.7
  const placeWeed = (i: number, on: boolean) => {
    const sec = world.sections[i]
    const c = Math.cos(sec.angle), s = Math.sin(sec.angle)
    const t = hash2(sec.y, sec.x) * sec.length * 0.4
    const x = sec.x + t * c, y = sec.y + t * s
    _q.setFromAxisAngle(Z, hash2(sec.x, sec.y * 2) * Math.PI)
    const k = on ? 0.6 / weedH : 0
    _m.compose(_p.set(x, y, groundAt(x, y) + BED_H), _q, _s.set(k, k, k))
    weeds.setMatrixAt(i, _m)
  }
  world.sections.forEach((_, i) => placeWeed(i, false))
  weeds.instanceMatrix.needsUpdate = true
  group.add(weeds)
  modelGeometry('weed').then((g) => {
    if (!g) return
    weeds.geometry.dispose(); weeds.geometry = g.geometry
    ;(weeds.material as THREE.Material).dispose(); weeds.material = instancedMaterial()
    weedH = g.height
    world.sections.forEach((sec, i) => placeWeed(i, !!lastVisual.get(sec.id)?.[4]))
    weeds.instanceMatrix.needsUpdate = true
  })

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

  // yard: a pad with the Poly Pizza structure for its kind (a primitive stand-in only if the model is missing)
  for (const site of world.infrastructure ?? []) {
    const z = groundAt(site.x, site.y)
    const pad = new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.12), new THREE.MeshLambertMaterial({ color: 0x6b6f72 }))
    pad.position.set(site.x, site.y, z + 0.06)
    pad.name = 'tracks-pad'  // flat: the LiDAR treats it as ground
    group.add(pad)
    const structure = new THREE.Group()
    structure.userData.kind = 'yard'; structure.userData.label = site.kind.replace('_', ' ')
    structure.position.set(site.x, site.y, z)
    group.add(structure)
    loadModel(site.kind).then((model) => {
      if (model) {
        if (site.kind === 'solar_dock') model.position.y = 1.2
        if (site.kind === 'wind_dock') model.position.y = 2.2
        structure.add(model)
        return
      }
      const colour = new THREE.Color(INFRA_COLOR[site.kind] ?? '#9aa3a7')
      const block = new THREE.Mesh(new THREE.BoxGeometry(4.5, 4, 2.4), new THREE.MeshLambertMaterial({ color: colour }))
      block.position.z = 1.2
      structure.add(block)
    })
  }

  const setSection = (id: string, v: number[]) => {
    const i = sectionIndex.get(id)
    if (i === undefined || v.length < 5) return
    lastVisual.set(id, v)
    for (const set of plants.values()) {
      if (!set.mesh) continue
      let touched = false
      set.spots.forEach((sp, j) => { if (sp.sec === i) { placePlant(set, j, v); touched = true } })
      if (touched) { set.mesh.instanceMatrix.needsUpdate = true; if (set.mesh.instanceColor) set.mesh.instanceColor.needsUpdate = true }
    }
    placeWeed(i, !!v[4])
    weeds.instanceMatrix.needsUpdate = true
  }
  const setColor = (id: string, color: string | null) => {
    const i = sectionIndex.get(id)
    if (i === undefined) return
    if (color) override.set(id, new THREE.Color(color)); else override.delete(id)
    beds.setColorAt(i, override.get(id) ?? SOIL)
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
