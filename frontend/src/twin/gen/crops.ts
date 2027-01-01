/** The crop plants of the 3D twin, grown in code: maize, wheat, rice, soybean, tomato, lettuce and a generic
 * leafy crop, in five growth phases and five distance tiers.
 *
 * The unit is a clump: a piece of one planted row (or of a drilled stand) that tiles along x and y. Tiers 0
 * and 1 model the single plants. From tier 2 on nobody can tell plants apart, so a clump is a thatch of large
 * dim leaves that closes the stand, with as many stems, leaves, ears and fruits as the triangle budget allows;
 * tier 4 is a plain roof. Up to tier 3 there is no closed surface at all: any clump may stand at the edge of a
 * bed, and there a stand shows its stems and leaves down to a ragged foot. Only tier 0 casts shadows, so every
 * clump carries its own: colours darken towards the soil and the inside of the row. */
import * as THREE from 'three'
import { CROP, FOLIAGE } from './materials'
import { hash2, Mesher, rng, type Rng, type V3 } from './mesh'

export type Phase = 'sprout' | 'young' | 'full' | 'ripe' | 'stubble'
export type Tier = 0 | 1 | 2 | 3 | 4            // 0 = closest
/** strip: width (m) one clump covers across the row; lengths: clump length (m) along the row, per tier. */
export interface CropSpec { strip: number; hMature: number; lengths: readonly [number, number, number, number, number] }
/** height: the canopy height the geometry is modelled at. */
export interface Clump { geometry: THREE.BufferGeometry; height: number }

/** Most triangles per square metre of ground, by tier. */
const LIMIT = [2500, 420, 130, 30, 5] as const
const PI = Math.PI

interface Ctx { m: Mesher; r: Rng; phase: Phase; tier: Tier; L: number; W: number; H: number; budget: number }
interface CropDef { spec: CropSpec; young: number; floor: number; grow: (c: Ctx) => void }

// ---- colour
const mixed = new THREE.Color(), other = new THREE.Color()
/** Between two colours, with a little random brightness and warmth from leaf to leaf. */
function shade(r: Rng, a: string, b: string, t: number, jitter = 0.14): THREE.Color {
  mixed.set(a).lerp(other.set(b), THREE.MathUtils.clamp(t, 0, 1))
  const k = 1 + r.range(-jitter, jitter)
  mixed.r *= k * (1 + r.range(-jitter, jitter) * 0.7); mixed.g *= k; mixed.b *= k
  return mixed
}

// ---- leaf shapes: width along the leaf as a fraction of the widest part
const RIBBON = (t: number) => Math.min(1, 0.55 + 2.4 * t) * Math.sqrt(Math.max(0, 1 - t ** 2.6))
const OVAL = (t: number) => Math.sin(PI * Math.min(1, t) ** 0.8)
const SPIKE = (t: number) => 1 - t

/** A leaf that rises at `rise` (radians) and bends over by `droop` along its length. Flat with n points:
 * 2n - 3 triangles (OVAL: 2n - 4); folded along the midrib: twice that. */
function blade(m: Mesher, p: V3, az: number, rise: number, len: number, width: number, droop: number, n: number, shape: (t: number) => number,
  o: { fold?: number; tip?: THREE.ColorRepresentation; sway?: [number, number] } = {}) {
  const [s0, s1] = o.sway ?? [0.3, 1]
  m.leaf(arc(p, az, rise, len, droop, n), (t) => width * shape(t), [-Math.sin(az), Math.cos(az), 0], { fold: o.fold ?? 0, flat: !o.fold, tip: o.tip, lift: 0.7, sway: (t) => s0 + (s1 - s0) * t })
}
/** The midrib of such a leaf: n points, never below the soil. */
function arc(p: V3, az: number, rise: number, len: number, droop: number, n: number): V3[] {
  const path: V3[] = [p], step = len / (n - 1)
  let [x, y, z] = p
  for (let i = 1; i < n; i++) {
    const e = rise - droop * ((i - 0.5) / (n - 1)) ** 1.3
    x += Math.cos(az) * Math.cos(e) * step; y += Math.sin(az) * Math.cos(e) * step; z = Math.max(0.006, z + Math.sin(e) * step)
    path.push([x, y, z])
  }
  return path
}
/** An arching maize leaf, folded along its light midrib. 8 triangles; `lean`: 6, without the rib near the tip. */
function ribbed(m: Mesher, p: V3, az: number, rise: number, len: number, width: number, droop: number, col: THREE.Color, rib: string, sway: [number, number], lean = false) {
  const path = arc(p, az, rise, len, droop, 4), sx = -Math.sin(az), sy = Math.cos(az), edge: [number, number, number] = [col.r, col.g, col.b]
  mixed.copy(col).lerp(other.set(rib), lean ? 0.38 : 0.5)
  const mid: [number, number, number] = [mixed.r, mixed.g, mixed.b]
  const row = (i: number, w: number, ridge: boolean) => {
    const q = path[i], a = path[i - 1], b = path[i + 1], run = Math.hypot(b[0] - a[0], b[1] - a[1]), up = b[2] - a[2], l = Math.hypot(run, up) || 1
    const nx = (-up / l) * Math.cos(az), ny = (-up / l) * Math.sin(az), nz = run / l + 0.7, s = sway[0] + (sway[1] - sway[0]) * (i / 3)
    const side = (k: number) => m.vert([q[0] + sx * k * w, q[1] + sy * k * w, q[2] + 0.35 * w], [nx - sx * k * 0.35, ny - sy * k * 0.35, nz], edge, s)
    return ridge ? [side(1), m.vert(q, [nx, ny, nz], mid, s), side(-1)] : [side(1), side(-1)]
  }
  const root = m.vert(p, [0, 0, 1], mid, sway[0]), a = row(1, width / 2, true), b = row(2, width * 0.42, !lean), tip = m.vert(path[3], [0, 0, 1], edge, sway[1])
  m.tri(root, a[1], a[0]).tri(root, a[2], a[1])
  if (lean) m.tri(a[0], a[1], b[0]).tri(a[1], b[1], b[0]).tri(a[1], a[2], b[1]).tri(b[0], b[1], tip)
  else m.tri(a[0], a[1], b[1]).tri(a[0], b[1], b[0]).tri(a[1], a[2], b[2]).tri(a[1], b[2], b[1]).tri(b[0], b[1], tip).tri(b[1], b[2], tip)
}

/** The cheapest leaf that still reads as one: 2 triangles, folded along the midrib, widest near the stalk, bent down by `droop`. */
function kite(m: Mesher, p: V3, az: number, rise: number, len: number, width: number, droop: number, sway: [number, number]) {
  const ca = Math.cos(az), sa = Math.sin(az), end = rise - droop, out = 0.42 * len * Math.cos(rise), z = Math.max(0.01, p[2] + 0.42 * len * Math.sin(rise)), far = out + 0.58 * len * Math.cos(end), up = Math.sin(rise - droop / 2), w = width / 2
  const n = (k: number): V3 => [-up * ca - sa * k, -up * sa + ca * k, Math.cos(rise - droop / 2) + 0.7]
  const root = m.vert(p, n(0), undefined, sway[0]), tip = m.vert([p[0] + ca * far, p[1] + sa * far, Math.max(0.01, z + 0.58 * len * Math.sin(end))], n(0), undefined, sway[1])
  const side = (k: number) => m.vert([p[0] + ca * out - sa * k * w, p[1] + sa * out + ca * k * w, z + 0.2 * w], n(k * -0.45), undefined, (sway[0] + sway[1]) / 2)
  const l = side(1), r = side(-1)
  m.tri(root, tip, l).tri(root, r, tip)
}

/** An ear, a pod: two crossed blades, 4 triangles. */
function spindle(m: Mesher, p: V3, az: number, rise: number, len: number, width: number, droop: number, sway: [number, number]) {
  blade(m, p, az, rise, len, width, droop, 3, OVAL, { sway })
  const ca = Math.cos(az), sa = Math.sin(az), mid = rise - droop * 0.4, w = width / 2, q: V3 = [p[0] + ca * Math.cos(mid) * len * 0.42, p[1] + sa * Math.cos(mid) * len * 0.42, p[2] + Math.sin(mid) * len * 0.42]
  const e = rise - droop * 0.7, end: V3 = [p[0] + ca * Math.cos(e) * len, p[1] + sa * Math.cos(e) * len, p[2] + Math.sin(e) * len], ux = -ca * Math.sin(mid) * w, uy = -sa * Math.sin(mid) * w, uz = Math.cos(mid) * w
  const n: V3 = [-sa * 0.7, ca * 0.7, 0.7], a = m.vert(p, n, undefined, sway[0]), b = m.vert([q[0] + ux, q[1] + uy, q[2] + uz], n, undefined, sway[0]), c = m.vert([q[0] - ux, q[1] - uy, q[2] - uz], n, undefined, sway[0]), d = m.vert(end, n, undefined, sway[1])
  m.tri(a, b, c).tri(b, d, c)
}

