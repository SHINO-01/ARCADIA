/** Static farm meshes for the 3D twin, built from the world config, plus the live bed state.
 *
 * Crops are drawn at two levels of detail so a 16 ha field looks planted from the map camera and
 * real up close within the triangle budget of an integrated GPU:
 *   far   - every section carries continuous canopy ribbons, one per crop row at the crop's real row
 *           spacing, coloured and sized by the canopy height the world model reports in field_state;
 *   near  - sections within LOD_RADIUS of the camera focus also get the Poly Pizza plant model
 *           instanced along those rows at the crop's in-row spacing (thinned to fit PLANT_BUDGET),
 *           each scaled to the canopy height with a little size and hue jitter.
 * Fallow sections (no canopy) are bare tilled soil. */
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
  updateLod(focusX: number, focusY: number, camDist: number): void   // re-pick the detail tiers for the camera
}

/** Real-world agronomy per crop: row spacing, in-row spacing, mature canopy height and width (m). */
const CROPS: Record<string, { row: number; inRow: number; hMature: number; width: number; slot: string }> = {
  maize: { row: 0.75, inRow: 0.3, hMature: 2.4, width: 0.5, slot: 'crop_maize' },
  wheat: { row: 0.25, inRow: 0.25, hMature: 0.9, width: 0.28, slot: 'crop_wheat' },     // a dense stand, not rows
  soybean: { row: 0.75, inRow: 0.3, hMature: 0.9, width: 0.4, slot: 'crop_soybean' },
  soy: { row: 0.75, inRow: 0.3, hMature: 0.9, width: 0.4, slot: 'crop_soybean' },
  tomato: { row: 1.5, inRow: 0.5, hMature: 0.8, width: 0.6, slot: 'crop_tomato' },
  lettuce: { row: 0.45, inRow: 0.3, hMature: 0.25, width: 0.3, slot: 'crop_lettuce' },
}
const GENERIC = { row: 0.75, inRow: 0.4, hMature: 1.0, width: 0.45, slot: 'crop_generic' }
const BED_H = 0.18                  // the tilled soil slab
const LOD_RADIUS = 55               // sections within this of the focus get plant models
const PLANT_BUDGET = 2000           // plant instances on screen at once (iGPU budget)
const MAX_ROWS = 10
const SOIL = new THREE.Color('#6b4f3a'), SOIL_FALLOW = new THREE.Color('#8a6a4a')   // tilled and sown vs ploughed and waiting
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color(), _l = new THREE.Matrix4(), _e = new THREE.Euler()
const LEAF = new THREE.Color('#4a7a30')
const SLAB_DIST = 170               // beyond this camera distance a section is one solid canopy slab (no row moiré)
const PLANT_DIST = 70               // individual plants only when the camera is this close (follow, POV, a zoomed-in map)
const Z = new THREE.Vector3(0, 0, 1)

interface PlantSet { slot: string; geom: InstanceGeometry | null; mesh: THREE.InstancedMesh | null; sections: number[] }

/** A plain green clump used only when the crop's Poly Pizza model is not installed. */
function standInPlant(): InstanceGeometry {
  const g = new THREE.IcosahedronGeometry(0.5, 1).toNonIndexed()
  g.translate(0, 0, 0.5)
  const n = g.attributes.position.count, col = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) col.set([0.31, 0.55, 0.2], i * 3)
  g.setAttribute('color', new THREE.BufferAttribute(col, 3))
  return { geometry: g, height: 1, footprint: 1, tris: n / 3 }
}

