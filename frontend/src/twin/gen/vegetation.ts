/** Trees, hedges and grass of the 3D twin, grown in code.
 *
 * A tree is a set of leaf clusters ("puffs") scattered through the crown outline of its species, joined to the
 * trunk by branches that take the shortest way there, thicker where they carry more. Every puff is a few big dark
 * shingles inside a shell of small leaves, so the crown has depth and the sky shows between the puffs. The mid
 * tier has the same puffs with fewer, larger leaves and the far tier a few merged ones, so a tree keeps its shape
 * when its tier changes.
 *
 * Grass is a fixed world grid of tufts: only the cells around the camera focus are drawn, and a cell always
 * holds the same tuft, so nothing swims when the camera moves. */
import * as THREE from 'three'
import { FOLIAGE } from './materials'
import { hash2, Mesher, noHit, rng, type Rng, type V3 } from './mesh'

export type Species = 'oak' | 'poplar' | 'eucalyptus' | 'almond' | 'bush'
export interface TreeSpot { x: number; y: number; z: number; h: number; yaw: number; species?: Species }
export interface Planting { group: THREE.Group; update(eye: THREE.Vector3): void }

type Ring = [number, number][]
type Ground = (x: number, y: number) => number
type Lin = [number, number, number]
const lin = (hex: string): Lin => { const c = new THREE.Color(hex); return [c.r, c.g, c.b] }
const TAU = Math.PI * 2, UP = new THREE.Vector3(0, 0, 1)

// ---------------------------------------------------------------------------------------------- tree shapes

interface Shape {
  /** height the model is grown at (m); instances scale from it */ h: number
  /** crown from `base` to the top, `spread` = widest radius (m), `outline(u)` = radius fraction at crown height u */
  base: number; spread: number; outline: (u: number) => number; /** depth relative to width */ squash?: number
  /** clusters: how many, their radius (m), and how tall they are relative to their width */ puffs: number; puff: [number, number]; tall: number
  /** the trunk splits at `fork` and its leader runs on to `leader` (m) */ fork: number; leader: number; stems: number
  girth: number; lean: number
  /** leaf length and width (m), and how far leaves hang (-1 upright .. 1 drooping) */ leaf: [number, number]; droop: number
  bark: string; greens: string[]; /** share of the budget for the near tier */ leaves: number
  /** blossom or berries on some leaves */ accent?: [string, number]
}
const SHAPES: Record<Species, Shape> = {
  oak: { h: 10, base: 2.5, spread: 4.6, outline: (u) => Math.sin(Math.PI * Math.min(1, 0.2 + u * 0.8)) ** 0.6, puffs: 54, puff: [0.65, 1.4], tall: 0.8, fork: 2, leader: 6, stems: 1, girth: 0.34, lean: 0.35,
    leaf: [0.31, 0.19], droop: 0.1, bark: '#a8977e', greens: ['#6a8a42', '#779650', '#5e7e3a', '#889f52', '#6f8e47'], leaves: 3000 },
  poplar: { h: 16, base: 1.2, spread: 1.5, outline: (u) => Math.min(1, 0.5 + u * 2) * (1 - u) ** 0.6, puffs: 52, puff: [0.36, 0.68], tall: 2.1, fork: 1.4, leader: 14, stems: 1, girth: 0.26, lean: 0.12,
    leaf: [0.3, 0.15], droop: -0.8, bark: '#9a8f7c', greens: ['#6f9246', '#7ea04f', '#61863e', '#8ea758'], leaves: 3080 },
  eucalyptus: { h: 16, base: 5, spread: 4.1, outline: (u) => Math.sin(Math.PI * (0.16 + u * 0.8)) ** 0.7, puffs: 42, puff: [0.7, 1.75], tall: 0.7, fork: 4.4, leader: 12, stems: 1, girth: 0.32, lean: 0.8,
    leaf: [0.62, 0.15], droop: 0.8, bark: '#cfc2ae', greens: ['#8c9c7e', '#9aa98a', '#7c8f70', '#a8b292', '#8f9f74'], leaves: 3300 },
  almond: { h: 5, base: 1.3, spread: 2.3, outline: (u) => Math.sin(Math.PI * Math.min(1, 0.22 + u * 0.72)) ** 0.7, puffs: 40, puff: [0.32, 0.7], tall: 0.85, fork: 0.9, leader: 1.5, stems: 1, girth: 0.13, lean: 0.12,
    leaf: [0.19, 0.09], droop: 0.25, bark: '#8f7d6b', greens: ['#6f8f46', '#7c9c4e', '#62823c', '#8aa257'], leaves: 3350 },
  bush: { h: 2.6, base: -0.2, spread: 2.15, squash: 0.66, outline: (u) => Math.sin(Math.PI * Math.min(1, 0.36 + u * 0.56)) ** 0.5, puffs: 26, puff: [0.46, 0.76], tall: 0.9, fork: 0.1, leader: 0.5, stems: 5, girth: 0.05, lean: 0.1,
    leaf: [0.15, 0.082], droop: -0.1, bark: '#7c7360', greens: ['#64843f', '#718f48', '#58783a', '#83994f', '#6a8844'], leaves: 3700, accent: ['#c0452e', 0.012] },
}

interface Puff { x: number; y: number; z: number; r: number }
interface Limb { p: THREE.Vector3; parent: number; load: number; sway: number }

/** Scatter clusters through the crown, each as far from the others as it can get, mostly near the outside. */
function growPuffs(s: Shape, r: Rng): Puff[] {
  const out: Puff[] = [], ph = r.next() * TAU, ph2 = r.next() * TAU, top = s.h - s.puff[0] * s.tall
  for (let i = 0; i < s.puffs; i++) {
    let best: Puff | null = null, bestD = -1
    for (let k = 0; k < 7; k++) {
      const u = i === 0 ? 1 : r.next(), a = r.next() * TAU, lobes = 1 + 0.16 * Math.sin(2 * a + ph) + 0.12 * Math.sin(3 * a + ph2 + u * 4)
      const R = Math.max(0, s.spread * s.outline(u) * lobes - s.puff[0] * 0.8) * Math.sqrt(r.range(0.12, 1)), size = r.range(...s.puff) * (0.55 + 0.45 * s.outline(u))
      const p = { x: R * Math.cos(a), y: R * Math.sin(a) * (s.squash ?? 1), z: s.base + size * s.tall + (top - s.base - size * s.tall) * u, r: size }
      const d = out.reduce((m, q) => Math.min(m, Math.hypot(p.x - q.x, p.y - q.y, (p.z - q.z) / s.tall) / (p.r + q.r)), 9)
      if (d > bestD) { bestD = d; best = p }
    }
    out.push(best!)
  }
  return out
}