/** A compound leaf: `pairs` of leaflets along a midrib and one at the end (0: a simple leaf; 1: trifoliate). */
function compound(m: Mesher, p: V3, az: number, rise: number, len: number, pairs: number, leaflet: number, n: number, sway = 0.6) {
  const ca = Math.cos(az), sa = Math.sin(az), droop = 0.9
  for (let k = 0; k <= pairs; k++) {
    const t = pairs ? 0.4 + 0.6 * (k / pairs) : 0, e = rise - droop * t * 0.5, q: V3 = [p[0] + ca * Math.cos(e) * len * t, p[1] + sa * Math.cos(e) * len * t, Math.max(0.01, p[2] + Math.sin(e) * len * t)]
    const size = leaflet * (k === pairs ? 1.15 : 0.95)
    if (k === pairs) blade(m, q, az, e - 0.35, size, size * 0.72, 0.5, Math.max(n, pairs > 2 ? 4 : 0), OVAL, { sway: [sway, sway + 0.2] })
    else for (const s of [1, -1]) blade(m, q, az + s * 1.15, e * 0.4 - 0.1, size, size * 0.68, 0.5, n, OVAL, { sway: [sway, sway + 0.2] })
  }
}

/** Evenly spread random points of the unit square (the R2 sequence), so a clump never has holes. */
const spread = (i: number, seed: number): [number, number] => [(seed * 0.37 + i * 0.7548777) % 1, (seed * 0.61 + i * 0.5698403) % 1]

// ---- the canopy body of the distance tiers
type Profile = readonly (readonly [y: number, z: number, light: number])[]      // across the row: position (-0.5..0.5), height (0..1), light (0..1)
const TENT: Profile = [[-0.5, 0.05, 0.12], [0, 0.88, 0.95], [0.5, 0.05, 0.12]]
const CORE: Profile = [[-0.5, 0, 0.2], [-0.2, 0.22, 0.4], [0, 0.3, 0.6], [0.2, 0.22, 0.4], [0.5, 0, 0.2]]
/** The dim ground between the stems of a dense stand. */
const FLOOR: Profile = [[-0.5, 0.01, 0.3], [0, 0.02, 0.7], [0.5, 0.01, 0.3]]
/** A strip of closed canopy of width `w`, lumpy along x but equal at both ends, where the next clump joins on. */
function body(c: Ctx, w: number, prof: Profile, nx: number, dark: string, light: string, rough = 0.1) {
  const { m, r } = c, crest = prof[prof.length >> 1][1]
  let last: number[] | null = null
  for (let i = 0; i <= nx; i++) {
    const end = i === 0 || i === nx, x = (i / nx - 0.5) * c.L + (end ? 0 : r.range(-0.2, 0.2) * (c.L / nx))
    const row = prof.map(([y, z, l]) => {
      const col = shade(r, dark, light, l + (end ? 0 : r.range(-0.2, 0.2)), end ? 0 : 0.07)
      return m.vert([x, y * w, z * c.H * (end || Math.abs(y) > 0.49 ? 1 : 1 + r.range(-rough, rough * 0.8))], [0, Math.sign(y) * THREE.MathUtils.clamp(((crest - z) * c.H) / (Math.abs(y) * w || 1), 0, 0.5), 1], [col.r, col.g, col.b], z * 0.6)
    })
    if (last) for (let k = 0; k + 1 < row.length; k++) m.tri(last[k], last[k + 1], row[k + 1]).tri(last[k], row[k + 1], row[k])
    last = row
  }
}
/** The inside of a stand for tiers 1 to 3: `n` large dim leaves at every angle, over a strip of width `w`, at the
 * height `z(v)` (v = -1..1 across). They close the view to the soil without making a surface that would show at the
 * edges; where they are few (from tier 2 on) a low dim sheet, `inner` of the width, closes the rest. */
function thatch(c: Ctx, w: number, n: number, len: number, z: (v: number) => number, dark: string, light: string, inner: number) {
  const { m, r } = c, seed = r.next() * 9, low = z(0.8) / c.H, near = c.tier === 1        // near enough to see single leaves: slender ones that do not hang to the soil
  if (c.tier > 1) body(c, w * inner, [[-0.48, low * 0.45, c.tier === 3 ? 0.4 : 0], [0, low * 0.7, 0.5], [0.48, low * 0.45, c.tier === 3 ? 0.4 : 0]], 3, dark, light, 0.3)
  for (let i = 0; i < n; i++) {
    const [u, v] = spread(i, seed), k = r.next(), size = len * r.range(0.75, 1.25), az = r.next() * 2 * PI, y = (v - 0.5) * w * (near ? 0.8 : 1)
    m.color(shade(r, dark, light, c.tier === 3 ? 0.4 + 0.6 * k : k))       // the one variant of tier 3 repeats: less contrast
    kite(m, [(u - 0.5) * c.L - Math.cos(az) * size * 0.4, y - Math.sin(az) * size * 0.4 * Math.min(1, w), z(v * 2 - 1) * (0.7 + 0.35 * k)], az, near ? r.range(0.1, 0.9) : r.range(-0.3, 0.7), size, size * (near ? r.range(0.26, 0.4) : r.range(0.45, 0.65)), near ? r.range(0.1, 0.6) : r.range(0.3, 1.3), [0.25, 0.45])
  }
}
/** The closed roof of tier 4, from `ridge` (over the row) to `eave` (shares of the crop height), with a ragged fringe down to the soil. */
function roof(c: Ctx, w: number, ridge: number, eave: number, nx: number, teeth: number, dark: string, light: string) {
  const { m, r, L, H } = c, low = 0.85 - 1.2 * (ridge - eave)
  body(c, w, [[-0.5, eave, low], [0, ridge, 0.85], [0.5, eave, low]], nx, dark, light, 0.12)
  for (const s of [1, -1]) for (let k = 0; k < teeth; k++) {
    const x = ((k + r.range(0.3, 0.7)) / teeth - 0.5) * L, y = s * w * r.range(0.42, 0.49), dx = (L / teeth) * r.range(0.4, 0.75), z = eave * H * r.range(0.82, 0.97), n: V3 = [0, s * 0.5, 0.9]
    m.color(shade(r, dark, light, r.range(0.35, 0.85), 0.1))
    m.tri(m.vert([x - dx, y, z], n), m.vert([x + dx, y, z], n), m.vert([x + dx * r.range(-1, 1), y + s * r.range(-0.1, 0.12), z * 0.5 * r.next() ** 2], n))
  }
}
/** Call `one(u, v, i)` with evenly spread points until the next `cost` triangles would break the budget. */
function fill(c: Ctx, cost: number, one: (u: number, v: number, i: number) => void, share = 1) {
  const until = c.m.tris + (c.budget - c.m.tris) * share, seed = c.r.next() * 9
  for (let i = 0; c.m.tris + cost <= until; i++) one(...spread(i, seed), i)
}

// ---- cut stubble: stalks in their rows and litter between them
function stubble(c: Ctx, o: { rows: number; gap: number; r: number; stalk: string; litter: string; bits: [number, number]; cover?: number }) {
  const { m, r, L, W, H, tier } = c
  if (tier === 1 && o.rows > 1) body(c, W, FLOOR, 2, '#8d7750', '#a58d5e')
  if (tier > 1) body(c, W, [[-0.5, 0.02, 0.5], [-0.25, 0.08, 1], [0, 0.02, 0.45], [0.25, 0.08, 0.95], [0.5, 0.02, 0.5]], tier === 4 ? 2 : 4, '#7d6440', o.litter, 0.5)
  if (tier > 3) return
  const n = Math.round(L / o.gap), stalks = (c.budget * (tier === 0 ? 0.6 : 0.4)) / (o.rows * n), big = 1 + 0.6 * tier
  for (let j = 0; j < o.rows; j++) for (let i = 0; i < n; i++) {
    const cost = tier === 0 ? 10 : 1
    if (c.m.tris + cost > c.budget) return
    if (stalks < cost && r.next() > stalks / cost) continue
    const x = ((i + 0.5) / n - 0.5) * L + r.range(-0.2, 0.2) * o.gap, y = ((j + 0.5) / o.rows - 0.5) * W + r.range(-0.012, 0.012), h = H * r.range(0.7, 1), lean = r.range(-0.03, 0.03)
    m.color(shade(r, o.stalk, '#f0deb0', r.next() * 0.35))
    if (tier === 0) m.tube([[x, y, 0], [x + lean, y + lean, h]], o.r, o.r > 0.006 ? 4 : 3, { cap: o.r > 0.006, sway: 0 })
    else blade(m, [x, y, 0], r.next() * PI, 1.5, h, o.r * (tier + 1) * 2, 0, 2, SPIKE, { sway: [0, 0] })
  }
  fill(c, 3, (u, v) => {
    m.color(shade(r, o.litter, '#8a6c42', r.next() * 0.7))
    blade(m, [(u - 0.5) * L, (v - 0.5) * W, r.range(0.012, 0.035)], r.next() * 2 * PI, r.range(-0.05, 0.25), o.bits[0] * (1 + 0.2 * tier) * r.range(0.6, 1.3), Math.max(o.bits[1] * big, 0.026 * tier) * r.range(0.7, 1.3), 0.4, 3, RIBBON, { sway: [0, 0] })
  }, tier === 0 ? o.cover : 1)
}

