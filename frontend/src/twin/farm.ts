/** The growing crop of the 3D twin, from the world config and the live bed state.
 *
 * Plants stand at their real spacing. To keep a 16 ha field within the budget of an integrated GPU, the
 * camera decides how each piece of a bed is drawn: five tiers, from single modelled plants a few metres
 * away to closed canopy strips for the whole field from above. Only the beds in view are drawn.
 *
 * A bed section is the unit far away; close to the camera it is split into cells a few metres long, so that
 * only the plants next to the camera carry full detail. The instance data of every unit and tier is computed
 * once and cached: when the camera moves, the visible blocks are copied together, nothing is recomputed. */
import * as THREE from 'three'
import type { WorldConfig } from '../lib/world'
import { cropClump, cropSpec, readVisual, weedPlant, type Phase, type Tier } from './gen/crops'
import type { Ground } from './gen/ground'
import { CROP, FOLIAGE, LAYER } from './gen/materials'
import { hash2, noHit } from './gen/mesh'

export interface FarmScene {
  group: THREE.Group
  beds: THREE.InstancedMesh                                   // invisible boxes over the beds: what the LiDAR hits
  ground: Float32Array                                        // ground height under each section centre
  sectionAt(x: number, y: number): number                     // index of the bed section at a point, or -1
  setSection(id: string, visual: number[]): void
  setColor(id: string, color: string | null): void            // a map layer's colour (null = natural)
  update(camera: THREE.PerspectiveCamera, detail: number): void   // pick what to draw; `detail` scales the tier distances
}

const TIER_DIST = [9, 38, 135, 250]           // metres from the camera where tiers 0-3 end
const CELL = 4.2                              // length of the pieces a near section is split into
const JITTER = [0.08, 0.07, 0.05, 0.025, 0.015]   // plant-to-plant tint by tier: a clump of many plants differs less from the next
const WEEDS = 9                               // weed plants on a flagged section
const WEED_DIST = 170
const SOIL_DRY = new THREE.Color('#75573a'), SOIL_WET = new THREE.Color('#4d3821'), SOIL_POND = new THREE.Color('#3b3a34')
const UNDER_CROP = SOIL_DRY.clone().lerp(SOIL_WET, 0.4)    // tilled soil between the plants (the model no longer reports it once they stand)
type Block = { mats: Float32Array; cols: Float32Array }[]      // per clump variant
interface Bucket { mesh: THREE.InstancedMesh; n: number }

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _e = new THREE.Euler(), _c = new THREE.Color(), _pv = new THREE.Matrix4(), _eye = new THREE.Vector3()