/** Merge clusters into `n` larger ones for the distance tiers. */
function mergePuffs(puffs: Puff[], n: number, tall: number, swell = 1): Puff[] {
  if (puffs.length <= n) return puffs
  const seeds = [puffs[0]], gap = (a: Puff, b: Puff) => Math.hypot(a.x - b.x, a.y - b.y, (a.z - b.z) / tall)
  while (seeds.length < n) seeds.push(puffs.reduce((far, p) => (Math.min(...seeds.map((q) => gap(p, q))) > Math.min(...seeds.map((q) => gap(far, q))) ? p : far)))
  return seeds.map((q) => {
    const own = puffs.filter((p) => seeds.every((o) => gap(p, q) <= gap(p, o))), k = 1 / own.length
    const c = own.reduce((a, p) => ({ x: a.x + p.x * k, y: a.y + p.y * k, z: a.z + p.z * k, r: 0 }), { x: 0, y: 0, z: 0, r: 0 })
    c.r = own.reduce((a, p) => a + (gap(p, c) * 0.62 + p.r) * k * swell, 0)
    return c
  })
}

/** Trunk and branches: every cluster joins the nearest limb that is already there, preferring to grow upwards. */
function growWood(m: Mesher, s: Shape, puffs: Puff[], r: Rng, sides: number, minLoad: number) {
  m.color(s.bark)
  for (let stem = 0; stem < s.stems; stem++) {
    const a = (stem / s.stems) * TAU + r.next(), foot = s.stems > 1 ? s.spread * 0.12 : 0, out = s.stems > 1 ? s.spread * 0.3 : s.lean
    const limbs: Limb[] = [], n = sides > 5 ? 7 : 3
    for (let i = 0; i <= n; i++) {
      const t = i / n, w = s.stems > 1 ? 0 : s.lean * 0.3 * Math.sin(t * 5 + a)
      limbs.push({ p: new THREE.Vector3(Math.cos(a) * (foot + out * t * t) - Math.sin(a) * w, Math.sin(a) * (foot + out * t * t) + Math.cos(a) * w, -0.08 + t * (s.leader + 0.08)), parent: i - 1, load: 0, sway: 0.1 * t * t })
    }
    const own = puffs.filter((p) => s.stems === 1 || Math.floor((((Math.atan2(p.y, p.x) - a + TAU * 2) % TAU) / TAU) * s.stems + 0.5) % s.stems === 0)
    for (const q of own.sort((p, o) => Math.hypot(p.x, p.y, p.z - s.fork) - Math.hypot(o.x, o.y, o.z - s.fork))) {
      const p = new THREE.Vector3(q.x, q.y, q.z)
      let best = n, cost = Infinity
      limbs.forEach((l, i) => { if (i <= n && l.p.z < s.fork * 0.7) return; const c = l.p.distanceTo(p) + Math.max(0, l.p.z - p.z + 0.7 * Math.hypot(l.p.x - p.x, l.p.y - p.y)) * 1.8; if (c < cost) { cost = c; best = i } })
      limbs.push({ p, parent: best, load: 1, sway: 0.16 + 0.12 * (q.z / s.h) })
    }
    for (let i = limbs.length - 1; i > 0; i--) limbs[limbs[i].parent].load += limbs[i].load
    const total = Math.max(1, limbs[0].load), girth = (load: number) => s.girth * Math.max(0.09, (load / total) ** 0.55)
    const trunk = limbs.slice(0, n + 1), radius = (t: number) => { const f = t * n, i = Math.min(n - 1, Math.floor(f)), a0 = girth(trunk[i].load), a1 = girth(trunk[i + 1].load); return (a0 + (a1 - a0) * (f - i)) * (1 - 0.25 * t) * (1 + 0.45 * Math.exp((-t * s.leader) / (s.girth * 1.6))) }
    m.tube(trunk.map((l): V3 => [l.p.x, l.p.y, l.p.z]), radius, sides, { cap: false, sway: (t) => 0.1 * t * t })
    for (const l of limbs.slice(n + 1)) {
      if (l.load < minLoad) continue
      const from = limbs[l.parent], a0 = from.p, d = l.p.clone().sub(a0), bow = d.length() * 0.14, k = sides < 5 ? 1 : sides > 5 && l.load > 1 ? 3 : 2
      const path = Array.from({ length: k + 1 }, (_, i): V3 => { const t = i / k, b = Math.sin(Math.PI * t) * bow; return [a0.x + d.x * t + (d.y / (bow * 9 + 0.1)) * b * 0.5, a0.y + d.y * t - (d.x / (bow * 9 + 0.1)) * b * 0.5, a0.z + d.z * t + b * 0.5] })
      const r0 = Math.min(girth(from.load), girth(l.load) * 1.35), r1 = girth(l.load) * 0.7
      m.tube(path, (t) => r0 + (r1 - r0) * t, Math.min(sides, l.load > 3 ? 6 : l.load > 1 ? 4 : 3), { cap: false, sway: (t) => from.sway + (l.sway - from.sway) * t })
    }
  }
}

interface Foliage {
  /** leaves in the whole crown, their size relative to the species' leaf, and how wide they are for their length */ leaves: number; size: number; wide?: number
  /** two triangles folded along the midrib instead of one */ folded?: boolean
  /** how much single leaves differ in tone and tilt: distant ones stand for a whole spray and differ less */ rough: number
  /** leaves reach this far round the under side of a cluster (cosine, -1 all round) */ under: number
  /** dark shingles per cluster, their size relative to it */ fill: number; fillSize: number; fillShade: number
}
/** The foliage. Each cluster gets `fill` dark shingles lying on an inner sphere, which stop the eye without ever
 * showing a smooth ball, and its share of the leaves over them. Leaves that would end up inside another cluster are
 * left out, and those in the creases between clusters are dark: that is what makes the crown read as a mass. */