// ---- maize: one plant every 0.2 m, ribbon leaves alternating in a plane across the row
function maize(c: Ctx) {
  const { m, r, phase, tier, L, W, H } = c
  if (phase === 'stubble') return stubble(c, { rows: 1, gap: 0.2, r: 0.013, stalk: '#cdb277', litter: '#c9b080', bits: [0.3, 0.045], cover: 0.28 })
  const ripe = phase === 'ripe', full = phase === 'full' || ripe, small = phase === 'sprout'
  const dark = ripe ? '#8d6f3c' : '#33562a', light = ripe ? '#dcc484' : '#7f9f50', silk = ripe ? '#6b3f20' : '#a8683c', rib = ripe ? '#f0dfae' : '#d3dc9c'
  const n = Math.round(L / 0.2), stalkTop = full ? H * 0.86 : H * 0.5
  const X = (i: number) => ((i + 0.5) / n - 0.5) * L
  const ear = (x: number, y: number, seg: number) => {
    const a = (r.next() < 0.5 ? 1 : -1) * PI / 2 + r.range(-0.5, 0.5), z = H * r.range(0.4, 0.48), lean = ripe ? r.range(0.6, 1.9) : 0.4
    m.sway(0.25).color(shade(r, ripe ? '#e6c270' : '#8fb45a', ripe ? '#f4dea0' : '#b2cc78', r.next(), 0.05))
    m.at([x + Math.cos(a) * 0.02, y + Math.sin(a) * 0.02, z], () => {
      if (seg > 3) m.lathe([[0.012, 0], [0.036, 0.07], [0.033, 0.17], [0.008, 0.26]], seg)
      else m.lathe([[0.034, 0.02], [0.001, 0.26]], seg)
      if (seg > 3) { m.color(silk); for (let k = 0; k < 3; k++) blade(m, [0, 0, 0.235], k * 2.1, 1.3, 0.08, 0.012, 2.2, 3, RIBBON, { sway: [0.3, 0.5] }) }
    }, [0, lean, a])
  }
  const leaf = (x: number, y: number, z: number, az: number, f: number, pts: number, wide: number, fold: number) => {
    // f: 0 lowest leaf .. 1 top leaf; the middle ones are the longest
    const long = (full ? 0.9 : 0.62 * (H / 0.75)) * (0.62 + 0.5 * Math.sin(PI * Math.min(1, 0.15 + 0.8 * f))) * r.range(0.88, 1.1)
    m.color(shade(r, dark, light, ripe ? 0.25 + r.next() * 0.75 : 0.2 + 0.65 * f + r.range(-0.15, 0.15)))
    const tip = ripe ? '#b08a48' : f < 0.18 && full ? '#b5a04a' : light
    const rise = ripe ? r.range(0.5, 1.1) : 0.95 + 0.4 * f, droop = ripe ? r.range(2.2, 3.1) : r.range(1.7, 2.3) - 0.5 * f, sway: [number, number] = [0.15 + 0.3 * f, 0.5 + 0.5 * f]
    if (tier > 0 && pts > 3) ribbed(m, [x, y, z], az, rise, long, wide * (ripe ? 0.85 : 1.1), droop, mixed.clone(), rib, sway, tier > 1)
    else blade(m, [x, y, z], az, rise, long, wide * (ripe ? 0.8 : 1), droop, pts, RIBBON, { fold, tip, sway })
  }
  if (small) {
    if (tier > 2) return body(c, 0.13, TENT, tier === 3 ? 5 : 2, '#6b6a34', '#86a548', 0.3)
    for (let i = 0; i < n; i++) for (let k = 0; k < (tier === 0 ? 4 : 3); k++) {
      m.color(shade(r, '#5f9434', '#93bd50', r.next()))
      blade(m, [X(i) + r.range(-0.01, 0.01), r.range(-0.008, 0.008), 0], k * PI + r.range(-0.5, 0.5) + 1.2, 1.35, H * r.range(1.2, 1.7), H * (0.2 + 0.1 * tier), 1.9, tier === 0 ? 5 : 3, RIBBON, { fold: tier === 0 ? 0.4 : 0, sway: [0, 0.4] })
    }
    return
  }
  if (tier < 2) {
    if (full && tier === 0) body(c, W * 0.7, FLOOR, 2, '#5e5941', '#787150')
    const count = full ? (tier === 0 ? 12 : 8) : 7
    for (let i = 0; i < n; i++) {
      const x = X(i) + r.range(-0.03, 0.03), y = r.range(-0.03, 0.03), plane = PI / 2 + r.range(-0.55, 0.55), k = r.range(0.94, 1.04), lx = r.range(-0.04, 0.04), ly = r.range(-0.05, 0.05)
      const on = (f: number): V3 => [x + lx * f, y + ly * f, stalkTop * k * f]
      m.color(ripe ? '#cfb478' : '#8aa85c')
      if (tier === 0) m.tube([on(0), on(0.2), on(0.45), on(0.7), on(1)], (t) => (full ? 0.0145 : 0.011) * (1 - 0.6 * t), 5, { cap: false, sway: (t) => t * 0.45 })
      else if (full) blade(m, on(0), 0.3, PI / 2, stalkTop * k, 0.035, 0, 2, SPIKE, { sway: [0, 0.45] })
      for (let j = 0; j < count; j++) {
        const f = (j + 0.5) / count, h = full ? 0.1 + 0.88 * f : 0.1 + 0.85 * f
        leaf(...on(h), plane + j * PI + r.range(-0.3, 0.3), f, tier === 0 ? 6 : full && (j === 0 || j > 5) ? 3 : 4, tier === 0 ? 0.088 : 0.1, tier === 0 ? 0.35 : 0)
      }
      if (full) {
        ear(x, y, tier === 0 ? 6 : 3)
        const top = on(1), T = H * k - top[2]
        m.color(shade(r, ripe ? '#a98a55' : '#cdb765', ripe ? '#c9ab70' : '#e2d08a', r.next()))
        const arms = tier === 0 ? 7 : 3
        for (let j = 0; j < arms; j++) blade(m, [top[0], top[1], top[2] + T * 0.12 * (j / arms)], j * 2.4 + i, j === 0 ? 1.55 : r.range(0.95, 1.25), T * (j === 0 ? 1.03 : 0.8), tier === 0 ? 0.013 : 0.03, j === 0 ? 0.1 : 0.8, tier === 0 ? 3 : 2, tier === 0 ? RIBBON : SPIKE, { sway: [0.5, 1] })
      }
    }
    return
  }
  if (tier === 4) return roof(c, W * (full ? 0.94 : 0.45), 0.86, 0.5, 4, 7, ripe ? '#8d6f3e' : '#44682a', light)
  thatch(c, W * (full ? 0.9 : 0.3), tier === 2 ? 24 : 17, (full ? 1 : 0.55) * (tier === 2 ? 0.6 : 0.8), (v) => H * (0.56 - 0.14 * Math.abs(v)), ripe ? '#8a6b3a' : '#345220', ripe ? '#bd9a5a' : '#64893c', 0.55)
  for (let i = 0; i < n; i += tier === 2 ? 1 : 3) {        // the stalks, down to the soil, and the tassels on them
    const x = X(i) + r.range(-0.03, 0.03), y = r.range(-0.05, 0.05), top = stalkTop * r.range(0.93, 1.05)
    m.color(shade(r, ripe ? '#b99b5e' : '#6f8f45', ripe ? '#dcc68e' : '#9ab568', r.next()))
    blade(m, [x, y, 0], r.next() * PI, PI / 2, top, 0.05 * tier, 0, 2, SPIKE, { sway: [0, 0.45] })
    if (!full || (tier === 2 && i % 2)) continue
    m.color(shade(r, ripe ? '#a98a55' : '#cdb765', ripe ? '#d0b277' : '#e2d08a', r.next()))
    blade(m, [x, y, top], r.next() * PI, PI / 2, H * 0.17, 0.045 * tier, 0, 2, SPIKE, { sway: [0.45, 1] })
  }
  fill(c, tier === 2 ? 6 : 3, (_u, v, i) => {        // plant after plant along the row, its leaves to alternate sides
    const k = (i * 7) % n
    leaf(X(k) + r.range(-0.03, 0.03) * tier * tier, 0, (full ? stalkTop : H) * (0.12 + 0.84 * v), PI / 2 + (k + Math.floor(i / n)) * PI + (tier === 2 ? r.range(-0.6, 0.6) : r.range(-1.3, 1.3)), v, tier === 2 ? 4 : 3, tier === 2 ? 0.13 : 0.2, 0)
  })
}