export function buildFarm(world: WorldConfig, groundAt: (x: number, y: number) => number, soil: Ground): FarmScene {
  const group = new THREE.Group()
  group.name = 'farm'
  const S = world.sections, n = S.length
  const index = new Map(S.map((s, i) => [s.id, i]))
  const ground = new Float32Array(S.map((s) => groundAt(s.x, s.y)))
  const cos = S.map((s) => Math.cos(s.angle)), sin = S.map((s) => Math.sin(s.angle))
  const visual: ({ phase: Phase; height: number; tint: THREE.Color } | null)[] = S.map(() => null)
  const weedy = new Uint8Array(n)
  const layer: (THREE.Color | null)[] = S.map(() => null)
  let layered = 0, dirty = true

  // ---- what the LiDAR sees of a bed: one box per section, never drawn
  const beds = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), n)
  beds.name = 'beds'; beds.visible = false; beds.userData.kind = 'bed'
  const placeBox = (i: number) => {
    const s = S[i], h = Math.max(0.12, visual[i]?.height ?? 0)
    beds.setMatrixAt(i, _m.compose(_p.set(s.x, s.y, ground[i] + h / 2), _q.setFromEuler(_e.set(0, 0, s.angle)), _s.set(s.length, s.width, h)))
  }
  S.forEach((_, i) => placeBox(i))
  beds.computeBoundingSphere()
  group.add(beds)

  // ---- instance blocks
  const cache = new Map<string, Block>()
  const ofSection: Set<string>[] = S.map(() => new Set())
  /** The clumps covering metres [a, b] along section i, at a tier. */
  const block = (i: number, cell: number, a: number, b: number, tier: Tier): Block => {
    const key = `${i}:${cell}:${tier}`
    const hit = cache.get(key)
    if (hit) return hit
    const s = S[i], v = visual[i]!, spec = cropSpec(s.crop)
    const strips = Math.max(1, Math.round(s.width / spec.strip)), pitch = s.width / strips
    const count = Math.max(1, Math.round((b - a) / spec.lengths[tier])), step = (b - a) / count
    const variants = tier < 4 ? 3 : 1, lists: { m: number[]; c: number[] }[] = Array.from({ length: variants }, () => ({ m: [], c: [] }))
    for (let r = 0; r < strips; r++) for (let k = 0; k < count; k++) {
      const t = a + (k + 0.5) * step - s.length / 2, off = (r + 0.5) * pitch - s.width / 2
      const x = s.x + t * cos[i] - off * sin[i], y = s.y + t * sin[i] + off * cos[i]
      const h = hash2(x * 1.7, y * 2.3), vi = Math.floor((h * 0.5 + 0.5) * variants) % variants
      const g = cropClump(s.crop, v.phase, tier, vi)
      // on a slope the clump leans along the row, so a long one neither floats nor sinks at its ends
      const z0 = groundAt(x - (cos[i] * step) / 2, y - (sin[i] * step) / 2), z1 = groundAt(x + (cos[i] * step) / 2, y + (sin[i] * step) / 2)
      const turned = hash2(y, x) > 0
      _q.setFromEuler(_e.set(0, turned ? Math.atan2(z1 - z0, step) : -Math.atan2(z1 - z0, step), s.angle + (turned ? Math.PI : 0), 'ZYX'))
      _m.compose(_p.set(x, y, (z0 + z1) / 2), _q, _s.set(step / spec.lengths[tier], pitch / spec.strip, (v.height / g.height) * (1 + 0.07 * hash2(x * 3.1, y))))
      const out = lists[vi]
      for (let e = 0; e < 16; e++) out.m.push(_m.elements[e])
      const L = layer[i]
      if (L) _c.copy(L)
      else { const j = 1 + JITTER[tier] * hash2(y * 5.3, x * 0.9) + 0.05 * Math.sin(x * 0.11) * Math.cos(y * 0.13); _c.copy(v.tint).multiplyScalar(j) }   // plant to plant, and in drifts over the field
      out.c.push(_c.r, _c.g, _c.b)
    }
    const made = lists.map((l) => ({ mats: new Float32Array(l.m), cols: new Float32Array(l.c) }))
    cache.set(key, made); ofSection[i].add(key)
    return made
  }
  const forget = (i: number) => { for (const k of ofSection[i]) cache.delete(k); ofSection[i].clear(); dirty = true }

  // ---- drawing: one instanced mesh per crop, phase, tier and variant, filled with the visible blocks
  const buckets = new Map<string, Bucket>()
  const push = (crop: string, phase: Phase, tier: Tier, blocks: Block) => {
    blocks.forEach((b, vi) => {
      const add = b.mats.length / 16
      if (!add) return
      const key = `${crop}:${phase}:${tier}:${vi}`
      let k = buckets.get(key)
      if (!k || k.n + add > k.mesh.instanceMatrix.count) {
        const mesh = new THREE.InstancedMesh(cropClump(crop, phase, tier, vi).geometry, CROP, Math.max(256, Math.ceil(((k?.n ?? 0) + add) * 1.6)))
        mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(mesh.instanceMatrix.count * 3), 3)
        mesh.name = 'plants'; mesh.frustumCulled = false; mesh.raycast = noHit
        mesh.castShadow = tier === 0; mesh.receiveShadow = tier < 2
        if (k) { (mesh.instanceMatrix.array as Float32Array).set(k.mesh.instanceMatrix.array.subarray(0, k.n * 16)); (mesh.instanceColor.array as Float32Array).set(k.mesh.instanceColor!.array.subarray(0, k.n * 3)); group.remove(k.mesh); k.mesh.dispose() }
        k = { mesh, n: k?.n ?? 0 }
        buckets.set(key, k); group.add(mesh)
      }
      ;(k.mesh.instanceMatrix.array as Float32Array).set(b.mats, k.n * 16)
      ;(k.mesh.instanceColor!.array as Float32Array).set(b.cols, k.n * 3)
      k.n += add
    })
  }

  // ---- weeds: broadleaf plants between the rows of a flagged section
  const weedMeshes = [0, 1].map((v) => { const m = new THREE.InstancedMesh(weedPlant(v), FOLIAGE, Math.max(1, n * WEEDS)); m.name = 'plants'; m.frustumCulled = false; m.raycast = noHit; m.castShadow = true; m.count = 0; group.add(m); return m })

  const frustum = new THREE.Frustum(), sphere = new THREE.Sphere(), seen = new THREE.Vector3(1e9, 0, 0), seenDir = new THREE.Vector3(), dir = new THREE.Vector3()
  let seenDetail = 0, seenFov = 0, seenAspect = 0
  /** Distance from the eye to the rectangle [a, b] x width of section i. */
  const reach = (i: number, a: number, b: number) => {
    const s = S[i], dx = _eye.x - s.x, dy = _eye.y - s.y, u = dx * cos[i] + dy * sin[i] + s.length / 2, w = -dx * sin[i] + dy * cos[i]
    return Math.hypot(Math.max(a - u, 0, u - b), Math.max(Math.abs(w) - s.width / 2, 0), _eye.z - ground[i])
  }
  /** Fill the instance buffers for this view. */
  const update = (camera: THREE.PerspectiveCamera, detail: number) => {
    camera.updateMatrixWorld(); camera.getWorldPosition(_eye); camera.getWorldDirection(dir)
    const slack = Math.max(0.8, (_eye.z - 0) * 0.02)
    if (!dirty && detail === seenDetail && camera.fov === seenFov && camera.aspect === seenAspect && _eye.distanceTo(seen) < slack && dir.dot(seenDir) > 0.9995) return
    dirty = false; seen.copy(_eye); seenDir.copy(dir); seenDetail = detail; seenFov = camera.fov; seenAspect = camera.aspect
    frustum.setFromProjectionMatrix(_pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
    const lim = TIER_DIST.map((d) => d * detail)
    const tierOf = (d: number): Tier => (d < lim[0] ? 0 : d < lim[1] ? 1 : d < lim[2] ? 2 : d < lim[3] ? 3 : 4)
    if (cache.size > 9000) { cache.clear(); ofSection.forEach((k) => k.clear()) }
    for (const b of buckets.values()) b.n = 0
    const inView = (x: number, y: number, z: number, r: number) => frustum.intersectsSphere(sphere.set(_p.set(x, y, z), r + slack * 2 + 1.5))
    const weedN = [0, 0]
    for (let i = 0; i < n; i++) {
      const s = S[i], v = visual[i]
      if (!v && !weedy[i]) continue
      if (!inView(s.x, s.y, ground[i], Math.hypot(s.length, s.width) / 2)) continue
      const d = reach(i, 0, s.length)
      if (v) {
        const t = tierOf(d)
        if (t >= 2) push(s.crop, v.phase, t, block(i, -1, 0, s.length, t))
        else {
          const cells = Math.max(1, Math.round(s.length / CELL)), len = s.length / cells
          for (let c = 0; c < cells; c++) {
            const m = (c + 0.5) * len - s.length / 2
            if (!inView(s.x + m * cos[i], s.y + m * sin[i], ground[i], Math.hypot(len, s.width) / 2)) continue
            const ct = Math.min(2, tierOf(reach(i, c * len, (c + 1) * len))) as Tier
            push(s.crop, v.phase, ct, block(i, c, c * len, (c + 1) * len, ct))
          }
        }
      }
      if (weedy[i] && d < WEED_DIST) for (let k = 0; k < WEEDS; k++) {
        const u = hash2(i * 3 + k, k * 7.7) * s.length * 0.48, w = hash2(k * 1.3, i + k * 5.1) * s.width * 0.46, vi = k % 2
        const x = s.x + u * cos[i] - w * sin[i], y = s.y + u * sin[i] + w * cos[i], size = (0.95 + 0.35 * hash2(k, i)) * Math.max(1, Math.min(1.8, (v?.height ?? 0) * 1.1 + 0.4))
        weedMeshes[vi].setMatrixAt(weedN[vi]++, _m.compose(_p.set(x, y, groundAt(x, y)), _q.setFromEuler(_e.set(0, 0, k * 2.4)), _s.set(size, size, size)))
      }
    }
    for (const b of buckets.values()) {
      const im = b.mesh.instanceMatrix, ic = b.mesh.instanceColor!
      b.mesh.count = b.n; b.mesh.visible = b.n > 0
      if (!b.n) continue
      im.clearUpdateRanges(); im.addUpdateRange(0, b.n * 16); im.needsUpdate = true
      ic.clearUpdateRanges(); ic.addUpdateRange(0, b.n * 3); ic.needsUpdate = true
    }
    weedMeshes.forEach((m, k) => { m.count = weedN[k]; m.visible = weedN[k] > 0; m.instanceMatrix.needsUpdate = true })
  }

  const setSection = (id: string, v: number[]) => {
    const i = index.get(id)
    if (i === undefined || v.length < 5) return
    const tint = new THREE.Color(), look = readVisual(S[i].crop, v, tint), old = visual[i]
    if (look && !old) soil.setBed(i, UNDER_CROP, 0.4)
    if (!look) {                                        // bare: the model reports the soil itself, darker when moist and bluish under standing water
      const wet = THREE.MathUtils.clamp((0.46 - v[1]) / 0.16, 0, 1), pond = v[3] > v[1]
      soil.setBed(i, pond ? SOIL_POND : _c.lerpColors(SOIL_DRY, SOIL_WET, wet), pond ? 1 : wet)
    }
    if (weedy[i] !== (v[4] ? 1 : 0)) { weedy[i] = v[4] ? 1 : 0; dirty = true }
    if (look && old && look.phase === old.phase && Math.abs(look.height - old.height) < 0.015 && Math.abs(tint.r - old.tint.r) + Math.abs(tint.g - old.tint.g) + Math.abs(tint.b - old.tint.b) < 0.03) return
    if (!look && !old) return
    visual[i] = look && { ...look, tint }
    placeBox(i); beds.instanceMatrix.needsUpdate = true
    forget(i)
  }
  const setColor = (id: string, color: string | null) => {
    const i = index.get(id)
    if (i === undefined || (!color && !layer[i])) return
    const next = color ? new THREE.Color(color) : null
    if (next && layer[i]?.equals(next)) return
    layered += (next ? 1 : 0) - (layer[i] ? 1 : 0)
    layer[i] = next; soil.setLayer(i, next)
    LAYER.value = layered > 0 ? 1 : 0
    forget(i)
  }
  const sectionAt = (x: number, y: number) => {
    for (let i = 0; i < n; i++) {
      const dx = x - S[i].x, dy = y - S[i].y
      if (Math.abs(dx * cos[i] + dy * sin[i]) <= S[i].length / 2 && Math.abs(-dx * sin[i] + dy * cos[i]) <= S[i].width / 2) return i
    }
    return -1
  }
  LAYER.value = 0
  return { group, beds, ground, sectionAt, setSection, setColor, update }
}

/** Free a scene's GPU memory. Generated geometry and materials marked `shared` stay on the chip for the other users in the
 * scene, except when the renderer itself goes (`all`): the next one uploads them again from the arrays, which are kept. */
export function disposeObject(root: THREE.Object3D, all = false) {
  root.traverse((o) => {
    const m = o as THREE.Mesh
    if (m.geometry && (all || !m.geometry.userData.shared)) m.geometry.dispose()
    if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose()
    for (const mat of Array.isArray(m.material) ? m.material : m.material ? [m.material] : []) {
      if (mat.userData.shared) { if (all) mat.dispose(); continue }
      ;(mat as THREE.MeshBasicMaterial).map?.dispose()
      mat.dispose()
    }
  })
}