function growLeaves(m: Mesher, s: Shape, puffs: Puff[], r: Rng, o: Foliage) {
  const greens = s.greens.map(lin), accent = s.accent && lin(s.accent[0]), mid = s.base + (s.h - s.base) * 0.45
  const d = new THREE.Vector3(), c = new THREE.Vector3(), ax = new THREE.Vector3(), sd = new THREE.Vector3(), n = new THREE.Vector3(), out = new THREE.Vector3(), v = new THREE.Vector3()
  const onPuff = (p: Puff, a: number, cz: number, k: number) => { const ch = Math.sqrt(1 - cz * cz); d.set(ch * Math.cos(a), ch * Math.sin(a), cz); c.set(p.x + d.x * k, p.y + d.y * k, p.z + d.z * k * s.tall) }
  /** How far `c` is from the nearest other cluster, in its radii: below 1 it is inside. */
  const free = (own: Puff) => { let best = 9; for (const q of puffs) if (q !== own) { const x = c.x - q.x, y = c.y - q.y, z = (c.z - q.z) / s.tall; best = Math.min(best, (x * x + y * y + z * z) / (q.r * q.r)) } return Math.sqrt(best) }
  // dark deep inside, under the crown and at its foot, bright at the sunny top
  const light = () => THREE.MathUtils.clamp(0.3 + 0.32 * Math.hypot(c.x / s.spread, c.y / (s.spread * (s.squash ?? 1)), (c.z - mid) / (s.h - mid)) + 0.42 * ((c.z - s.base) / (s.h - s.base)), 0.44, 1.05)
  /** One leaf at `c`, facing roughly `d`, pointing along `ax`: `L` long, `W` wide, drawn out upwards by `tall`. */
  const blade = (L: number, W: number, g: Lin, shade: number, sway: number, tall = 1) => {
    sd.crossVectors(ax, n).normalize(); out.set(c.x, c.y, (c.z - mid) * 0.8).normalize()
    const own = 0.32 * o.rough
    const at = (l: number, w: number, up: number, k: number, sw: number) => {
      v.copy(d).multiplyScalar(0.7).addScaledVector(out, 0.7).addScaledVector(UP, 0.5).addScaledVector(n, own).addScaledVector(sd, -w * own)
      return m.vert([c.x + (ax.x * l * L + sd.x * w * W + n.x * up * W), c.y + (ax.y * l * L + sd.y * w * W + n.y * up * W), Math.max(0.03, c.z + (ax.z * l * L + sd.z * w * W + n.z * up * W) * tall)], [v.x, v.y, v.z], [g[0] * shade * k, g[1] * shade * k, g[2] * shade * k], sw)
    }
    const tip = Math.min(0.5, sway + 0.18)
    if (!o.folded) { m.tri(at(-0.4, -0.5, 0, 0.9, sway), at(-0.4, 0.5, 0, 0.9, sway), at(0.6, 0, 0, 1.1, tip)); return }
    const foot = at(-0.5, 0, 0, 0.84, sway), end = at(0.5, 0, -0.1, 1.12, tip)
    m.tri(foot, at(-0.08, 0.5, 0.2, 1, sway), end).tri(foot, end, at(-0.08, -0.5, 0.2, 1, sway))
  }
  // every cluster gets leaves for the part of it that shows
  const shows = puffs.map((p) => { let k = 0; for (let i = 0; i < 40; i++) { onPuff(p, i * 2.4, 0.97 - i * 0.045, p.r * 0.85); if (free(p) > 0.8) k++ } return k / 40 })
  const area = puffs.reduce((a, p, i) => a + p.r * p.r * shows[i], 0)
  for (const p of puffs) {
    const tone = r.pick(greens), sway = 0.16 + 0.12 * (p.z / s.h), turn = r.next() * TAU
    for (let i = 0; i < o.fill; i++) {
      const cz = 1 - (2 * (i + 0.5)) / o.fill
      onPuff(p, turn + i * 2.4, cz, p.r * 0.45)
      n.copy(d); ax.set(r.range(-1, 1), r.range(-1, 1), r.range(-1, 1)).cross(n).normalize()
      blade(p.r * o.fillSize, p.r * o.fillSize, tone, o.fillShade * light() * (0.8 + 0.2 * cz), sway, s.tall)
    }
    const count = Math.round((o.leaves * p.r * p.r) / area)
    for (let i = 0; i < count; i++) {
      const a = turn + i * 2.4 + r.range(-0.3, 0.3), cz = 1 - ((1 - o.under) * (i + r.next())) / count, deep = r.next()
      onPuff(p, a, cz, p.r * (0.62 + 0.46 * deep) * (1 + 0.2 * Math.sin(3 * a + turn * 7 + cz * 4)))
      const gap = free(p)
      if (gap < 0.8) continue
      // leaves lie on the cluster like loose shingles, each tilted its own way, hanging or standing as the species does
      n.set(d.x + r.range(-0.7, 0.7), d.y + r.range(-0.7, 0.7), d.z + r.range(-0.5, 0.9)).normalize()
      ax.set(r.range(-1, 1) + d.x * 0.5, r.range(-1, 1) + d.y * 0.5, r.range(-1, 1) - s.droop * 2.2).addScaledVector(n, -n.dot(ax)).normalize()
      const other = r.pick(greens), mix = r.next() < 0.35 ? o.rough : 0, g: Lin = [tone[0] + (other[0] - tone[0]) * mix, tone[1] + (other[1] - tone[1]) * mix, tone[2] + (other[2] - tone[2]) * mix]
      const berry = accent && o.folded && r.next() < s.accent![1], size = o.size * r.range(0.7, 1.25), crease = 0.62 + 0.38 * THREE.MathUtils.smoothstep(gap, 0.8, 1.35)
      const shade = light() * crease * (0.8 + 0.2 * cz) * (1.06 - 0.42 * (0.5 + 0.5 * o.rough) * (1 - deep)) * (1.1 + o.rough * r.range(-0.24, 0.24))
      blade(s.leaf[0] * size * (berry ? 0.5 : 1), s.leaf[1] * size * (berry ? 0.6 : o.wide ?? 1), berry ? accent : g, shade, sway)
    }
  }
}