/** The inside of a drilled stand. */
const cereal = (c: Ctx, full: boolean, dark: string, light: string) => {
  const z = c.H * (full ? 1 : 0.7)
  if (c.tier === 4) return roof(c, c.W, 0.9 * z / c.H, 0.8 * z / c.H, 4, 10, dark, light)
  thatch(c, c.W, [0, 58, 30, 32][c.tier], [0, 0.36, 0.52, 0.6][c.tier], () => z * [0, 0.38, 0.5, 0.62][c.tier], dark, light, 1.04)
}

// ---- wheat: a drilled stand, six rows to the metre
function wheat(c: Ctx) {
  const { m, r, phase, tier, L, W, H } = c
  const rows = 6
  if (phase === 'stubble') return stubble(c, { rows, gap: 0.05, r: 0.0032, stalk: '#d8bf80', litter: '#d6bd80', bits: [0.2, 0.012] })
  const ripe = phase === 'ripe', full = phase === 'full' || ripe
  const dark = ripe ? '#9c7a3c' : '#466838', light = ripe ? '#e0c480' : full ? '#97ae6c' : '#7fa656', earA = ripe ? '#cfa552' : '#93ad5c', earB = ripe ? '#f0d48c' : '#c3cf86'
  const place = (u: number, i: number): [number, number] => [(u - 0.5) * L, ((i % rows) + 0.5) / rows * W - W / 2 + r.range(-0.03, 0.03)]
  const strewn = (u: number, v: number): [number, number] => [(u - 0.5) * L + r.range(-0.15, 0.15), (v - 0.5) * W * 0.96 + r.range(-0.08, 0.08)]      // from afar the rows blur; any order would show as a pattern
  if (phase === 'sprout') {
    if (tier > 2) return body(c, 0.09, TENT, 4, '#6b6a34', '#86a548', 0.3)
    return fill(c, tier === 0 ? 3 : 1, (u, _v, i) => {
      const [x, y] = place(u, i)
      m.color(shade(r, '#5f9a38', '#9cc558', r.next()))
      blade(m, [x, y, 0], r.next() * 2 * PI, r.range(1, 1.5), H * r.range(0.9, 1.5), 0.006 + 0.008 * tier, 1.1, tier === 0 ? 3 : 2, tier === 0 ? RIBBON : SPIKE, { sway: [0, 0.4] })
    }, [0.45, 0.8, 1][tier])
  }
  if (tier === 0 && full) body(c, W, FLOOR, 3, '#5e5941', '#787150')
  const open = !full && tier < 3              // a young stand has not closed over the soil yet
  if (tier > 0 && !open) cereal(c, full, ripe ? '#80632f' : '#46603a', [dark, ripe ? '#a8864a' : '#6d8a50', ripe ? '#b48f4a' : '#739452', ripe ? '#c8a45c' : '#83a25e', light][tier])
  if (tier === 4) return
  /** One tiller from (x, y): stem, a leaf or two, and its nodding bearded ear. */
  const tiller = (x: number, y: number, i: number) => {
    const h = H * r.range(0.84, 0.97), az = 0.6 + r.range(-1.3, 1.3), lean = r.range(0, 0.1), tx = x + Math.cos(az) * lean * h, ty = y + Math.sin(az) * lean * h
    const neck = h - 0.075
    m.color(shade(r, dark, light, 0.5))
    m.leaf([[x, y, 0], [tx, ty, neck]], () => 0.007, [Math.cos(i * 2.4), Math.sin(i * 2.4), 0], { flat: true, sway: (t) => t * 0.8, tip: ripe ? '#dcb966' : '#9db866' })
    m.color(shade(r, dark, light, r.next()))
    if (i % 2 === 0) blade(m, [x + (tx - x) * 0.6, y + (ty - y) * 0.6, neck * r.range(0.45, 0.8)], r.next() * 2 * PI, 1.2, 0.2, 0.013, ripe ? 2.6 : 1.8, 3, RIBBON, { sway: [0.45, 0.8] })
    const nod = ripe ? r.range(0.5, 1.7) : r.range(0.1, 0.6), col = shade(r, earA, earB, r.next()).clone()
    m.color(col); spindle(m, [tx, ty, neck], az, PI / 2 - nod, 0.12, 0.019, 0.7, [0.8, 1])
    m.color(col.multiplyScalar(1.15))
    for (const s of [0.25, -0.25]) blade(m, [tx + Math.cos(az) * Math.sin(nod) * 0.05, ty + Math.sin(az) * Math.sin(nod) * 0.05, neck + Math.cos(nod) * 0.05], az + s, PI / 2 - nod - 0.3, 0.12, 0.007, 0, 2, SPIKE, { sway: [0.9, 1] })
  }
  if (tier === 0) {
    if (full) fill(c, 11, (u, _v, i) => tiller(...place(u, i), i), 0.86)
    return fill(c, full ? 1 : 3, (u, _v, i) => {
      const [x, y] = place(u, i), up = full ? r.range(0.35, 0.68) : r.range(0.75, 1.15)
      m.color(shade(r, dark, light, r.next()))
      blade(m, [x, y, 0], r.next() * 2 * PI, r.range(1.2, 1.5), H * up * 1.1, full ? 0.02 : 0.013, r.range(0.5, 1.5), full ? 2 : 3, full ? SPIKE : RIBBON, { sway: [0, 0.8] })
    })
  }
  const wide = [0, 0.045, 0.11, 0.17][tier]
  if (full) fill(c, tier === 3 ? 2 : 3, (u, v, i) => {
    const [x, y] = tier === 1 ? place(u, i) : strewn(u, v), h = H * r.range(0.8, 1), az = 0.6 + r.range(-1.2, 1.2), q: V3 = [x, y, h - 0.09], a = r.next() * PI
    m.color(shade(r, dark, light, 0.4 + 0.6 * r.next()))
    // the stem, from the soil up: widest at the top, where the flag leaf sits
    if (tier < 3) m.leaf([[x + r.range(-0.04, 0.04), y + r.range(-0.04, 0.04), 0], q], (t) => wide * 0.45 * t, [Math.cos(a), Math.sin(a), 0], { flat: true, sway: (t) => t * 0.8 })
    m.color(shade(r, earA, earB, r.next(), 0.1))
    blade(m, q, az, ripe ? r.range(0.3, 1) : r.range(0.9, 1.4), 0.12 + 0.02 * tier, wide, 0.8, 3, OVAL, { sway: [0.8, 1] })
  }, 0.85)
  fill(c, 1, (u, v, i) => {
    const [x, y] = tier === 1 ? place(u, i) : strewn(u, v)
    m.color(shade(r, dark, light, 0.4 + 0.6 * r.next()))
    const low = open || i % 2 === 0        // half of the leaves of a closed stand grow from the foot, which shows at its edges
    blade(m, [x, y, low ? 0 : H * 0.35], r.next() * 2 * PI, r.range(1, 1.5), H * (low ? r.range(0.7, 1.1) : r.range(0.5, 0.68)), wide * (low ? 0.7 : 1), 0.5, 2, SPIKE, { sway: [low ? 0 : 0.35, 0.9] })
  })
}