export function buildFarm(world: WorldConfig, groundAt: (x: number, y: number) => number): FarmScene {
  const group = new THREE.Group()
  group.name = 'farm'
  const n = world.sections.length
  const sectionIndex = new Map<string, number>()
  const ground = new Float32Array(n)
  const override = new Map<string, THREE.Color>()
  const lastVisual = new Map<string, number[]>()
  const cropOf = (i: number) => CROPS[world.sections[i].crop] ?? GENERIC
  // each section sits on the local ground plane (fitted from its four edge midpoints), so slabs and rows
  // never sink under, or float over, a sloping terrain face
  const frames: THREE.Matrix4[] = world.sections.map((sec, i) => {
    const c = Math.cos(sec.angle), s = Math.sin(sec.angle), L = sec.length / 2, W = sec.width / 2
    const z0 = groundAt(sec.x - c * L, sec.y - s * L), z1 = groundAt(sec.x + c * L, sec.y + s * L)
    const za = groundAt(sec.x + s * W, sec.y - c * W), zb = groundAt(sec.x - s * W, sec.y + c * W)
    const zc = (z0 + z1 + za + zb) / 4
    ground[i] = zc
    const pitch = Math.atan2(z1 - z0, sec.length), roll = Math.atan2(zb - za, sec.width)
    _q.setFromEuler(_e.set(roll, -pitch, sec.angle, 'ZXY'))    // yaw about Z, then tilt along and across
    return new THREE.Matrix4().compose(_p.set(sec.x, sec.y, zc), _q, _s.set(1, 1, 1))
  })
  /** A box in section i's frame: local position, local yaw, local scale -> _m (world). */
  const inFrame = (i: number, px: number, py: number, pz: number, yaw: number, sx: number, sy: number, sz: number) => {
    _q.setFromAxisAngle(Z, yaw)
    _l.compose(_p.set(px, py, pz), _q, _s.set(sx, sy, sz))
    _m.multiplyMatrices(frames[i], _l)
    return _m
  }
  const rowsOf = (i: number) => { const sec = world.sections[i]; return Math.max(1, Math.min(MAX_ROWS, Math.floor(sec.width / cropOf(i).row))) }

  // bed sections: one instanced soil slab per section (layer colours paint it)
  const beds = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), n)
  world.sections.forEach((sec, i) => {
    sectionIndex.set(sec.id, i)
    beds.setMatrixAt(i, inFrame(i, 0, 0, BED_H / 2, 0, sec.length, sec.width, BED_H))
    beds.setColorAt(i, SOIL_FALLOW)
  })
  beds.instanceMatrix.needsUpdate = true
  if (beds.instanceColor) beds.instanceColor.needsUpdate = true
  beds.name = 'beds'
  group.add(beds)

  // far LOD: canopy ribbons, one per row, for every section (a 12-triangle box each)
  let ribbonTotal = 0
  const ribbonStart = new Int32Array(n)
  world.sections.forEach((_, i) => { ribbonStart[i] = ribbonTotal; ribbonTotal += rowsOf(i) })
  const rowGeom = new THREE.CylinderGeometry(1, 1, 1, 7, 1, true)      // a rounded hedge: ellipse section, smooth normals
  rowGeom.rotateZ(Math.PI / 2)                                              // axis along x (the row direction)
  const ribbons = new THREE.InstancedMesh(rowGeom, new THREE.MeshLambertMaterial({ color: 0xffffff }), ribbonTotal)
  ribbons.name = 'canopy'; ribbons.userData.kind = 'bed'
  ribbons.userData.sectionOf = (j: number) => { let lo = 0, hi = n - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ribbonStart[mid] <= j) lo = mid; else hi = mid - 1 } return lo }
  const placeRibbons = (i: number, v: number[] | undefined) => {
    const sec = world.sections[i], crop = cropOf(i), rows = rowsOf(i)
    const h = v ? v[0] : 0
    const growth = Math.min(1, h / crop.hMature)
    const pitch = sec.width / rows
    const w = h < 0.06 ? 0 : Math.min(pitch * 0.95, Math.max(pitch * 0.3, crop.width * (0.5 + 0.7 * growth) * (crop.row < 0.4 ? 1.6 : 1)))   // even a seedling row reads as a line from the air
    for (let r = 0; r < rows; r++) {
      const off = (r + 0.5) * pitch - sec.width / 2
      ribbons.setMatrixAt(ribbonStart[i] + r, inFrame(i, 0, off, BED_H + h * 0.3, 0, sec.length * 0.98, w / 2, Math.max(0.01, h * 0.5)))   // a rounded hedge row
      if (v) { const mx = Math.max(v[1], v[2], v[3], 1e-3); _c.setRGB(v[1] / mx, v[2] / mx, v[3] / mx).multiplyScalar(0.42).lerp(LEAF, 0.5).offsetHSL(hash2(sec.x, r) * 0.015, 0, hash2(r, sec.y) * 0.03) } else _c.copy(LEAF)
      ribbons.setColorAt(ribbonStart[i] + r, _c)
    }
  }
  world.sections.forEach((_, i) => placeRibbons(i, undefined))
  ribbons.instanceMatrix.needsUpdate = true
  if (ribbons.instanceColor) ribbons.instanceColor.needsUpdate = true
  group.add(ribbons)

  // farthest LOD: one flat canopy slab per section, shown instead of the rows when the camera is far
  const slabs = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), n)
  slabs.name = 'canopy-far'; slabs.userData.kind = 'bed'; slabs.userData.sectionOf = (j: number) => j
  const placeSlab = (i: number, v: number[] | undefined) => {
    const sec = world.sections[i], crop = cropOf(i)
    const h = v ? v[0] : 0
    const cover = h < 0.06 ? 0 : Math.min(0.92, 0.35 + 0.6 * Math.min(1, h / crop.hMature))   // canopy cover grows with the crop
    slabs.setMatrixAt(i, inFrame(i, 0, 0, BED_H + h * 0.25, 0, sec.length * 0.98, sec.width * cover, Math.max(0.01, h * 0.5)))
    if (v) { const mx = Math.max(v[1], v[2], v[3], 1e-3); _c.setRGB(v[1] / mx, v[2] / mx, v[3] / mx).multiplyScalar(0.42).lerp(LEAF, 0.5).offsetHSL(hash2(sec.x, sec.y) * 0.012, 0, hash2(sec.y, sec.x) * 0.03) } else _c.copy(LEAF)
    slabs.setColorAt(i, _c)
  }
  world.sections.forEach((_, i) => placeSlab(i, undefined))
  slabs.instanceMatrix.needsUpdate = true
  if (slabs.instanceColor) slabs.instanceColor.needsUpdate = true
  slabs.visible = false
  group.add(slabs)

  // near LOD: plant models on the sections closest to the camera focus
  const plants = new Map<string, PlantSet>()
  world.sections.forEach((_, i) => { const slot = cropOf(i).slot; if (!plants.has(slot)) plants.set(slot, { slot, geom: null, mesh: null, sections: [] }) })
  let lodKey = ''
  const fillPlants = (set: PlantSet) => {
    if (!set.geom || !set.mesh) return
    const mesh = set.mesh, geom = set.geom
    let wanted = 0   // plants at full density; thinned per row when over budget
    for (const i of set.sections) { const sec = world.sections[i]; wanted += rowsOf(i) * Math.max(1, Math.floor(sec.length / cropOf(i).inRow)) }
    const thin = Math.max(1, wanted / PLANT_BUDGET)
    let j = 0
    for (const i of set.sections) {
      const sec = world.sections[i], crop = cropOf(i), rows = rowsOf(i)
      const v = lastVisual.get(sec.id)
      const h = v ? v[0] : 0
      if (h < 0.06) continue
      const c = Math.cos(sec.angle), s = Math.sin(sec.angle)
      const pitch = sec.width / rows, step = crop.inRow * thin
      const count = Math.max(1, Math.floor(sec.length / step))
      const growth = Math.min(1, h / crop.hMature)
      const wide = crop.width * (0.4 + 0.6 * growth) / geom.footprint
      for (let r = 0; r < rows; r++) {
        const off = (r + 0.5) * pitch - sec.width / 2
        for (let k = 0; k < count && j < PLANT_BUDGET; k++) {
          const t = (k + 0.5) * step - sec.length / 2
          const jx = hash2(i * 7 + r, k) * 0.08, jy = hash2(k, i * 3 + r) * 0.08
          const x = sec.x + t * c - off * s + jx, y = sec.y + t * s + off * c + jy
          const hz = h * (0.85 + 0.3 * (hash2(k * 5, r + i) + 1) / 2) / geom.height
          _q.setFromAxisAngle(Z, hash2(k, i) * Math.PI)
          _m.compose(_p.set(x, y, groundAt(x, y) + BED_H), _q, _s.set(wide * (0.9 + 0.2 * hash2(i, k)), wide * (0.9 + 0.2 * hash2(k, i)), hz))
          mesh.setMatrixAt(j, _m)
          if (v) { const mx = Math.max(v[1], v[2], v[3], 1e-3); _c.setRGB(v[1] / mx, v[2] / mx, v[3] / mx).multiplyScalar(0.8).lerp(LEAF, 0.3).offsetHSL(hash2(k, i) * 0.02, 0, hash2(i, k) * 0.05) } else _c.copy(LEAF)   // leafy, close to the row colour
          mesh.setColorAt(j, _c)
          j++
        }
      }
    }
    mesh.count = j
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  }
  for (const set of plants.values()) {
    modelGeometry(set.slot).then((loaded) => {
      if (!loaded) console.warn(`3D twin: no Poly Pizza model for ${set.slot}; run frontend/scripts/fetch_models.mjs (a plain stand-in is used)`)
      set.geom = loaded ?? standInPlant()
      const mesh = new THREE.InstancedMesh(set.geom.geometry, instancedMaterial(), PLANT_BUDGET)
      mesh.name = `plants-${set.slot}`
      mesh.userData.kind = 'bed'
      mesh.userData.sectionOf = () => undefined                           // the LiDAR labels the ribbon/slab instead
      mesh.frustumCulled = false
      mesh.count = 0
      set.mesh = mesh
      group.add(mesh)
      lodKey = ''                                                         // force a refill on the next updateLod
    })
  }
  const updateLod = (fx: number, fy: number, camDist: number) => {
    const far = camDist > SLAB_DIST
    slabs.visible = far; ribbons.visible = !far
    const order = far || camDist > PLANT_DIST ? [] : world.sections.map((sec, i) => ({ i, d: Math.hypot(sec.x - fx, sec.y - fy) })).filter((o) => o.d < LOD_RADIUS).sort((a, b) => a.d - b.d)
    const key = order.map((o) => o.i).join(',')
    if (key === lodKey) return
    lodKey = key
    for (const set of plants.values()) set.sections = []
    for (const o of order) plants.get(cropOf(o.i).slot)!.sections.push(o.i)
    for (const set of plants.values()) fillPlants(set)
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
    const disc = new THREE.Mesh(new THREE.CircleGeometry(h.r, 20), new THREE.MeshLambertMaterial({ color: 0x3e3a36, transparent: true, opacity: 0.45 }))   // wet, darkened soil
    disc.position.set(h.x, h.y, groundAt(h.x, h.y) + 0.09)
    disc.userData.kind = 'ground'
    group.add(disc)
  }

  // yard: a concrete pad with the Poly Pizza structure for its kind (a primitive stand-in only if the model is missing)
  for (const site of world.infrastructure ?? []) {
    const z = groundAt(site.x, site.y)
    const pad = new THREE.Mesh(new THREE.BoxGeometry(7, 7, 0.12), new THREE.MeshLambertMaterial({ color: 0x8e8f8a }))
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
    placeRibbons(i, v)
    ribbons.instanceMatrix.needsUpdate = true
    if (ribbons.instanceColor) ribbons.instanceColor.needsUpdate = true
    placeSlab(i, v)
    slabs.instanceMatrix.needsUpdate = true
    if (slabs.instanceColor) slabs.instanceColor.needsUpdate = true
    if (!override.has(id)) { beds.setColorAt(i, v[0] < 0.06 ? SOIL_FALLOW : SOIL); if (beds.instanceColor) beds.instanceColor.needsUpdate = true }
    placeWeed(i, !!v[4])
    weeds.instanceMatrix.needsUpdate = true
    lodKey = ''   // plants on this section may have changed size: refill on the next updateLod
  }
  const setColor = (id: string, color: string | null) => {
    const i = sectionIndex.get(id)
    if (i === undefined) return
    if (color) override.set(id, new THREE.Color(color)); else override.delete(id)
    const v = lastVisual.get(id)
    beds.setColorAt(i, override.get(id) ?? (v && v[0] >= 0.06 ? SOIL : SOIL_FALLOW))
    if (beds.instanceColor) beds.instanceColor.needsUpdate = true
  }
  return { group, beds, weeds, sectionIndex, ground, setSection, setColor, updateLod }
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