const TIERS = 3, VARIANTS = 3
const grown = new Map<string, THREE.BufferGeometry>()
/** The geometry of one species, variant and tier (0 near, 1 mid, 2 far), grown on first use. */
function treeGeometry(species: Species, variant: number, tier: number): THREE.BufferGeometry {
  const key = `${species}/${variant}/${tier}`, had = grown.get(key)
  if (had) return had
  const s = SHAPES[species], seed = Object.keys(SHAPES).indexOf(species) * 17 + variant * 5 + 3, puffs = growPuffs(s, rng(seed)), r = rng(seed + 100), m = new Mesher()
  const bush = species === 'bush'
  if (tier === 0) {
    growWood(m, s, puffs, r, bush ? 5 : 9, 0)
    growLeaves(m, s, puffs, r, { leaves: s.leaves, size: 1.12, folded: true, rough: 1, under: -0.85, fill: 14, fillSize: 0.95, fillShade: 0.5 })
  } else if (tier === 1) {
    growWood(m, s, puffs, r, bush ? 3 : 4, bush ? 9 : 4)
    growLeaves(m, s, puffs, r, { leaves: bush ? 655 : 1300, size: bush ? 1.7 : 1.8, wide: bush ? 1.55 : 1.3, rough: 0.3, under: -0.5, fill: 5, fillSize: 1.35, fillShade: 0.6 })
  } else {
    const few = mergePuffs(puffs, bush ? 8 : 11, s.tall, species === 'poplar' ? 1.25 : 1.05)
    if (!bush) m.color(s.bark).tube([[0, 0, -0.1], [0, 0, Math.max(s.base + 1, s.leader)]], (t) => s.girth * (1 - 0.7 * t), 3, { cap: false })
    growLeaves(m, s, few, r, { leaves: bush ? 175 : 150, size: 3.6, wide: 1.4, rough: 0.3, under: -0.5, fill: 5, fillSize: 1.35, fillShade: 0.65 })
  }
  const g = m.build()
  grown.set(key, g)
  return g
}

// ------------------------------------------------------------------------------------------------ planting

const TIER_AT = [45, 120], SHRUB_AT = [28, 110], TIER_SLACK = 2.5      // metres; the slack keeps a tree at the limit from flickering between tiers

/** Send the instances in use to the GPU, not the whole buffer. */
function upload(mesh: THREE.InstancedMesh) {
  for (const a of [mesh.instanceMatrix, mesh.instanceColor!]) { a.clearUpdateRanges(); a.addUpdateRange(0, mesh.count * a.itemSize); a.needsUpdate = true }
}

/** Draw trees: one InstancedMesh per species, variant and tier, plus undrawn boxes for the LiDAR and picking. */
export function plantTrees(spots: TreeSpot[]): Planting {
  const group = new THREE.Group(), n = spots.length
  group.name = 'trees'
  if (!n) return { group, update: () => {} }
  const mats = new Float32Array(n * 16), cols = new Float32Array(n * 3), kind = new Uint8Array(n), tierOf = new Uint8Array(n).fill(TIERS - 1)
  const species = Object.keys(SHAPES) as Species[], m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), v = new THREE.Vector3(), counts = new Map<number, number>()
  const box = (i: number) => { const t = spots[i], w = Math.max(SHAPES[t.species ?? 'oak'].spread / SHAPES[t.species ?? 'oak'].h, 0.12) * t.h * 0.85; return new THREE.Box3(new THREE.Vector3(t.x - w, t.y - w, t.z), new THREE.Vector3(t.x + w, t.y + w, t.z + t.h)) }
  const proxy = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), n)
  proxy.name = 'trees'; proxy.visible = false; proxy.frustumCulled = false
  proxy.userData.kind = 'tree'; proxy.userData.instanceLabel = (i: number) => `tree ${spots[i].h.toFixed(0)} m`; proxy.userData.instanceBox = box
  spots.forEach((t, i) => {
    const sp = species.indexOf(t.species ?? 'oak'), a = hash2(t.x, t.y), b = hash2(t.y * 1.7, t.x), k = t.h / SHAPES[species[sp]].h
    kind[i] = sp * VARIANTS + Math.min(VARIANTS - 1, Math.floor((b * 0.5 + 0.5) * VARIANTS)); counts.set(kind[i], (counts.get(kind[i]) ?? 0) + 1)
    m4.compose(p.set(t.x, t.y, t.z), q.setFromAxisAngle(UP, t.yaw), v.set(k * (1 + 0.1 * a), k * (1 + 0.1 * b), k)).toArray(mats, i * 16)
    const shrub = t.species === 'bush', lum = 1 + (shrub ? 0.2 : 0.13) * a, warm = (shrub ? 0.15 : 0.09) * hash2(t.x * 2.3, t.y)     // each a little lighter, darker, yellower or bluer; a hedge is a mix of shrubs
    cols[i * 3] = lum * (1 + warm); cols[i * 3 + 1] = lum; cols[i * 3 + 2] = lum * (1 - warm)
    const bb = box(i); proxy.setMatrixAt(i, m4.compose(bb.getCenter(p), q.identity(), bb.getSize(v)))
  })
  group.add(proxy)

  // meshes are made when a tier is first needed: a wood that is never approached costs only its far tier
  const meshes: (THREE.InstancedMesh | undefined)[] = [], dirty = new Set<number>()
  const meshFor = (id: number) => meshes[id] ??= ((): THREE.InstancedMesh => {
    const kd = Math.floor(id / TIERS), tier = id % TIERS, mesh = new THREE.InstancedMesh(treeGeometry(species[Math.floor(kd / VARIANTS)], kd % VARIANTS, tier), FOLIAGE, counts.get(kd)!)
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(counts.get(kd)! * 3), 3)
    mesh.name = `trees-${species[Math.floor(kd / VARIANTS)]}-${tier}`; mesh.raycast = noHit; mesh.frustumCulled = false
    mesh.castShadow = tier < 2; mesh.receiveShadow = tier < 2
    group.add(mesh)
    return mesh
  })()
  const refill = () => {
    const at = new Map<number, number>([...dirty].map((id) => [id, 0]))
    for (let i = 0; i < n; i++) {
      const id = kind[i] * TIERS + tierOf[i], k = at.get(id)
      if (k === undefined) continue
      const mesh = meshFor(id)
      mesh.instanceMatrix.array.set(mats.subarray(i * 16, i * 16 + 16), k * 16); mesh.instanceColor!.array.set(cols.subarray(i * 3, i * 3 + 3), k * 3)
      at.set(id, k + 1)
    }
    for (const [id, k] of at) {
      const mesh = meshes[id]
      if (!mesh) continue
      mesh.count = k; mesh.visible = k > 0
      upload(mesh); mesh.boundingBox = mesh.boundingSphere = null
    }
    dirty.clear()
  }
  for (const k of counts.keys()) dirty.add(k * TIERS + TIERS - 1)
  refill()
  return {
    group,
    update(eye) {
      for (let i = 0; i < n; i++) {
        const t = spots[i], d = Math.hypot(eye.x - t.x, eye.y - t.y, eye.z - THREE.MathUtils.clamp(eye.z, t.z, t.z + t.h)), was = tierOf[i], limit = t.species === 'bush' ? SHRUB_AT : TIER_AT, size = THREE.MathUtils.clamp(t.h / SHAPES[t.species ?? 'oak'].h, 0.6, 1)
        let tier = 0
        while (tier < TIERS - 1 && d > limit[tier] * (tier ? 1 : size) + (was > tier ? -TIER_SLACK : TIER_SLACK)) tier++
        if (tier !== was) { tierOf[i] = tier; dirty.add(kind[i] * TIERS + was).add(kind[i] * TIERS + tier) }
      }
      if (dirty.size) refill()
    },
  }
}