// ---- rice: hills 0.2 m apart, tillers fanning out, grain hanging from arched panicles
function rice(c: Ctx) {
  const { m, r, phase, tier, L, W, H } = c
  if (phase === 'stubble') return stubble(c, { rows: 5, gap: 0.045, r: 0.0036, stalk: '#cdb878', litter: '#cfb87c', bits: [0.24, 0.012] })
  const ripe = phase === 'ripe', full = phase === 'full' || ripe, small = phase === 'sprout'
  const dark = ripe ? '#8c7434' : '#4d7630', light = ripe ? '#cdb464' : '#a0b85c', grain = ripe ? '#d9a63e' : '#b6c06a', grain2 = ripe ? '#f0cc70' : '#d9dc96'
  const n = Math.round(L / 0.2), hill = (i: number): [number, number] => [((i % n) + 0.5) * 0.2 - L / 2 + r.range(-0.015, 0.015), ((Math.floor(i / n) % 5) + 0.5) * 0.2 - W / 2 + r.range(-0.015, 0.015)]
  if (small && tier > 2) return body(c, 0.09, TENT, 4, '#6b6a34', '#86a548', 0.3)
  if (tier === 0 && full) body(c, W, FLOOR, 3, '#5e5941', '#787150')
  const open = !full && tier < 3
  if (tier > 0 && !small && !open) cereal(c, full, ripe ? '#7a642a' : tier === 1 ? '#5b8238' : '#4a7030', [dark, ripe ? '#a08440' : '#86a64c', ripe ? '#ad8f42' : '#6f9643', ripe ? '#c4a250' : '#88a852', light][tier])
  if (tier === 4) return
  const hills = n * 5, pts = [5, 3, 3, 3][tier], cost = 2 * pts - 3, wide = [0.011, 0.034, 0.11, 0.24][tier]
  if (full) fill(c, tier === 0 ? 9 : 2, (_u, _v, i) => {
    // panicles: up with the tiller, then over and down under the weight of the grain
    const [x, y] = hill(tier < 2 ? i : Math.floor(r.next() * hills)), az = r.next() * 2 * PI, len = H * (tier === 0 ? 0.3 : 0.34), out = 0.05
    m.color(shade(r, grain, grain2, r.next(), 0.1))
    blade(m, [x + Math.cos(az) * out, y + Math.sin(az) * out, H * r.range(0.66, 0.8)], az, 1.3, len, tier === 0 ? 0.03 : wide * 1.05, ripe ? 2.6 : 1.7, tier === 0 ? 6 : 3, tier === 0 ? (t) => (t < 0.25 ? 0.2 : 0.75 + 0.35 * Math.sin(t * 31)) * SPIKE(t * t) : OVAL, { sway: [0.6, 1] })
  }, ripe ? 0.42 : 0.26)
  fill(c, tier < 2 ? cost : 1, (_u, _v, i) => {
    const [x, y] = hill(i), az = r.next() * 2 * PI, f = r.next()
    m.color(shade(r, dark, light, 0.25 + 0.75 * f))
    if (tier < 2) blade(m, [x + Math.cos(az) * 0.015, y + Math.sin(az) * 0.015, 0], az, r.range(1.15, 1.5), H * (small ? r.range(0.8, 1.4) : r.range(0.75, 1.12)), wide * (small ? 0.5 : full ? 1 : 1.25), r.range(0.5, 1.5), pts, RIBBON, { sway: [0, 1], tip: ripe ? '#d9c878' : '#aecf5c' })
    else {
      const low = open || i % 2 === 0        // as in wheat: every other blade starts at the foot
      blade(m, [x, y, low ? 0 : H * 0.35], az, r.range(0.95, 1.45), H * (low ? r.range(0.75, 1.1) : r.range(0.42, 0.66)), wide * (small ? 0.4 : low ? 0.75 : 1), 0.4, 2, SPIKE, { sway: [low ? 0 : 0.35, 0.95] })
    }
  }, small ? [0.4, 0.7, 1, 1, 1][tier] : 1)
}

// ---- broadleaf rows: soybean, tomato and the generic crop share one bush
interface Bush { gap: number; width: number; pairs: number; leaf: number; leaflet: number; dark: string; light: string; ripeDark: string; ripeLight: string; stem: string; fruit?: 'pod' | 'tomato' }
const SOY: Bush = { gap: 0.1, width: 1, pairs: 1, leaf: 0.11, leaflet: 0.118, dark: '#305428', light: '#7f9f52', ripeDark: '#7a5c30', ripeLight: '#c0a05c', stem: '#7f8f48', fruit: 'pod' }
const TOMATO: Bush = { gap: 0.3, width: 0.93, pairs: 3, leaf: 0.24, leaflet: 0.1, dark: '#294724', light: '#6a8c4a', ripeDark: '#33501f', ripeLight: '#82943e', stem: '#6f8a44', fruit: 'tomato' }
const LEAFY: Bush = { gap: 0.2, width: 0.96, pairs: 0, leaf: 0.06, leaflet: 0.2, dark: '#305828', light: '#86a858', ripeDark: '#8a7434', ripeLight: '#cbb665', stem: '#86a054' }

const bush = (b: Bush) => (c: Ctx) => {
  const { m, r, phase, tier, L, W, H } = c
  if (phase === 'stubble') return stubble(c, { rows: 1, gap: b.gap, r: 0.005, stalk: '#b89a62', litter: '#b99f6c', bits: [0.12, 0.022], cover: 0.5 })
  const ripe = phase === 'ripe', full = phase === 'full' || ripe, soyRipe = ripe && b.fruit === 'pod'
  const dark = ripe ? b.ripeDark : b.dark, light = ripe ? b.ripeLight : b.light, n = Math.round(L / b.gap)
  const X = (i: number) => (((i % n) + 0.5) / n - 0.5) * L
  if (phase === 'sprout') {
    if (tier > 2) return body(c, 0.12, TENT, tier === 3 ? 5 : 2, '#6b6a34', '#7fa045', 0.3)
    for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) {        // two seed leaves, then the first pair
      m.color(shade(r, '#5d9238', '#90bd55', r.next()))
      if (m.tris + 4 <= c.budget) blade(m, [X(i), 0, H * (k < 2 ? 0.35 : 0.7)], k * PI + (k < 2 ? 0 : PI / 2) + i, 0.6, H * 0.7, H * 0.5, 0.8, tier === 0 ? 4 : 3, OVAL, { sway: [0.1, 0.3] })
    }
    return
  }
  const w = W * b.width * (full ? 1 : 0.6), tomato = b.fruit === 'tomato' && full
  /** The bush surface: height of the canopy at v = -1..1 across the row. */
  const top = (v: number) => H * (0.93 - (b.fruit === 'tomato' ? 0.55 : 0.42) * Math.abs(v) ** 2.4)
  const mid = `#${other.set(dark).lerp(mixed.set(light), 0.3 + 0.1 * tier).getHexString()}`, deepest = soyRipe ? '#6a5128' : `#${other.set('#1f3518').lerp(mixed.set(dark), 0.8).getHexString()}`
  if (tier === 0) { if (!soyRipe) body(c, w * 0.62, CORE, 4, '#1f3518', dark, 0.14) }
  else if (tier === 4) roof(c, w * 0.96, 0.9, 0.4, 3, 5, deepest, light)
  else if (!soyRipe || tier > 1) thatch(c, w * 0.84, Math.floor(c.budget * [0, 0.09, 0.12, 0.2][tier]), [0, 0.3, 0.45, 0.7][tier] * (full ? 1 : 0.7), (v) => top(v) * 0.72, deepest, mid, 0.8)
  if (tier === 4) return
  if (tomato) fill(c, [36, 4, 2, 2][tier], (u, v, i) => {
    // clusters of plum tomatoes lying on and in the sprawling vines
    const k = i % 3, y = ((v * 2 - 1) * 0.47 + (k - 1) * 0.02 + r.range(-0.03, 0.03) * tier) * w, x = (u - 0.5) * L + r.range(-0.1, 0.1) * tier, s = (2 * y) / w, z = Math.max(0.035, top(s) * (tier < 2 ? r.range(0.6, 0.93) : 0.97))
    const red = ripe ? r.next() < 0.9 : r.next() < 0.06
    m.sway(0.25).color(shade(r, red ? '#c41f10' : '#86a844', red ? '#e23a1c' : '#a9c264', r.next(), 0.08))
    if (tier === 0) m.at([x, y, z], () => m.ball(0.036, 0.036, 0.042, 6, 4), [r.range(-0.6, 0.6), r.range(-0.6, 0.6), 0])
    else if (tier === 1) spindle(m, [x, y, z], r.next() * 2 * PI, 0.5, 0.09, 0.08, 0.3, [0.25, 0.25])
    else blade(m, [x, y, z], r.next() * 2 * PI, 0.2, 0.08 + 0.05 * tier, 0.07 + 0.05 * tier, 0.4, 3, OVAL, { sway: [0.25, 0.25] })
  }, ripe ? [0.5, 0.38, 0.15, 0.28][tier] : [0.22, 0.2, 0.1, 0][tier])
  if (soyRipe && tier < 2) body(c, W, FLOOR, 2, '#6b5a3c', '#a08656')         // it stands in its own fallen leaves
  if (tier === 1 && soyRipe) for (let i = 0; i < n * 2; i++) {
    m.color(shade(r, '#a5854e', '#c4a56a', r.next()))
    blade(m, [X(i), r.range(-0.02, 0.02), 0], r.next() * 2 * PI, 1.4, H, 0.022, 0, 2, SPIKE, { sway: [0, 0.6] })
  }
  if (tier === 0) for (let i = 0; i < n; i++) {
    m.color(shade(r, soyRipe ? '#a5854e' : b.stem, soyRipe ? '#c4a56a' : b.stem, r.next()))
    for (let k = 0; k < (tier === 0 && (soyRipe || b.fruit === 'tomato') ? 2 : 1); k++) {
      const a = r.next() * 2 * PI, out = k ? r.range(0.3, 0.6) * w * 0.5 : 0
      m.tube([[X(i), 0, 0], [X(i) + Math.cos(a) * out * 0.6, Math.sin(a) * out * 0.6, H * 0.45], [X(i) + Math.cos(a) * out * 0.8, Math.sin(a) * out, H * (soyRipe ? 0.96 : 0.8)]], (t) => 0.006 * (1 - 0.6 * t), 3, { cap: false, sway: (t) => t * 0.5 })
    }
  }
  if (b.fruit === 'pod' && ripe && tier < 2) fill(c, tier === 0 ? 4 : 2, (_u, v, i) => {
    // hairy tan pods in clusters all the way up the bare stems
    const a = r.next() * 2 * PI, out = 0.008 + 0.05 * r.next(), z = H * (0.12 + 0.8 * v)
    m.sway(0.4).color(shade(r, '#a5834a', '#d6b878', r.next()))
    const p: V3 = [X(i) + Math.cos(a) * out, Math.sin(a) * out, z]
    if (tier === 0) spindle(m, p, a, r.range(-1.3, -0.2), 0.065, 0.021, 0.5, [0.4, 0.4])
    else blade(m, p, a, -0.6, 0.09 + 0.05 * tier, 0.025 + 0.03 * tier, 0.7, 3, OVAL, { sway: [0.4, 0.4] })
  }, tier === 0 ? 0.8 : 0.6)
  const per = tier > 0 ? 2 : 1 + (b.pairs === 3 ? 16 : (b.pairs * 2 + 1) * 4)
  fill(c, per, (u, v, i) => {
    // away from the camera a third of the leaves cover the flanks, down to a ragged foot
    const skirt = tier > 0 && i % 3 === 0, s = skirt ? Math.sign(v - 0.5) * r.range(0.78, 1) : v * 2 - 1, deep = skirt ? r.range(0.1, 1.5) : r.next() ** 2, y = (s * w * 0.94) / 2, x = (u - 0.5) * L, z = Math.max(0.07, top(s) * (1 - 0.5 * deep)), out = s < 0 ? -PI / 2 : PI / 2
    const az = out + r.range(-1.9, 1.9) * (1.2 - Math.abs(s) * 0.5), size = r.range(0.8, 1.2) * (full ? 1 : 0.75)
    m.color(shade(r, dark, light, 0.95 - (skirt ? 0.35 : 0.8) * deep - 0.15 * Math.abs(s) + r.range(-0.3, 0.1)))
    if (tier === 0) { const px = X(Math.floor(u * n)), q: V3 = [px, y * 0.3, z * 0.72]; m.leaf([q, [x, y, z]], (t) => 0.007 * (1 - t), [1, 0, 0], { flat: true, sway: 0.5 }) }
    if (tier === 0) compound(m, [x, y, z], az, r.range(0, 0.6), b.leaf * size, b.pairs, b.leaflet * size, b.pairs === 3 ? 3 : 4)
    else kite(m, [x, y, z - 0.03], az, r.range(0.1, 0.7), (0.15 + 0.08 * tier) * size, (0.085 + 0.055 * tier) * size, 0.9, [0.5, 0.8])
  })
}

// ---- lettuce: rosettes 0.3 m apart
function lettuce(c: Ctx) {
  const { m, r, phase, tier, L, H } = c
  if (phase === 'stubble') return stubble(c, { rows: 1, gap: 0.3, r: 0.016, stalk: '#c8c088', litter: '#a9a262', bits: [0.1, 0.05] })
  const n = tier === 3 ? 19 : Math.round(L / 0.3), X = (i: number) => ((i + 0.5) / n - 0.5) * L, small = phase === 'sprout', R = small ? 0.035 : phase === 'young' ? 0.115 : 0.19
  const dark = '#587c36', light = phase === 'ripe' ? '#b6cc74' : '#a2c062', heart = '#d9e2a4'
  if (tier === 4 || (small && tier === 3)) return body(c, small ? 0.1 : R * 2.1, TENT, small && tier === 4 ? 3 : 4, small ? '#6b6a34' : '#3d6420', small ? '#86a548' : '#8fbc48', 0.2)
  /** A leaf of the rosette with a frilled edge. */
  const frill = (x: number, az: number, rise: number, len: number, wide: number, nu: number, nv: number, ring: number) => {
    let last: number[] | null = null
    const ca = Math.cos(az), sa = Math.sin(az), ph = r.next() * 9
    for (let j = 0; j <= nu; j++) {
      const t = j / nu, e = rise + (ring === 1 ? 0.75 : -0.75 * (1.2 - ring)) * t, d = (ring === 1 ? 0.26 * R : 0.015) + Math.cos(e) * len * t, z = Math.max(0.008, Math.sin(rise - 0.2 * t) * len * t), hw = wide * (0.5 + 0.22 * ring) * Math.sin(PI * (0.14 + 0.7 * t))
      const row: number[] = []
      for (let k = 0; k <= nv; k++) {
        const v = (k / nv) * 2 - 1, wave = Math.sin(k * 2.6 + ph + j * 1.9) * len * 0.09 * Math.abs(v) * t + v * v * hw * 0.35, across = v * hw, wrap = d - ring * v * v * hw * 0.7        // inner leaves wrap round the heart
        const col = shade(r, dark, light, 0.25 + 0.55 * t + 0.35 * ring, 0.05); if (Math.abs(v) < 0.3 && t < 0.75) col.lerp(other.set(heart), 0.45 * (1 - t))
        row.push(m.vert([x + ca * wrap - sa * across, sa * wrap + ca * across, Math.max(0.004, z + wave)], [-ca * 0.5 - sa * v * -0.5, -sa * 0.5 + ca * v * -0.5, 1], [col.r, col.g, col.b], t * 0.25))
      }
      if (last) for (let k = 0; k < nv; k++) m.tri(last[k], last[k + 1], row[k + 1]).tri(last[k], row[k + 1], row[k])
      last = row
    }
  }
  for (let i = 0; i < n; i++) {
    const x = X(i) + r.range(-0.012, 0.012), a0 = r.next() * 6, s = r.range(0.92, 1.06)
    if (small) { for (let k = 0; k < 4; k++) { m.color(shade(r, '#6fa53a', light, r.next())); blade(m, [x, 0, 0.012], a0 + k * PI / 2, 0.8, R * r.range(0.8, 1.2), R * 0.8, 0.6, tier === 0 ? 4 : 3, OVAL, { sway: [0, 0.1] }) } continue }
    if (tier === 3) {        // four facets a head: light crown, dark skirt
      const col = shade(r, '#7fae3e', light, r.next(), 0.1), crown = m.vert([x, 0, H * 0.9], [0, 0, 1], [col.r, col.g, col.b], 0.1), rim = [0, 1, 2, 3].map((k) => { const a = a0 + (k * PI) / 2; return m.vert([x + Math.cos(a) * R * 1.25, Math.sin(a) * R * 1.25, H * 0.12], [Math.cos(a) * 0.4, Math.sin(a) * 0.4, 1], [col.r * 0.7, col.g * 0.74, col.b * 0.62], 0.1) })
      for (let k = 0; k < 4; k++) m.tri(crown, rim[k], rim[(k + 1) % 4])
      continue
    }
    const rings: [number, number, number, number][] = tier === 0 ? (phase === 'young' ? [[6, 0.35, 1, 0], [5, 0.85, 0.85, 0.6]] : [[6, 0.3, 0.95, 0], [6, 0.75, 1.02, 0.5], [4, 1.2, 1.12, 1]]) : tier === 1 ? [[7, 0.3, 1, 0], [5, 1.1, 1.2, 0.8]] : [[4, 0.35, 1, 0.3], [2, 1.1, 1.2, 0.9]]
    rings.forEach(([count, rise, len, ring], q) => { for (let k = 0; k < count; k++) frill(x, a0 + q * 0.5 + (k * 2 * PI) / count, rise + r.range(-0.08, 0.08), R * 1.2 * len * s, R * [1.15, 1.35, 1.5][tier], tier === 0 ? 3 : tier === 1 ? 2 : 1, tier === 0 ? 3 : tier === 1 ? 1 : 1, ring) })
    if (tier === 0 && phase !== 'young') m.sway(0.05).color(shade(r, light, heart, 0.15, 0.04)).at([x, 0, H * 0.4], () => m.ball(R * 0.38, R * 0.38, H * 0.34, 6, 4, (px, py, pz) => 0.12 * Math.sin(px * 7 + pz * 5) * Math.cos(py * 6)))
  }
}