// ------------------------------------------------------------------------------------- where hedges and woods grow

function inside(ring: Ring, x: number, y: number): boolean {
  let hit = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j]
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit
  }
  return hit
}
function edgeDistance(ring: Ring, x: number, y: number): number {
  let best = Infinity
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % ring.length], dx = bx - ax, dy = by - ay
    const t = THREE.MathUtils.clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1)
    best = Math.min(best, Math.hypot(ax + dx * t - x, ay + dy * t - y))
  }
  return best
}
/** The ring without its closing point and without repeated points. */
const openRing = (ring: Ring): Ring => ring.filter((p, i) => { const q = ring[(i + 1) % ring.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.05 })
/** Smooth 1-D noise in [-1, 1]. */
const wave = (t: number, seed: number) => { const i = Math.floor(t), f = t - i, s = f * f * (3 - 2 * f); return hash2(i, seed) * (1 - s) + hash2(i + 1, seed) * s }

/** A farm hedgerow outside the field: a continuous line of shrubs with a taller tree every 12-25 m. */
export function hedgeSpots(ring: [number, number][], groundAt: Ground, keepClear: (x: number, y: number) => boolean): TreeSpot[] {
  const R = openRing(ring), n = R.length, spots: TreeSpot[] = []
  if (n < 3) return spots
  // the outward normal of every edge: the side whose neighbourhood is not in the field
  const edges = R.map((a, i) => {
    const b = R[(i + 1) % n], len = Math.hypot(b[0] - a[0], b[1] - a[1]), dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len, e = Math.min(0.5, len / 4)
    const out = inside(R, (a[0] + b[0]) / 2 + dy * e, (a[1] + b[1]) / 2 - dx * e) ? -1 : 1
    return { a, len, dx, dy, nx: dy * out, ny: -dx * out }
  })
  // walk the edges and swing round the outside corners; `at(t)` gives the foot point and the direction to push out
  const legs: { len: number; at: (t: number) => [number, number, number, number] }[] = []
  edges.forEach((e, i) => {
    legs.push({ len: e.len, at: (t) => [e.a[0] + e.dx * t, e.a[1] + e.dy * t, e.nx, e.ny] })
    const f = edges[(i + 1) % n], turn = Math.atan2(e.nx * f.ny - e.ny * f.nx, e.nx * f.nx + e.ny * f.ny), outer = f.dx * e.nx + f.dy * e.ny < 0
    if (outer) legs.push({ len: Math.abs(turn) * 5, at: (t) => { const a = (turn * t) / (Math.abs(turn) * 5), c = Math.cos(a), s = Math.sin(a); return [f.a[0], f.a[1], e.nx * c - e.ny * s, e.nx * s + e.ny * c] } })
  })
  const total = legs.reduce((s, l) => s + l.len, 0), step = Math.max(2.9, total / 1500)      // a very long boundary gets a thinner hedge, not a slower one
  const put = (s: number, off: number, h: number, species: Species) => {
    let t = ((s % total) + total) % total, k = 0
    while (k < legs.length - 1 && t > legs[k].len) t -= legs[k++].len
    const [px, py, nx, ny] = legs[k].at(t), x = px + nx * off, y = py + ny * off
    if (inside(R, x, y) || edgeDistance(R, x, y) < 3.4 || keepClear(x, y)) return
    if (species !== 'bush' && spots.some((o) => o.species !== 'bush' && Math.hypot(o.x - x, o.y - y) < 10)) return      // two hedges meet in an inside corner
    spots.push({ x, y, z: groundAt(x, y), h, yaw: species === 'bush' ? Math.atan2(nx, -ny) + (hash2(x, y) > 0 ? Math.PI : 0) + hash2(y, x) * 0.25 : hash2(x, y) * Math.PI, species })   // shrubs grow along the hedge
  }
  const start = R[0][0] + R[0][1], count = Math.round(total / step)
  for (let i = 0; i < count; i++) {
    const s = (i / count) * total, big = wave(s / 14, start) * 0.45 + hash2(s, start) * 0.3
    const off = 5 + wave(s / 9, 7 + start) * 0.45 + hash2(i, start) * 0.45
    put(s + hash2(i, 3 + start) * step * 0.18, off, 2.55 + big, 'bush')
    // younger growth in front of or behind the line keeps the hedge from looking clipped
    if (hash2(i, 17 + start) > 0.2) put(s + step * 0.5, off + 1.5 * (hash2(i, 19 + start) > -0.4 ? 1 : -1), 1.45 + 0.4 * hash2(i, 13 + start), 'bush')
  }
  for (let s = 6, i = 0; s < total - 6; s += 18.5 + hash2(i++, 11 + start) * 6.4) {
    const run = hash2(Math.floor(s / 90), 5 + start), odd = hash2(i, 23 + start)               // windbreak trees stand in runs, broadleaves in between
    const kind: Species = odd > 0.9 ? 'almond' : run > 0.5 ? 'poplar' : run < -0.75 ? 'eucalyptus' : 'oak'
    const h = { oak: 8.8, poplar: 12.5, eucalyptus: 12, almond: 6.5, bush: 3 }[kind] * (1 + 0.22 * hash2(s, i))
    put(s, 5.1 + hash2(i, 31) * 0.7, h, kind)
  }
  return spots
}

/** A natural wood filling a polygon: at most 150 trees about 6 m apart, lower and shrubbier at its edge. */
export function standSpots(ring: [number, number][], groundAt: Ground): TreeSpot[] {
  const R = openRing(ring), spots: TreeSpot[] = []
  if (R.length < 3) return spots
  const area = Math.abs(THREE.ShapeUtils.area(R.map((p) => new THREE.Vector2(...p)))), step = Math.max(5.8, Math.sqrt(area / 125)), dy = step * 0.87
  const xs = R.map((p) => p[0]), ys = R.map((p) => p[1]), y0 = Math.min(...ys), y1 = Math.max(...ys), x0 = Math.min(...xs), x1 = Math.max(...xs)
  for (let j = 0; y0 + j * dy <= y1; j++) for (let i = 0; x0 + (i - 0.5) * step <= x1; i++) {
    const gx = x0 + (i + (j % 2) * 0.5) * step, gy = y0 + (j + 0.4) * dy, x = gx + hash2(gx, gy) * step * 0.3, y = gy + hash2(gy, gx) * step * 0.3
    if (!inside(R, x, y) || spots.length >= 150) continue
    const edge = Math.min(1, edgeDistance(R, x, y) / 9), a = hash2(x, y), patch = wave(x / 22, 1) + wave(y / 22, 2)
    const species: Species = edge < 0.35 && a > -0.1 ? 'bush' : patch > 0.75 ? 'eucalyptus' : a < -0.86 ? 'poplar' : 'oak'
    const h = species === 'bush' ? 3 + a * 0.8 : (species === 'oak' ? 8.5 : 12) * (0.72 + 0.3 * edge) * (1 + 0.2 * a)
    spots.push({ x, y, z: groundAt(x, y), h, yaw: hash2(y, x) * Math.PI, species })
  }
  return spots
}

// --------------------------------------------------------------------------------------------------- grass

const BLADES = ['#6d8539', '#789042', '#627a32', '#85954a', '#708a3a'], STRAW = ['#c9b97e', '#b8ac6e', '#d2c38e']
/** One clump: `turf` short straight blades of one triangle that cover the ground, and `blades` taller curved ones, darker
 * at the root; some carry a seed head, some clumps a few small flowers. */
function tuft(seed: number, o: { turf: number; turfW: number; blades: number; h: [number, number]; w: number; spread: number; rows: number; heads: number; flower?: string }): THREE.BufferGeometry {
  const r = rng(seed), m = new Mesher(), root = new THREE.Color(), tip = new THREE.Color()
  const stalk = (h: number, bend: number, a: number, x: number, y: number, rows: number) => Array.from({ length: rows + 1 }, (_, i): V3 => { const t = i / rows, o2 = bend * t * t; return [x + Math.cos(a) * o2, y + Math.sin(a) * o2, h * (t - 0.22 * bend / h * t * t) - 0.02] })
  const swayTo = (h: number) => (t: number) => Math.min(1, t * t * h * 2.4)
  for (let i = 0; i < o.blades + o.turf; i++) {
    const turf = i >= o.blades, a = r.next() * TAU, d = o.spread * Math.sqrt(r.next()), h = turf ? o.h[0] * r.range(0.45, 1.1) : r.range(...o.h), dry = r.next() < 0.08, w = (turf ? o.turfW : o.w) * r.range(0.75, 1.25)
    tip.set(r.pick(dry ? STRAW : BLADES)); root.copy(tip).multiplyScalar(0.7)
    const lean = a + r.range(-0.9, 0.9)
    m.color(root).leaf(stalk(h, h * r.range(0.25, 0.85), lean, d * Math.cos(a), d * Math.sin(a), turf ? 1 : o.rows), (t) => w * (1 - t) ** 0.7, [-Math.sin(lean), Math.cos(lean), 0], { flat: true, fold: 0, lift: turf ? 2.5 : 1.4, tip, sway: swayTo(h) })     // lit like the ground it stands on
  }
  for (let i = 0; i < o.heads + (o.flower ? 3 : 0); i++) {
    const flower = o.flower && i >= o.heads, a = r.next() * TAU, h = flower ? r.range(0.2, 0.36) : r.range(0.48, 0.72), x = r.range(-1, 1) * o.spread, y = r.range(-1, 1) * o.spread, path = stalk(h, h * 0.3, a, x, y, 2), end = path[2]
    m.color(flower ? '#8aa152' : '#c4b878').leaf(path, (t) => 0.008 * (1 - t), [-Math.sin(a), Math.cos(a), 0], { flat: true, fold: 0, lift: 0.9, sway: swayTo(h) })
    m.sway(swayTo(h)(1))
    if (flower) m.color(o.flower!).at(end, () => m.face(Array.from({ length: 5 }, (_, k): V3 => [Math.cos((k / 5) * TAU) * 0.018, Math.sin((k / 5) * TAU) * 0.018, 0])), [0.35, 0.2, 0])
    else m.color('#c9b678').leaf([end, [end[0] + 0.012 * Math.cos(a), end[1] + 0.012 * Math.sin(a), end[2] + 0.045], [end[0] + 0.035 * Math.cos(a), end[1] + 0.035 * Math.sin(a), end[2] + 0.1]], (t) => 0.017 * Math.sin(Math.PI * (0.15 + 0.85 * t)), [-Math.sin(a), Math.cos(a), 0], { flat: true, fold: 0, lift: 0.9 })
  }
  return m.build()
}

const LEVELS = 8
/** One density of grass on its own world grid: tufts within `radius` of the focus, shrinking to nothing from `fade` outwards. */
class GrassLayer {
  readonly meshes: THREE.InstancedMesh[]
  private readonly n: number
  private readonly cellX: Int32Array
  private readonly cellY: Int32Array
  private readonly slot: Int32Array          // instance index of the cell, -1 = not drawn
  private readonly level: Uint8Array         // drawn size, 0..LEVELS; 255 = no grass grows here
  private readonly owner: Int32Array[]       // per mesh: which cell an instance belongs to
  private readonly m4 = new THREE.Matrix4()
  private readonly q = new THREE.Quaternion()
  private readonly c = new THREE.Color()
  private readonly cell: number
  private readonly radius: number
  private readonly fade: number
  private readonly hole: number              // the finer layer has the ground inside this radius to itself
  private readonly groundAt: Ground
  private readonly isGrass: (x: number, y: number) => boolean

  constructor(geos: THREE.BufferGeometry[], cell: number, radius: number, fade: number, hole: number, groundAt: Ground, isGrass: (x: number, y: number) => boolean) {
    this.cell = cell; this.radius = radius; this.fade = fade; this.hole = hole; this.groundAt = groundAt; this.isGrass = isGrass
    this.n = Math.ceil((2 * radius) / cell) + 3
    const all = this.n * this.n
    this.cellX = new Int32Array(all).fill(1 << 30); this.cellY = new Int32Array(all); this.slot = new Int32Array(all).fill(-1); this.level = new Uint8Array(all)
    this.owner = geos.map(() => new Int32Array(all))
    this.meshes = geos.map((g) => {
      const mesh = new THREE.InstancedMesh(g, FOLIAGE, all)
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(all * 3), 3)
      mesh.count = 0; mesh.frustumCulled = false; mesh.raycast = noHit; mesh.receiveShadow = true; mesh.name = 'grass'
      return mesh
    })
  }
  private kind(ix: number, iy: number) { return Math.floor((hash2(ix * 1.31, iy * 0.77) * 0.5 + 0.5) * this.meshes.length * 0.9999) }
  private place(id: number) { return [(this.cellX[id] + 0.5 + hash2(this.cellX[id], this.cellY[id]) * 0.48) * this.cell, (this.cellY[id] + 0.5 + hash2(this.cellY[id] + 9, this.cellX[id]) * 0.48) * this.cell] as const }

  private hide(id: number) {
    const k = this.slot[id]
    if (k < 0) return
    const kd = this.kind(this.cellX[id], this.cellY[id]), mesh = this.meshes[kd], own = this.owner[kd], last = --mesh.count
    if (k !== last) {                                                        // the last instance moves into the gap
      mesh.instanceMatrix.array.copyWithin(k * 16, last * 16, last * 16 + 16); mesh.instanceColor!.array.copyWithin(k * 3, last * 3, last * 3 + 3)
      own[k] = own[last]; this.slot[own[k]] = k
    }
    this.slot[id] = -1; mesh.userData.changed = true
  }
  private show(id: number, level: number) {
    const ix = this.cellX[id], iy = this.cellY[id], kd = this.kind(ix, iy), mesh = this.meshes[kd], [x, y] = this.place(id), a = hash2(ix, iy * 3.1), b = hash2(iy, ix * 2.3)
    let k = this.slot[id]
    if (k < 0) {
      k = this.slot[id] = mesh.count++; this.owner[kd][k] = id
      const dry = Math.max(0, wave(x / 7, 3) + wave(y / 7, 4) - 0.3) * 0.5   // drier and greener patches a few metres across
      mesh.setColorAt(k, this.c.setRGB(1 + 0.12 * a + dry * 0.5, 1 + 0.1 * a + dry * 0.12, 1 + 0.1 * a - dry * 0.3))
    }
    const s = (level / LEVELS) * (1 + 0.28 * b), w = 0.6 + 0.4 * s
    this.m4.makeRotationFromQuaternion(this.q.setFromAxisAngle(UP, a * Math.PI)).scale(new THREE.Vector3(w, w, s)).setPosition(x, y, this.groundAt(x, y))
    mesh.setMatrixAt(k, this.m4); mesh.userData.changed = true
  }
  update(fx: number, fy: number) {
    const N = this.n, cx = Math.floor(fx / this.cell), cy = Math.floor(fy / this.cell), h = Math.floor(N / 2)
    for (let iy = cy - h; iy < cy - h + N; iy++) for (let ix = cx - h; ix < cx - h + N; ix++) {
      const id = (((ix % N) + N) % N) + (((iy % N) + N) % N) * N           // the grid wraps round: a cell coming in takes over the one that left
      if (this.cellX[id] !== ix || this.cellY[id] !== iy) {
        this.hide(id); this.cellX[id] = ix; this.cellY[id] = iy
        const [x, y] = this.place(id)
        this.level[id] = this.isGrass(x, y) ? 0 : 255
      }
      if (this.level[id] === 255) continue
      const d = Math.hypot((ix + 0.5) * this.cell - fx, (iy + 0.5) * this.cell - fy) + hash2(ix, iy) * this.radius * 0.07
      const level = Math.ceil(THREE.MathUtils.clamp((this.radius - d) / (this.radius - this.fade), 0, 1) * (this.hole ? THREE.MathUtils.clamp((d / this.hole - 0.4) / 0.6, 0, 1) : 1) * LEVELS)
      if (level === this.level[id]) continue
      this.level[id] = level
      if (level) this.show(id, level); else this.hide(id)
    }
    for (const mesh of this.meshes) if (mesh.userData.changed) { mesh.userData.changed = false; mesh.visible = mesh.count > 0; upload(mesh) }
  }
}