// ---- the catalogue
const DEFS: Record<string, CropDef> = {
  maize: { spec: { strip: 0.75, hMature: 2.3, lengths: [1, 1.6, 3, 5, 8] }, young: 0.75, floor: 0.42, grow: maize },
  wheat: { spec: { strip: 1, hMature: 0.9, lengths: [1, 1, 2, 4, 8] }, young: 0.28, floor: 0.4, grow: wheat },
  rice: { spec: { strip: 1, hMature: 1, lengths: [1, 1, 2, 4, 8] }, young: 0.35, floor: 0.4, grow: rice },
  soybean: { spec: { strip: 0.75, hMature: 0.9, lengths: [1, 1.5, 3, 5, 8] }, young: 0.32, floor: 0.4, grow: bush(SOY) },
  tomato: { spec: { strip: 1.5, hMature: 0.7, lengths: [1.2, 1.5, 2.4, 4.2, 7.2] }, young: 0.3, floor: 0.4, grow: bush(TOMATO) },
  lettuce: { spec: { strip: 0.45, hMature: 0.28, lengths: [0.9, 1.8, 3, 6, 9] }, young: 0.13, floor: 0.45, grow: lettuce },
  leafy: { spec: { strip: 0.6, hMature: 0.6, lengths: [1, 1.6, 3, 5, 8] }, young: 0.25, floor: 0.4, grow: bush(LEAFY) },
}
const nameOf = (crop: string) => (crop === 'soy' ? 'soybean' : crop in DEFS ? crop : 'leafy')
const SPROUT_H = 0.06, STUBBLE_H = 0.15

export const cropSpec = (crop: string): CropSpec => DEFS[nameOf(crop)].spec

const cache = new Map<string, Clump>()
export function cropClump(crop: string, phase: Phase, tier: Tier, variant: number): Clump {
  const name = nameOf(crop), v = tier > 3 ? 0 : variant % 3, key = `${name}:${phase}:${tier}:${v}`
  let hit = cache.get(key)
  if (!hit) {
    const d = DEFS[name], { strip, lengths, hMature } = d.spec, L = lengths[tier]
    const height = phase === 'sprout' ? SPROUT_H : phase === 'stubble' ? STUBBLE_H : phase === 'young' ? d.young : hMature
    const m = new Mesher()
    d.grow({ m, r: rng(name.length * 131 + phase.length * 17 + v * 7 + 1), phase, tier, L, W: strip, H: height, budget: Math.floor(LIMIT[tier] * L * strip) })
    const geometry = m.build()
    if (phase !== 'sprout' && phase !== 'stubble') shadeInside(geometry, height, Math.min(1, d.floor + [0, 0.1, 0.2, 0.2, 0.2][tier] + (phase === 'ripe' ? 0.15 : 0)))
    if (tier > 0) match(geometry, L, strip, meanColour(cropClump(name, phase, 0, 0).geometry, lengths[0], strip))
    geometry.userData.shared = true
    hit = { geometry, height }
    cache.set(key, hit)
  }
  return hit
}

// ---- one overall colour through all tiers
const SHADOWED = 0.93, SOIL = [0.32, 0.27, 0.2], CELL = 0.025
/** The mean colour of a field of this clump, seen at a slant (mean of square roots: as the eye averages, on screen). Every line of sight is named by the ground point it
 * ends on, so the clump tiles by wrapping round and the highest hit on a line is the visible one. */
function meanColour(g: THREE.BufferGeometry, L: number, W: number) {
  const P = g.attributes.position.array, N = g.attributes.normal.array, C = g.attributes.color.array, I = g.index!.array
  const nx = Math.round(L / CELL), ny = Math.round(W / CELL), top = new Float32Array(nx * ny).fill(-1), rgb = new Float32Array(nx * ny * 3)
  const u = (i: number) => (P[i * 3] + P[i * 3 + 2] * 0.7) / L * nx, v = (i: number) => (P[i * 3 + 1] + P[i * 3 + 2] * 0.95) / W * ny
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2], ax = u(a), ay = v(a), bx = u(b), by = v(b), cx = u(c), cy = v(c), d = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (Math.abs(d) < 1e-9) continue
    for (let y = Math.ceil(Math.min(ay, by, cy)); y <= Math.max(ay, by, cy); y++) for (let x = Math.ceil(Math.min(ax, bx, cx)); x <= Math.max(ax, bx, cx); x++) {
      const p = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / d, q = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / d, o = 1 - p - q
      if (p < 0 || q < 0 || o < 0) continue
      const z = o * P[a * 3 + 2] + p * P[b * 3 + 2] + q * P[c * 3 + 2], k = (((y % ny) + ny) % ny) * nx + (((x % nx) + nx) % nx)
      if (z <= top[k]) continue
      top[k] = z
      const lit = 0.5 + 0.5 * (o * N[a * 3 + 2] + p * N[b * 3 + 2] + q * N[c * 3 + 2])
      for (let j = 0; j < 3; j++) rgb[k * 3 + j] = Math.sqrt(lit * (o * C[a * 3 + j] + p * C[b * 3 + j] + q * C[c * 3 + j]))
    }
  }
  const sum = [0, 0, 0]; let bare = 0
  for (let k = 0; k < top.length; k++) if (top[k] < 0) bare++; else for (let j = 0; j < 3; j++) sum[j] += rgb[k * 3 + j]
  return { plant: sum.map((x) => x / top.length), bare: bare / top.length }
}
/** Scale the colours of a distance tier so that a field of it has the mean colour of the modelled plants,
 * less the shadows that only those cast: a change of tier must not show. */
function match(g: THREE.BufferGeometry, L: number, W: number, want: ReturnType<typeof meanColour>) {
  const have = meanColour(g, L, W), c = g.attributes.color
  const [r, gr, b] = [0, 1, 2].map((j) => THREE.MathUtils.clamp((SHADOWED * want.plant[j] + (want.bare - have.bare) * SOIL[j]) / Math.max(1e-4, have.plant[j]), 0.65, 1.6) ** 2)
  for (let i = 0; i < c.count; i++) c.setXYZ(i, c.getX(i) * r, c.getY(i) * gr, c.getZ(i) * b)
}
/** Ambient occlusion: from `floor` brightness at the soil to full light at the canopy top. */
function shadeInside(g: THREE.BufferGeometry, height: number, floor: number) {
  const p = g.attributes.position, c = g.attributes.color
  for (let i = 0; i < p.count; i++) { const k = floor + (1 - floor) * THREE.MathUtils.smoothstep(p.getZ(i) / height, 0, 0.85); c.setXYZ(i, c.getX(i) * k, c.getY(i) * k, c.getZ(i) * k) }
}

// ---- from the world model's section colour to a phase and a tint
type RGB3 = readonly [number, number, number]
const GREEN: RGB3 = [0.2, 0.55, 0.17], STRESSED: RGB3 = [0.58, 0.6, 0.2], DISEASED: RGB3 = [0.45, 0.36, 0.18], SOIL_DRY: RGB3 = [0.46, 0.34, 0.2], SOIL_WET: RGB3 = [0.3, 0.22, 0.13]
const RIPE: Record<string, RGB3> = { maize: [0.86, 0.74, 0.34], wheat: [0.9, 0.78, 0.4], soybean: [0.66, 0.52, 0.28], tomato: [0.8, 0.2, 0.14] }
const RIPE_OTHER: RGB3 = [0.85, 0.75, 0.4]
/** What a full measure of stress, disease and ripening does to a green leaf, and what is still missing on a crop just called ripe. */
const TINT_STRESS: RGB3 = [2.7, 1.4, 1.2], TINT_DISEASE: RGB3 = [2.1, 0.76, 0.95], TINT_RIPENING: RGB3 = [2.9, 1.45, 1.4], TINT_UNRIPE: RGB3 = [0.8, 1.02, 0.8]
const mix3 = (a: RGB3, b: RGB3, t: number): RGB3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

/** The model blends soil, green, stress, disease and ripening into one colour. Knowing the healthy colour of a
 * crop of this height, take that apart again: the smallest shares of stress, disease and ripening that explain
 * the rest, over the possible soil moistures (a young crop is mostly soil, which must not pass for disease). */
function explain(v: readonly number[], rel: number, ripe: RGB3) {
  const cover = Math.min(1, 1.15 * (1 - Math.exp(-3 * Math.min(1, rel) ** 1.43)))
  let best = { stress: 0, disease: 0, ripe: 0 }, bestCost = Infinity
  for (const wet of [0, 0.5, 1]) {
    const base = mix3(mix3(SOIL_DRY, SOIL_WET, wet), GREEN, cover), axes = [ripe, STRESSED, DISEASED].map((c) => c.map((x, k) => x - base[k])), w = [0, 0, 0]
    const left = [0, 1, 2].map((k) => v[k + 1] - base[k])
    for (let round = 0; round < 300; round++) axes.forEach((a, j) => {
      if (j === 0 && rel < 0.5) return             // nothing ripens before it has grown
      const len = a[0] ** 2 + a[1] ** 2 + a[2] ** 2, to = Math.min(1, Math.max(0, w[j] + (a[0] * left[0] + a[1] * left[1] + a[2] * left[2] - 0.0006) / len))
      for (let k = 0; k < 3; k++) left[k] -= (to - w[j]) * a[k]
      w[j] = to
    })
    const err = left[0] ** 2 + left[1] ** 2 + left[2] ** 2, cost = err + 0.0015 * (w[0] + w[1] + w[2])
    if (cost < bestCost) { bestCost = cost; best = err > 0.03 ? { stress: 0, disease: 0, ripe: 0 } : { ripe: w[0], stress: w[1], disease: w[2] } }      // a colour from elsewhere (a plan preview): no verdict
  }
  return best
}