/** Real grass around the camera focus: fine tufts close in, plainer ones out to about 30 m. */
export class GrassField {
  readonly group = new THREE.Group()        // shown or hidden by the map style ...
  private readonly field = new THREE.Group()  // ... and this by the distance
  private readonly layers: GrassLayer[]
  private readonly last = new THREE.Vector2(Infinity, Infinity)

  constructor(groundAt: Ground, isGrass: (x: number, y: number) => boolean) {
    const fine = { turf: 62, turfW: 0.015, blades: 9, h: [0.16, 0.36] as [number, number], w: 0.012, spread: 0.42, rows: 2 }, plain = { turf: 36, turfW: 0.04, blades: 4, h: [0.2, 0.4] as [number, number], w: 0.032, spread: 0.85, rows: 2 }
    this.layers = [
      new GrassLayer([tuft(1, { ...fine, heads: 0 }), tuft(2, { ...fine, heads: 2 }), tuft(3, { ...fine, heads: 0, flower: '#ffffff' }), tuft(4, { ...fine, heads: 0 }), tuft(5, { ...fine, heads: 0, flower: '#e8bf2e' })], 0.6, 9.7, 5, 0, groundAt, isGrass),
      new GrassLayer([tuft(6, { ...plain, heads: 0 }), tuft(7, { ...plain, heads: 1 }), tuft(8, { ...plain, heads: 0 })], 1.26, 28.5, 16, 6, groundAt, isGrass),
    ]
    this.group.name = 'grass'
    this.group.add(this.field)
    for (const l of this.layers) this.field.add(...l.meshes)
  }
  update(eye: THREE.Vector3, focus: THREE.Vector3) {
    const d = eye.distanceTo(focus)
    this.field.visible = d < 60
    if (d >= 60) return
    this.field.position.z = -0.7 * THREE.MathUtils.smoothstep(d, 46, 60)     // the grass sinks into the ground before it is switched off
    // a low chase camera looks over the ground in front of its robot: the fine grass is for that ground
    const back = 0.5 * (1 - THREE.MathUtils.smoothstep(eye.z - focus.z, 4.5, 7)), x = focus.x + (eye.x - focus.x) * back, y = focus.y + (eye.y - focus.y) * back
    if (Math.hypot(x - this.last.x, y - this.last.y) < 0.4) return
    this.last.set(x, y)
    for (const l of this.layers) l.update(x, y)
  }
}

// ----------------------------------------------------------------------------------------------- model lab

const flat = () => 0
const seenFrom = (spots: TreeSpot[], eye: V3) => { const p = plantTrees(spots); p.update(new THREE.Vector3(...eye)); return p.group }
const single = (species: Species, variant: number, tier: number) => { const m = new THREE.Mesh(treeGeometry(species, variant, tier), FOLIAGE); m.castShadow = m.receiveShadow = tier < 2; return m }
const bumpy = (x: number, y: number) => 0.5 * Math.sin(x * 0.16) * Math.cos(y * 0.13) + 0.12 * Math.sin(x * 0.7 + y * 0.5)
const hedge = (dist: number) => () => seenFrom(hedgeSpots([[-30, 5], [30, 5], [30, 60], [-30, 60]], flat, (_x, y) => y > 4), [0, -dist, 0])

export const lab: Record<string, () => THREE.Object3D> = {
  ...Object.fromEntries((Object.keys(SHAPES) as Species[]).flatMap((s) => ['near', 'mid', 'far'].map((t, tier) => [`${s}-${t}`, () => single(s, 0, tier)]))),
  lineup: () => { const g = new THREE.Group(); let x = 0; for (const s of Object.keys(SHAPES) as Species[]) for (let v = 0; v < VARIANTS; v++) { const m = single(s, v, 0); x += SHAPES[s].spread; m.position.x = x; x += SHAPES[s].spread + 0.8; g.add(m) } return g },
  tiers: () => { const g = new THREE.Group(); (Object.keys(SHAPES) as Species[]).forEach((s, i) => { for (let t = 0; t < TIERS; t++) { const m = single(s, 0, t); m.position.set((i * 3 + t) * 9, 0, 0); g.add(m) } }); return g },
  'hedgerow-near': hedge(15), 'hedgerow-mid': hedge(70), 'hedgerow-far': hedge(200),
  'hedgerow-map': () => seenFrom([...hedgeSpots([[0, 0], [130, 0], [130, 50], [60, 50], [60, 110], [0, 110]], flat, () => false), ...standSpots([[75, 65], [125, 62], [130, 105], [80, 112]], flat)], [65, -110, 90]),
  wood: () => seenFrom(standSpots([[-32, -25], [10, -34], [34, -8], [26, 28], [-8, 20], [-30, 32]], flat), [70, -50, 20]),
  grass: () => {
    const g = new THREE.Group(), plane = new THREE.PlaneGeometry(90, 90, 90, 90), pos = plane.attributes.position
    for (let i = 0; i < pos.count; i++) pos.setZ(i, bumpy(pos.getX(i), pos.getY(i)))
    plane.computeVertexNormals()
    const soil = new THREE.Mesh(plane, new THREE.MeshLambertMaterial({ color: '#66803a' })); soil.receiveShadow = true
    const field = new GrassField(bumpy, (x, y) => Math.abs(y - 6 - x * 0.1) > 1.5), focus = new THREE.Vector3()
    field.update(new THREE.Vector3(20, 0, 10), focus.set(9, 5, 0)); field.update(new THREE.Vector3(20, 0, 10), focus.set(0, 0, 0))   // the second call exercises cells coming and going
    g.add(soil, field.group); g.userData.ownGround = true
    return g
  },
}