export function readVisual(crop: string, v: readonly number[], tint: THREE.Color): { phase: Phase; height: number } | null {
  tint.setRGB(1, 1, 1)
  const h = v[0], name = nameOf(crop), { hMature } = DEFS[name].spec
  if (h <= 0.055) return null
  if (Math.abs(h - 0.15) < 0.005 && Math.abs(v[1] - 0.72) < 0.012 && Math.abs(v[2] - 0.62) < 0.012 && Math.abs(v[3] - 0.42) < 0.012) return { phase: 'stubble', height: h }
  const rel = h / hMature
  if (h <= 0.065) return { phase: 'sprout', height: h }
  const ripeRGB = RIPE[name] ?? RIPE_OTHER, x = explain(v, rel, ripeRGB)
  const mature = rel > 0.3 && Math.abs(v[1] - ripeRGB[0]) + Math.abs(v[2] - ripeRGB[1]) + Math.abs(v[3] - ripeRGB[2]) < 0.04
  const phase: Phase = mature || (rel > 0.3 && x.ripe > 0.6) ? 'ripe' : rel < 0.1 ? 'sprout' : rel < 0.5 ? 'young' : 'full'
  if (mature) return { phase, height: h }
  const apply = (t: RGB3, k: number) => { tint.r *= 1 + (t[0] - 1) * k; tint.g *= 1 + (t[1] - 1) * k; tint.b *= 1 + (t[2] - 1) * k }
  const over = (k: number, from: number) => Math.max(0, k - from) / (1 - from)       // small shares are noise
  apply(TINT_STRESS, over(x.stress, 0.08)); apply(TINT_DISEASE, over(x.disease, 0.1))
  if (name !== 'tomato' && name !== 'lettuce') {
    if (phase === 'ripe') apply(TINT_UNRIPE, 1 - (x.ripe - 0.6) / 0.4)
    else apply(TINT_RIPENING, over(x.ripe, name === 'maize' ? 0.14 : 0.04))       // maize pales a little in flower
  }
  return { phase, height: h }
}

// ---- weeds
/** A thistle-like broadleaf weed: ragged grey-green leaves around a reddish stem, pale lilac flower heads. */
export function weedPlant(variant: number): THREE.BufferGeometry {
  const m = new Mesher(), r = rng(700 + variant), h = 0.55 + 0.04 * (variant % 3)
  m.color('#8a4a3c').tube([[0, 0, 0], [0.012, 0.008, h * 0.5], [0, 0.015, h * 0.93]], (t) => 0.009 * (1 - 0.5 * t), 4, { cap: false, sway: (t) => t * 0.6 })
  for (let i = 0; i < 10; i++) {
    const f = i / 10, az = i * 2.4 + r.range(-0.2, 0.2), len = 0.27 * (1 - 0.62 * f) * r.range(0.9, 1.1)
    m.color(shade(r, '#5f8a5c', '#a9c49a', f + r.range(-0.1, 0.2)))
    // the ragged outline of the leaf: wide, narrow, wide
    blade(m, [0, 0, h * (0.05 + 0.8 * f)], az, 0.75, len, 0.115 * (1 - 0.45 * f), 1.4, 6, (t) => (t < 0.05 ? 0.25 : t > 0.99 ? 0 : [0.25, 1, 0.55, 0.95, 0.4][Math.round(t * 5)]), { sway: [0.2 + 0.3 * f, 0.5 + 0.4 * f] })
  }
  const head = (p: V3, s: number, seg: number) => m.at(p, () => {
    m.sway(0.7).color('#7f9a6a').lathe([[0.005, -0.03], [0.018, 0.005]], seg)
    m.color(shade(r, '#d9b8e0', '#f4e4f4', r.next())).lathe([[0.013, 0.004], [0.034, 0.03], [0.001, 0.036]], seg)
  }, [r.range(-0.3, 0.3), r.range(-0.3, 0.3), 0], s)
  head([0, 0.015, h], 1.35, 5)
  for (const a of [0.8, 3.4]) {
    const q: V3 = [Math.cos(a) * 0.09, Math.sin(a) * 0.09, h * 0.86]
    m.color('#8a5a44').tube([[0, 0.01, h * 0.62], q], 0.0035, 3, { cap: false, sway: 0.6 }); head([q[0], q[1], q[2] + 0.03], 1, 4)
  }
  return m.build()
}

// ---- model lab
const PHASES: readonly Phase[] = ['sprout', 'young', 'full', 'ripe', 'stubble']
function patch(crop: string, phase: Phase, tier: Tier, size: number, cols = Math.max(1, Math.round(size / cropSpec(crop).lengths[tier])), rows = Math.round(size / cropSpec(crop).strip)): THREE.Group {
  const { strip, lengths } = cropSpec(crop), L = lengths[tier], g = new THREE.Group(), n = tier < 4 ? 3 : 1
  const at: THREE.Matrix4[][] = [[], [], []], tints: number[][] = [[], [], []]
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = (i + 0.5 - cols / 2) * L, y = (j + 0.5 - rows / 2) * strip, v = Math.floor((hash2(x * 1.7, y * 2.3) * 0.5 + 0.5) * n) % n
    at[v].push(new THREE.Matrix4().makeRotationZ(hash2(y, x) > 0 ? PI : 0).setPosition(x, y, 0).scale(new THREE.Vector3(1, 1, 1 + 0.07 * hash2(x * 3.1, y)))); tints[v].push(1 + [0.08, 0.07, 0.05, 0.025, 0.015][tier] * hash2(y * 5.3, x))      // the larger the clump, the sooner a tint shows as a square
  }
  for (let v = 0; v < n; v++) {
    const mesh = new THREE.InstancedMesh(cropClump(crop, phase, tier, v).geometry, CROP, at[v].length)
    at[v].forEach((q, i) => { mesh.setMatrixAt(i, q); mesh.setColorAt(i, other.setScalar(tints[v][i])) })
    mesh.castShadow = tier === 0; mesh.receiveShadow = tier < 2
    g.add(mesh)
  }
  const soil = new THREE.Mesh(new THREE.PlaneGeometry(cols * L + 1, rows * strip + 1), new THREE.MeshStandardMaterial({ color: new THREE.Color(0.36, 0.265, 0.16).multiplyScalar(0.3), roughness: 1 }))
  soil.receiveShadow = true; g.add(soil)
  return g
}
/** Tiers 1 to 4 as beds of a real size next to each other: their flanks and ends, and whether the colours match. */
const beds = (crop: string, phase: Phase) => {
  const g = new THREE.Group(), rows = Math.round(6 / cropSpec(crop).strip)
  for (const tier of [1, 2, 3, 4] as const) { const p = patch(crop, phase, tier, 0, Math.round(16 / cropSpec(crop).lengths[tier]), rows); p.position.set(tier % 2 ? -8.7 : 8.7, tier < 3 ? -4.2 : 4.2, 0); g.add(p) }
  return g
}
export const lab: Record<string, () => THREE.Object3D> = {
  weed: () => { const g = new THREE.Group(); for (let v = 0; v < 3; v++) { const w = new THREE.Mesh(weedPlant(v), FOLIAGE); w.position.x = v * 0.6; w.castShadow = true; g.add(w) } return g },
}
/** The same crop healthy, short of water, diseased and half way to ripe, from the colours the world model would send. */
const health = (crop: string) => {
  const g = new THREE.Group(), { hMature } = cropSpec(crop), ripe = RIPE[crop] ?? RIPE_OTHER, tint = new THREE.Color()
  ;[GREEN, mix3(GREEN, STRESSED, 0.6), mix3(GREEN, DISEASED, 0.7), mix3(GREEN, ripe, 0.45), mix3(GREEN, ripe, 0.75), ripe].forEach((c, i) => {
    const look = readVisual(crop, [hMature, ...c, 0], tint)!, p = patch(crop, look.phase, 1, 4)
    p.traverse((o) => { const im = o as THREE.InstancedMesh; if (im.isInstancedMesh) for (let k = 0; k < im.count; k++) im.setColorAt(k, tint) })
    p.position.x = i * 6; g.add(p)
  })
  return g
}
for (const crop of Object.keys(DEFS)) for (const phase of PHASES) {
  const { lengths, strip } = cropSpec(crop)
  lab[`${crop}-${phase}`] = () => patch(crop, phase, 0, 0, Math.ceil(2 / lengths[0]), Math.max(1, Math.round(2.2 / strip)))
  lab[`health-${crop}`] = () => health(crop)
  lab[`beds-${crop}-${phase}`] = () => beds(crop, phase)
  for (const tier of [0, 1, 2, 3, 4] as const) lab[`patch-${crop}-${phase}-${tier}`] = () => patch(crop, phase, tier, tier < 2 ? 20 : 40)
}
