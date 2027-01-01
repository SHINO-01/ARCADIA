/** The farmstead (docks, store, workshop) and the neighbours' buildings, all generated.
 *
 * Everything flat with a pattern (walls, roofs) is one primitive, `panel`: a plane covered with ribs
 * (corrugated sheet, standing seams, battens, barrel tiles) and/or courses (shingles, weatherboards,
 * bricks) as real geometry, so it catches the light close up and still reads as texture from the map.
 * Walls, roofs, windows and furniture are all drawn in a "front frame": x to the right, z up, and the
 * outside towards -y; `side` turns that frame to the other faces of a block.
 *
 * The neighbourhood is a single Kit (one mesh per material) because it is always in view. Every yard
 * site is its own Kit, so sites out of view cost nothing. */
import * as THREE from 'three'
import { SURFACES, WIND, type Surface } from './materials'
import { Kit, Mesher, hash2, proxyBox, rng, type RGB, type Rng, type V3 } from './mesh'

export interface Site { id: string; kind: string; x: number; y: number }
export interface Obstacle { kind: string; area_m2: number; lnglat: number[][] }
type K = Kit<Surface>
type Ground = (x: number, y: number) => number
const PI = Math.PI, BASE = 0.6                        // foundations reach this far below the ground
const newKit = (): K => { const k = new Kit<Surface>(); for (const s of Object.keys(SURFACES) as Surface[]) k.on(s); return k }

// ---- panels: one plane, its pattern in real relief
interface Cover {
  mat: Surface; c: THREE.Color
  /** ribs up the plane: spacing and a [position 0..1, height] profile */ rib?: { p: number; at: readonly (readonly [number, number])[] }
  /** courses across it: spacing, how far the lower edge stands out, the length of one tile or board */ row?: { p: number; step: number; tile?: number }
  /** colour variation per tile or rib */ vary?: number
  /** how dark the foot of the wall is (splashed soil) */ dirt?: number
}
const col = (c: RGB) => new THREE.Color(c)
const plain = (c: RGB, dirt = 0.22): Cover => ({ mat: 'matte', c: col(c), dirt })
const sheet = (c: RGB, p = 0.3, mat: Surface = 'matte', d = 0.035): Cover => ({ mat, c: col(c), dirt: 0.25, vary: 0.05, rib: { p, at: p > 0.4 ? [[0, 0], [0.6, 0], [0.75, d * 1.4], [1, 0]] : [[0, 0], [0.45, 0], [0.55, d], [0.9, d], [1, 0]] } })
const seam = (c: RGB, p = 0.5): Cover => ({ mat: 'paint', c: col(c), vary: 0.04, rib: { p, at: [[0, 0], [0.93, 0], [0.935, 0.04], [0.995, 0.04], [1, 0]] } })
const batten = (c: RGB, p = 0.42): Cover => ({ mat: 'matte', c: col(c), dirt: 0.35, vary: 0.13, rib: { p, at: [[0, 0], [0.84, 0], [0.845, 0.028], [0.995, 0.028], [1, 0]] } })
const lap = (c: RGB, p = 0.28): Cover => ({ mat: 'matte', c: col(c), dirt: 0.2, vary: 0.04, row: { p, step: 0.028 } })
const brick = (c: RGB, p = 0.2, tile = 0.42): Cover => ({ mat: 'matte', c: col(c), dirt: 0.15, vary: 0.22, row: { p, step: 0.012, tile } })
const shingle = (c: RGB, p = 0.36, tile = 0.72): Cover => ({ mat: 'matte', c: col(c), vary: 0.12, row: { p, step: 0.035, tile } })
const barrel = (c: RGB): Cover => ({ mat: 'matte', c: col(c), vary: 0.24, rib: { p: 0.36, at: [[0, 0], [0.32, 0.085], [0.68, 0.085], [1, 0]] }, row: { p: 0.85, step: 0.04 } })

function quad(m: Mesher, a: V3, b: V3, c: V3, d: V3, col: THREE.Color, lo = 1, hi = lo) {
  const ux = c[0] - a[0], uy = c[1] - a[1], uz = c[2] - a[2], vx = d[0] - b[0], vy = d[1] - b[1], vz = d[2] - b[2]
  const n: V3 = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
  const L = [col.r * lo, col.g * lo, col.b * lo] as const, H = [col.r * hi, col.g * hi, col.b * hi] as const
  const i = m.vert(a, n, L), j = m.vert(b, n, L), k = m.vert(c, n, H), l = m.vert(d, n, H)
  m.tri(i, j, k).tri(i, k, l)
}
/** Cover the region x0..x1, z0..z1 of the front frame; its top edge may be shorter (X0..X1), as on gables and hips. */
function panel(k: K, r: { x0: number; x1: number; z0: number; z1: number; X0?: number; X1?: number }, s: Cover, seed = 0) {
  const m = k.on(s.mat), H = r.z1 - r.z0, X0 = r.X0 ?? r.x0, X1 = r.X1 ?? r.x1
  if (H < 0.01 || r.x1 - r.x0 < 0.01) return
  const L = (z: number) => r.x0 + ((X0 - r.x0) * (z - r.z0)) / H, R = (z: number) => r.x1 + ((X1 - r.x1) * (z - r.z0)) / H
  const top = (x: number) => (x < X0 - 1e-6 ? r.z0 + ((x - r.x0) / (X0 - r.x0)) * H : x > X1 + 1e-6 ? r.z0 + ((r.x1 - x) / (r.x1 - X1)) * H : r.z1)
  const relief = (x: number) => { if (!s.rib) return 0; const t = x / s.rib.p - Math.floor(x / s.rib.p + 1e-6), q = s.rib.at; for (let i = 1; i < q.length; i++) if (t <= q[i][0]) return q[i - 1][1] + ((q[i][1] - q[i - 1][1]) * Math.max(0, t - q[i - 1][0])) / (q[i][0] - q[i - 1][0]); return 0 }
  const foot = (z: number) => 1 - (s.dirt ?? 0) * Math.exp(-Math.max(0, z) / 0.45)
  const step = s.row?.step ?? 0, p = s.row?.p ?? 0
  // without courses the wall is cut once, near the ground, so that the splash of soil fades out
  const rows: number[] = []
  if (p) for (let i = Math.floor(r.z0 / p + 1e-4); i * p < r.z1 - 0.01; i++) rows.push(Math.max(r.z0, i * p))
  else { rows.push(r.z0); if (s.dirt && r.z0 < 0.3 && r.z1 > 1.2) rows.push(0.7) }
  rows.forEach((lo, i) => {
    const hi = rows[i + 1] ?? r.z1, xa = L(lo), xb = R(lo), xs = [xa, L(hi), R(hi), xb]
    if (s.rib) for (let j = Math.floor(xa / s.rib.p); j * s.rib.p < xb; j++) for (const q of s.rib.at.slice(1)) xs.push((j + q[0]) * s.rib.p)
    const tile = s.row?.tile, shift = tile ? (hash2(i, seed) * 0.5 + (i % 2) * 0.5) * tile : 0
    if (tile) for (let j = Math.ceil((xa - shift) / tile); j * tile + shift < xb; j++) xs.push(j * tile + shift)
    xs.sort((a, b) => a - b)
    for (let j = 0; j + 1 < xs.length; j++) {
      const a = Math.max(xa, xs[j]), b = Math.min(xb, xs[j + 1])
      if (b - a < 1e-3) continue
      const ta = Math.min(hi, top(a)), tb = Math.min(hi, top(b)), mid = (a + b) / 2
      if (ta - lo < 1e-4 && tb - lo < 1e-4) continue
      const unit = tile ? j : s.rib ? Math.floor(mid / s.rib.p) : 0
      const v = 1 + (s.vary ?? 0) * hash2(unit + seed * 3.7, i * 1.3 + seed), ha = relief(a + 1e-6), hb = relief(b - 1e-6)
      quad(m, [a, -ha - step, lo], [b, -hb - step, lo], [b, -hb, tb], [a, -ha, ta], s.c, v * foot(lo), v * foot(hi) * (step ? 0.84 : 1))      // boards and tiles darken under the one above
    }
    if (step) { const h = step + (s.rib ? 0.05 : 0); quad(m, [xa, 0, lo], [xb, 0, lo], [xb, -h, lo], [xa, -h, lo], s.c, 0.55) }
  })
}
/** A bar from its extents, without the face towards +y (that one is against a wall). */
function bar(m: Mesher, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, c: THREE.Color, back = false) {
  quad(m, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], c)
  quad(m, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], c); quad(m, [x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], c)
  quad(m, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], c); quad(m, [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0], c, 0.8)
  if (back) quad(m, [x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], c)
}
/** Run `fn` in the front frame of side i of an L x W block: 0 front, 1 right, 2 back, 3 left. */
const side = (k: K, L: number, W: number, i: number, fn: (len: number) => void) => k.at([[0, L / 2, 0, -L / 2][i], [-W / 2, 0, W / 2, 0][i], 0], () => fn(i % 2 ? W : L), [0, 0, (i * PI) / 2])

// ---- walls with real openings
interface Hole { x: number; z: number; w: number; h: number; fill?: () => void }
const REVEAL = 0.13
/** A wall centred on x = 0 with recessed openings; each `fill` draws in the opening's own frame (bottom centre). */
function wall(k: K, len: number, h: number, s: Cover, holes: Hole[] = [], z0 = 0, seed = 1) {
  let x = -len / 2
  for (const o of [...holes].sort((a, b) => a.x - b.x)) {
    const a = o.x - o.w / 2, b = o.x + o.w / 2, t = o.z + o.h, m = k.on('matte'), D = REVEAL
    panel(k, { x0: x, x1: a, z0, z1: h }, s, seed); panel(k, { x0: a, x1: b, z0, z1: o.z }, s, seed); panel(k, { x0: a, x1: b, z0: t, z1: h }, s, seed)
    quad(m, [a, 0, o.z], [b, 0, o.z], [b, D, o.z], [a, D, o.z], s.c, 0.8); quad(m, [a, D, t], [b, D, t], [b, 0, t], [a, 0, t], s.c, 0.5)
    quad(m, [a, 0, o.z], [a, D, o.z], [a, D, t], [a, 0, t], s.c, 0.7); quad(m, [b, D, o.z], [b, 0, o.z], [b, 0, t], [b, D, t], s.c, 0.7)
    if (o.fill) k.at([o.x, 0, o.z], o.fill)
    x = b
  }
  panel(k, { x0: x, x1: len / 2, z0, z1: h }, s, seed)
}
const GLASS_LO = col('#1b2830'), GLASS_HI = col('#6d8796'), BLIND = col('#d9d3c2'), DARK = col('#2a2724'), STEEL = col('#b9bec2'), WOOD = col('#8a6a48'), CONCRETE = col('#a9a59a')
const TRIM = 0.09
/** A window: recessed glass with a sky gradient, glazing bars, casing, a proud sill, perhaps shutters or a half-drawn blind. */
function pane(k: K, w: number, h: number, o: { trim: THREE.Color; cols?: number; rows?: number; shutter?: THREE.Color; blind?: number; plain?: boolean }) {
  const x = w / 2, g = k.on('glass'), m = k.on('matte'), D = REVEAL - 0.03, cut = h * (1 - (o.blind ?? 0))
  quad(g, [-x, D, 0], [x, D, 0], [x, D, cut], [-x, D, cut], GLASS_LO, 1, 1.9)
  if (o.blind) quad(g, [-x, D, cut], [x, D, cut], [x, D, h], [-x, D, h], BLIND, 0.8, 0.55); else quad(g, [-x, D - 0.002, h * 0.62], [x, D - 0.002, h * 0.45], [x, D - 0.002, h], [-x, D - 0.002, h], GLASS_HI, 0.45, 0.8)
  const cols = o.cols ?? 2, rows = o.rows ?? 1
  for (let i = 1; i < cols; i++) { const c = -x + (w * i) / cols; bar(m, c - 0.025, c + 0.025, D - 0.05, D, 0, h, o.trim) }
  for (let i = 1; i < rows; i++) { const c = (h * i) / rows; bar(m, -x, x, D - 0.04, D, c - 0.02, c + 0.02, o.trim) }
  if (o.plain) return
  const t = TRIM
  bar(m, -x - t, -x + 0.02, -0.03, 0, -0.02, h + t, o.trim); bar(m, x - 0.02, x + t, -0.03, 0, -0.02, h + t, o.trim); bar(m, -x - t - 0.03, x + t + 0.03, -0.045, 0, h, h + t + 0.02, o.trim)
  bar(m, -x - t - 0.05, x + t + 0.05, -0.1, 0.05, -0.08, 0, o.trim)
  if (o.shutter) for (const s of [-1, 1]) {
    const c = s * (x + t + w * 0.24), a = w * 0.22; bar(m, c - a, c + a, -0.045, 0, 0, h, o.shutter)
    for (let i = 0; i < 3; i++) bar(m, c - a * 0.72, c + a * 0.72, -0.062, -0.045, h * (0.08 + i * 0.3), h * (0.31 + i * 0.3), o.shutter)
  }
}
function door(k: K, w: number, h: number, c: THREE.Color, trim: THREE.Color, glazed = false) {
  const m = k.on('matte'), x = w / 2, D = REVEAL - 0.04
  quad(m, [-x, D, 0], [x, D, 0], [x, D, h], [-x, D, h], c, 0.85, 1)
  for (const s of [-1, 1]) for (const [a, b] of [[0.08, 0.42], [0.5, 0.92]]) {
    const cx = s * w * 0.23, r = w * 0.17
    if (glazed && a > 0.4) quad(k.on('glass'), [cx - r, D - 0.004, h * a], [cx + r, D - 0.004, h * a], [cx + r, D - 0.004, h * b], [cx - r, D - 0.004, h * b], GLASS_LO, 1, 2)
    else bar(m, cx - r, cx + r, D - 0.02, D, h * a, h * b, c)
  }
  k.on('metal').color('#c9b46a').at([w * 0.4, D - 0.05, h * 0.47], () => k.on('metal').ball(0.035, 0.035, 0.035, 6, 4))
  bar(m, -x - TRIM, -x + 0.02, -0.03, 0, 0, h + TRIM, trim); bar(m, x - 0.02, x + TRIM, -0.03, 0, 0, h + TRIM, trim); bar(m, -x - 0.13, x + 0.13, -0.05, 0, h, h + 0.12, trim)
}
/** A sectional garage door with raised panels, or a ribbed roller door. */
function bigDoor(k: K, w: number, h: number, c: THREE.Color, roller = false) {
  const m = k.on('matte'), x = w / 2, D = REVEAL - 0.02
  if (roller) { k.at([0, D, 0], () => panel(k, { x0: -x, x1: x, z0: 0, z1: h }, { mat: 'paint', c, dirt: 0.3, row: { p: 0.12, step: 0.02 } })); return }
  quad(m, [-x, D, 0], [x, D, 0], [x, D, h], [-x, D, h], c, 0.8, 0.95)
  const n = Math.max(2, Math.round(w / 0.62))
  for (let j = 0; j < 4; j++) for (let i = 0; i < n; i++) {
    const a = -x + ((i + 0.1) * w) / n, b = a + (0.8 * w) / n, z = ((j + 0.14) * h) / 4, t = z + (0.72 * h) / 4
    if (j === 3) quad(k.on('glass'), [a, D - 0.004, z], [b, D - 0.004, z], [b, D - 0.004, t], [a, D - 0.004, t], GLASS_LO, 1, 2); else bar(m, a, b, D - 0.02, D, z, t, c)
  }
}
/** A boarded barn door in its frame, braced corner to corner. */
function braced(k: K, w: number, h: number, c: THREE.Color, trim: THREE.Color, y = 0) {
  const m = k.on('matte'), x = w / 2, t = 0.13, e = y - 0.05
  k.at([0, e, 0], () => panel(k, { x0: -x, x1: x, z0: 0, z1: h }, { mat: 'matte', c, dirt: 0.35, vary: 0.1, rib: { p: 0.27, at: [[0, 0], [0.9, 0.008], [1, 0]] } }))
  for (const s of [-1, 1]) bar(m, s * x - t / 2, s * x + t / 2, e - 0.04, y, 0, h, trim)
  for (const z of [0, h / 2 - t / 2, h - t]) bar(m, -x, x, e - 0.035, e, z, z + t, trim)
  for (const z of [t, h / 2 + t / 2]) for (const s of [-1, 1]) {        // the X in each half
    const H = h / 2 - 1.5 * t, L = Math.hypot(w - t, H), a = Math.atan2(H, w - t)
    m.at([0, e - 0.012 - (s > 0 ? 0.006 : 0), z + H / 2], () => bar(m, -L / 2, L / 2, -0.012, 0, -t * 0.42, t * 0.42, trim), [0, -s * a, 0])
  }
}

// ---- roofs
interface Roof { L: number; W: number; h: number; over: number; rake: number; pitch: number; kind: 'gable' | 'hip' | 'gambrel'; skin: Cover; trim: THREE.Color; gutter?: boolean }
const THICK = 0.12
/** The outline of a gable from the top of the wall: [half width, height] pairs up to the ridge. */
const gableOf = (r: Pick<Roof, 'W' | 'pitch' | 'kind'>): [number, number][] => {
  const w = r.W / 2
  return r.kind === 'gambrel' ? [[w, 0], [w * 0.62, w * 0.62], [0, w * 0.95]] : [[w, 0], [0, w * r.pitch]]
}
/** A roof over an L x W block with walls h high, ridge along x: covering, soffit, fascia, barge boards, ridge, gutters. Returns the ridge height. */
function roof(k: K, r: Roof, seed = 1): number {
  const m = k.on('matte'), g = gableOf(r), lx = r.L / 2 + r.rake, ridge = r.h + g[g.length - 1][1] + THICK
  const run = r.W / 2 + r.over
  const slope = (hx: number, inset: number, i: number) => {                // the planes on one side, bottom to top
    for (let j = 0; j + 1 < g.length; j++) {
      const a = Math.atan2(g[j + 1][1] - g[j][1], g[j][0] - g[j + 1][0]), low = j === 0 ? r.over : 0
      const S = Math.hypot(g[j + 1][1] - g[j][1], g[j][0] - g[j + 1][0]) + low / Math.cos(a), y = j === 0 ? run : g[j][0]
      k.at([0, -y, r.h + g[j][1] - low * Math.tan(a) + THICK], () => {
        panel(k, { x0: -hx, x1: hx, z0: 0, z1: S, X0: -hx + inset, X1: hx - inset }, r.skin, seed + i * 7 + j)
        quad(m, [hx, THICK, 0], [-hx, THICK, 0], [-hx + inset, THICK, S], [hx - inset, THICK, S], r.trim, 0.6)
        if (j === 0) bar(m, -hx, hx, -0.01, THICK + 0.06, -0.03, 0, r.trim)
        if (!inset) for (const s of [-1, 1]) bar(m, s * hx - 0.03, s * hx + 0.03, -0.045, THICK + 0.05, -0.02, S + (j ? 0.02 : 0), r.trim, true)
      }, [-(PI / 2 - a), 0, 0])
    }
    if (r.gutter) {
      const z = r.h - r.over * r.pitch + 0.05, t = k.on('paint').color(r.trim, 0.95)
      t.tube([[-hx, -run - 0.06, z], [hx, -run - 0.06, z]], 0.06, 6)
      if (i % 2 === 0) for (const s of [-1, 1]) t.tube([[s * (r.L / 2 - 0.08), -run - 0.04, z], [s * (r.L / 2 - 0.08), -r.W / 2 - 0.06, z - 0.32], [s * (r.L / 2 - 0.08), -r.W / 2 - 0.06, 0]], 0.035, 5, { cap: false })
    }
  }
  const cap = (p: V3[]) => k.on(r.skin.mat).color(r.skin.c, 0.82).tube(p, r.skin.rib && r.skin.row ? 0.12 : 0.07, 6)
  if (r.kind === 'hip') {
    const eave = r.h - r.over * r.pitch + THICK, x = r.L / 2 + r.over, e = Math.max(0, x - run)
    k.at([0, 0, 0], () => slope(x, run, 0)); k.at([0, 0, 0], () => slope(x, run, 2), [0, 0, PI])
    for (const s of [-1, 1]) k.at([s * (r.L / 2 - r.W / 2), 0, 0], () => slope(run, run, s + 2), [0, 0, (s * PI) / 2])
    cap([[-e, 0, ridge], [e + 0.001, 0, ridge]]); for (const s of [-1, 1]) for (const t of [-1, 1]) cap([[s * x, t * run, eave + 0.02], [s * e, 0, ridge]])
  } else {
    slope(lx, 0, 0); k.at([0, 0, 0], () => slope(lx, 0, 2), [0, 0, PI])
    cap([[-lx, 0, ridge], [lx, 0, ridge]])
  }
  return ridge
}
/** The wall between the eaves and the ridge, drawn in the frame of an end wall. */
const gableWall = (k: K, r: Pick<Roof, 'W' | 'pitch' | 'kind'>, h: number, s: Cover) => {
  const g = gableOf(r)
  for (let j = 0; j + 1 < g.length; j++) panel(k, { x0: -g[j][0], x1: g[j][0], z0: h + g[j][1], z1: h + g[j + 1][1] + (j + 2 === g.length ? THICK * 0.7 : 0), X0: -g[j + 1][0], X1: g[j + 1][0] }, s, 3)
}
/** A single slope, low edge at the front (y = 0, z = 0 of the current frame), rising backwards over `run`. */
function lean(k: K, L: number, run: number, pitch: number, skin: Cover, trim: THREE.Color, seed = 1) {
  const m = k.on('matte'), a = Math.atan(pitch), S = run / Math.cos(a), x = L / 2, t = THICK * 0.8
  k.at([0, 0, 0], () => {
    panel(k, { x0: -x, x1: x, z0: 0, z1: S }, skin, seed)
    quad(m, [x, t, 0], [-x, t, 0], [-x, t, S], [x, t, S], trim, 0.7)
    bar(m, -x, x, -0.01, t + 0.05, -0.03, 0, trim); for (const s of [-1, 1]) bar(m, s * x - 0.03, s * x + 0.03, -0.045, t + 0.04, -0.02, S, trim, true)
    quad(m, [x, 0, S], [-x, 0, S], [-x, t, S], [x, t, S], trim)
  }, [-(PI / 2 - a), 0, 0])
}
/** The plinth a building stands on: a little proud of the walls, deep enough for a slope. */
const plinth = (k: K, L: number, W: number, z: number, deep: number, c = CONCRETE, out = 0.05) => { const m = k.on('matte'); bar(m, -L / 2 - out, L / 2 + out, -W / 2 - out, W / 2 + out, -deep, z, c, true) }

// ---- farm things: wheels, a tractor, a pickup, bales, pallets, drums
function wheel(k: K, r: number, w: number, rim: RGB, seg = 12) {                // axle along y, centred
  k.at([0, w / 2, 0], () => {
    k.on('rubber').color('#23221f').lathe([[r * 0.6, 0], [r, w * 0.14], [r, w * 0.86], [r * 0.6, w]], seg)
    k.on('paint').color(rim).lathe([[0, w * 0.26], [r * 0.5, w * 0.36], [r * 0.62, w * 0.02]], seg, { sharp: true })
    k.on('paint').color(rim).lathe([[r * 0.62, w * 0.98], [r * 0.5, w * 0.64], [0, w * 0.74]], seg, { sharp: true })
  }, [PI / 2, 0, 0])
}
/** Extrude a side view (x forward, z up; counter-clockwise) across y. */
const profile = (m: Mesher, pts: readonly (readonly [number, number])[], w: number, y = 0) => m.at([0, y + w / 2, 0], () => m.prism(pts, w), [PI / 2, 0, 0])
function tractor(k: K, c: RGB, s = 1) {                                          // about 3.6 x 1.8 x 2.6 m, facing +x
  k.at([0, 0, 0], () => {
    const p = k.on('paint').color(c), r = k.on('rubber'), g = k.on('glass')
    p.at([0.95, 0, 0.72], () => p.box(1.55, 0.66, 0.62, { bevel: 0.1 })); p.at([1.5, 0, 0.62], () => p.box(0.5, 0.6, 0.62, { bevel: 0.08 }))
    r.color('#2c2b29').at([0.7, 0, 0.45], () => r.box(1.7, 0.45, 0.35)); r.at([1.74, 0, 0.72], () => r.box(0.04, 0.46, 0.4))
    g.color('#2f424c').at([-0.45, 0, 1.2], () => g.box(1.15, 1.02, 1.0, { bevel: 0.06 })); p.at([-0.45, 0, 2.2], () => p.box(1.35, 1.2, 0.13, { bevel: 0.05 }))
    for (const x of [-1.02, 0.12]) for (const y of [-0.52, 0.52]) p.at([x, y, 1.1], () => p.box(0.07, 0.07, 1.12))
    p.at([-0.45, 0, 0.85], () => p.box(1.2, 1.0, 0.38, { bevel: 0.04 }))
    for (const y of [-0.74, 0.74]) { p.at([-0.75, y, 1.36], () => p.box(1.15, 0.42, 0.08, { bevel: 0.03 })); k.at([-0.75, y, 0.72], () => wheel(k, 0.72, 0.42, '#d8c24a')); k.at([1.25, y * 0.93, 0.45], () => wheel(k, 0.45, 0.28, '#d8c24a', 10)) }
    k.on('metal').color('#3a3a3a').tube([[1.0, -0.28, 1.3], [1.0, -0.28, 2.15]], 0.04, 6)
    for (const y of [-0.22, 0.22]) k.on('glow').color('#fff6d8').at([1.76, y, 1.08], () => k.on('glow').box(0.02, 0.12, 0.08))
  }, [0, 0, 0], s)
}
function pickup(k: K, c: RGB) {                                                  // 5.0 x 1.85 x 1.75 m, facing +x
  const p = k.on('paint').color(c), g = k.on('glass').color('#22323a'), r = k.on('rubber')
  profile(p, [[-2.45, 0.42], [2.3, 0.4], [2.48, 0.55], [2.46, 0.92], [2.3, 1.02], [1.05, 1.1], [-2.45, 1.08]], 1.8)
  profile(g, [[-0.62, 1.05], [1.1, 1.05], [0.5, 1.66], [-0.52, 1.68]], 1.62); profile(p, [[-0.5, 1.66], [0.48, 1.64], [0.4, 1.74], [-0.42, 1.75]], 1.52)
  for (const y of [-0.8, 0.8]) { p.tube([[1.12, y, 1.08], [0.5, y * 0.97, 1.68]], 0.035, 4); p.at([-0.57, y, 1.06], () => p.box(0.12, 0.06, 0.64)); p.at([0.2, y, 1.06], () => p.box(0.07, 0.05, 0.62)) }
  r.color('#1f1e1c').at([-1.55, 0, 1.075], () => r.box(1.65, 1.5, 0.02)); r.at([0, 0, 0.3], () => r.box(4.7, 1.6, 0.16))
  for (const x of [-1.5, 1.55]) for (const y of [-0.82, 0.82]) k.at([x, y, 0.37], () => wheel(k, 0.37, 0.24, '#aab0b4', 10))
  for (const y of [-0.68, 0.68]) { k.on('glow').color('#f4f1e2').at([2.46, y, 0.72], () => k.on('glow').box(0.04, 0.3, 0.14)); k.on('glow').color('#9c1f18').at([-2.45, y * 1.18, 0.72], () => k.on('glow').box(0.03, 0.12, 0.3)) }
}
function bale(k: K, r: number, w: number, wrap: RGB | null, seed: number) {      // round bale lying along y, resting on z = 0
  const m = k.on(wrap ? 'paint' : 'matte').color(wrap ?? '#b39a62', 1 + hash2(seed, 2) * 0.12)
  m.at([0, w / 2, r], () => m.lathe([[0, 0], [r * 0.5, -0.03], [r * 0.94, 0.02], [r, 0.09], [r * 1.01, w / 2], [r, w - 0.09], [r * 0.94, w - 0.02], [r * 0.5, w + 0.03], [0, w]], 12), [PI / 2, hash2(seed, 5), 0])
  if (!wrap) { m.color('#8a7444'); for (const y of [-0.3, 0, 0.3]) m.at([0, y * w + 0.02, r], () => m.lathe([[r * 1.022, 0], [r * 1.022, 0.035]], 12), [PI / 2, 0, 0]) }
}
function pallet(k: K, s = 1.2, d = 0.8) {                                       // 0.14 m high
  const m = k.on('matte').color('#b08b5a')
  for (const y of [-1, 0, 1]) m.at([0, (y * (d - 0.1)) / 2, 0], () => m.box(s, 0.1, 0.1))
  for (let i = 0; i < 6; i++) m.at([(i - 2.5) * (s / 6), 0, 0.1], () => m.color('#b08b5a', 0.9 + 0.12 * (i % 3)).box(s / 7.5, d, 0.025))
}
function sacks(k: K, layers: number, c: RGB, seed: number) {                     // seed bags stacked crosswise on a pallet
  pallet(k); const m = k.on('matte')
  for (let z = 0; z < layers; z++) for (let i = 0; i < 4; i++) {
    const x = (i % 2 ? 1 : -1) * 0.29 + hash2(seed + i, z) * 0.03, y = (i < 2 ? 1 : -1) * 0.2 + hash2(z, seed - i) * 0.02
    m.color(c, 0.94 + 0.08 * hash2(i, z + seed)).at([x, y, 0.21 + z * 0.15], () => m.ball(0.3, 0.2, 0.095, 10, 6, (a, b, q) => 0.18 * (a * a + b * b - q * q) * Math.abs(a * b) * 2.2), [0, 0, hash2(i, z) * 0.08])
    m.color('#3f7d3a').at([x, y, 0.285 + z * 0.15], () => m.box(0.24, 0.16, 0.022, { bevel: 0.008 }), [0, 0, hash2(i, z) * 0.08])
  }
}
function crate(k: K, w: number, d: number, h: number, c: RGB = '#a9824f', fill?: RGB) {   // slatted bulk crate
  const m = k.on('matte'), n = Math.max(3, Math.round(h / 0.16))
  for (const x of [-1, 1]) for (const y of [-1, 1]) m.color(c, 0.8).at([(x * (w - 0.07)) / 2, (y * (d - 0.07)) / 2, 0], () => m.box(0.07, 0.07, h))
  for (let i = 0; i < n; i++) { m.color(c, 0.92 + 0.1 * hash2(i, w * 9)); const z = 0.04 + (i * (h - 0.05)) / n, t = ((h - 0.05) / n) * 0.8; for (const s of [-1, 1]) { m.at([0, (s * d) / 2, z], () => m.box(w, 0.025, t)); m.at([(s * w) / 2, 0, z], () => m.box(0.025, d, t)) } }
  m.color(fill ?? '#4a3a26').at([0, 0, fill ? h * 0.82 : 0.05], () => m.box(w - 0.05, d - 0.05, 0.02))
  if (fill) for (let i = 0; i < 24; i++) m.color(fill, 0.85 + 0.2 * hash2(i, 3)).at([hash2(i, 1) * (w / 2 - 0.1), hash2(1, i) * (d / 2 - 0.1), h * 0.86], () => m.ball(0.07, 0.07, 0.06, 6, 4))
}
function drum(k: K, c: RGB, r = 0.29, h = 0.88, seg = 16) {
  const p = k.on('paint').color(c); p.lathe([[r - 0.02, 0], [r, 0.02], [r, h * 0.32], [r + 0.015, h * 0.335], [r, h * 0.35], [r, h * 0.64], [r + 0.015, h * 0.655], [r, h * 0.67], [r, h - 0.02], [r - 0.02, h], [r - 0.03, h - 0.02], [0, h - 0.02]], seg)
}

// ================================================================ the neighbours
/** One building's place: its box (L along x, W along y, front towards -y), dice, the ground under it and free space around it. */
interface Plot { L: number; W: number; r: Rng; n: number; g: Ground; deep: number; clear: (x: number, y: number, rad: number) => boolean }
interface Block { L: number; W: number; h: number; kind: Roof['kind']; pitch: number; over: number; rake: number; wall: Cover; end?: Cover; roof: Cover; trim: THREE.Color; gutter?: boolean }
/** Four walls with openings and a roof. `holes(i)` lists the openings of side i, or null for a side that is hidden. Returns the ridge height. */
function block(k: K, b: Block, holes: (i: number, len: number) => Hole[] | null, seed: number): number {
  for (let i = 0; i < 4; i++) side(k, b.L, b.W, i, (len) => {
    const hs = holes(i, len)
    if (!hs) return
    wall(k, len, b.h + 0.03, b.wall, hs, 0, seed + i)
    if (i % 2 && b.kind !== 'hip') gableWall(k, b, b.h + 0.03, b.end ?? b.wall)
    if (b.wall.row && !b.wall.row.tile) for (const s of [-1, 1]) bar(k.on('matte'), (s * len) / 2 - 0.07, (s * len) / 2 + 0.07, -0.04, 0, 0, b.h, b.trim)   // corner boards
  })
  return roof(k, { ...b, skin: b.roof }, seed)
}
const post = (m: Mesher, x: number, y: number, z0: number, z1: number, t: number, c: THREE.Color) => bar(m, x - t / 2, x + t / 2, y - t / 2, y + t / 2, z0, z1, c, true)
function shrub(k: K, r: number, h: number, seed: number) {
  // a dark core under a coat of leaf sprays that stand off it, so the outline is ragged
  const m = k.on('matte'), c = col(['#4c6234', '#5f7440', '#415834', '#6b7b4a'][seed & 3]), H = h * 0.56, z = h * 0.46
  m.color(c, 0.62).at([0, 0, z], () => m.ball(r * 0.88, r * 0.88, H * 0.9, 8, 5))
  for (let i = 0; i < 38; i++) {
    const u = ((i + 0.5) / 38) * 1.75 - 0.75, a = i * 2.39996 + seed, q = Math.sqrt(1 - Math.min(1, u * u)), d: V3 = [Math.cos(a) * q, Math.sin(a) * q, u], w = 0.39 * r * (1 + 0.35 * hash2(i, seed)), out = 0.9 + 0.13 * hash2(seed, i)
    const o: V3 = [d[0] * r * out, d[1] * r * out, z + d[2] * H * out], t: V3 = [-Math.sin(a), Math.cos(a), 0], v: V3 = [-Math.cos(a) * u, -Math.sin(a) * u, q], tone = 0.85 + 0.25 * u + 0.16 * hash2(i, seed + 5), rgb = [c.r * tone, c.g * tone, c.b * tone] as const
    const P = (x: number, y: number, e: number) => m.vert([o[0] + t[0] * x * w + v[0] * y * w + d[0] * e * w, o[1] + t[1] * x * w + v[1] * y * w + d[1] * e * w, Math.max(0.02, o[2] + v[2] * y * w + d[2] * e * w)], [d[0], d[1], d[2] + 0.5], rgb)
    const n = P(0, -0.9, -0.3), e = P(0.62, 0.1, -0.1), f = P(0.1, 0.95, 0.35), g = P(-0.6, 0.2, -0.1); m.tri(n, e, f).tri(n, f, g)
  }
}
/** A strip laid on the ground along a line: paths, drives, the pads in front of doors. */
function strip(k: K, g: Ground, x: number, y1: number, y0: number, w: number, c: THREE.Color, lift = 0.05) {   // from the wall (y1) forward to y0
  const n = Math.max(1, Math.round((y1 - y0) / 0.9)), m = k.on('matte')
  for (let i = 0; i < n; i++) {
    const a = y0 + ((y1 - y0) * i) / n, b = y0 + ((y1 - y0) * (i + 0.96)) / n, z = (px: number, py: number) => g(px, py) + lift
    quad(m, [x - w / 2, a, z(x - w / 2, a)], [x + w / 2, a, z(x + w / 2, a)], [x + w / 2, b, z(x + w / 2, b)], [x - w / 2, b, z(x - w / 2, b)], c, 0.92 + 0.08 * hash2(i, x))
  }
}
function fence(k: K, g: Ground, x0: number, y0: number, x1: number, y1: number, kind: 'rail' | 'picket' | 'wire', c: THREE.Color) {
  const len = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.round(len / 2.2)), a = Math.atan2(y1 - y0, x1 - x0), m = k.on('matte'), h = kind === 'picket' ? 0.95 : 1.15
  const P = (t: number) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t] as const
  for (let i = 0; i <= n; i++) { const [x, y] = P(i / n); m.at([x, y, g(x, y)], () => post(m, 0, 0, -0.3, h, 0.1, c), [0, 0, a]) }
  for (let i = 0; i < n; i++) {
    const [ax, ay] = P(i / n), [bx, by] = P((i + 1) / n), za = g(ax, ay), s = len / n, tilt = Math.atan2(g(bx, by) - za, s)
    m.at([ax, ay, za], () => {
      for (const z of kind === 'picket' ? [0.25, 0.7] : [0.35, 0.68, 1.0]) if (kind === 'wire') k.on('metal').color('#8d9194').tube([[ax, ay, za + z], [bx, by, g(bx, by) + z]], 0.012, 3, { cap: false }); else bar(m, 0, s, -0.02, 0.025, z, z + 0.09, c, true)
      if (kind === 'picket') for (let j = 1; j < 13; j++) { const a = (j * s) / 13 - 0.04, b = a + 0.08; quad(m, [a, -0.03, 0.08], [b, -0.03, 0.08], [b, -0.03, 0.92], [a, -0.03, 0.92], c); quad(m, [b, -0.028, 0.08], [a, -0.028, 0.08], [a, -0.028, 0.92], [b, -0.028, 0.92], c) }
    }, [0, -tilt, a])
  }
}
function woodpile(k: K, len: number, rows: number, seed: number) {               // split logs, ends towards -y
  const m = k.on('matte'), n = Math.floor(len / 0.24)
  for (let j = 0; j < rows; j++) for (let i = 0; i < n - (j % 2); i++) { const r = 0.115 + 0.02 * hash2(i + seed, j); m.color('#b48d5e', 0.75 + 0.3 * Math.abs(hash2(j, i + seed))).tube([[-len / 2 + 0.12 + (i + (j % 2) / 2) * 0.24, -0.25, 0.12 + j * 0.2], [-len / 2 + 0.12 + (i + (j % 2) / 2) * 0.24, 0.25, 0.12 + j * 0.2]], r, 6) }
  for (const s of [-1, 1]) post(m, (s * len) / 2, 0, -0.2, rows * 0.2 + 0.25, 0.08, WOOD)
}
function chimney(k: K, x: number, y: number, z0: number, z1: number, stucco: Cover | null) {
  const s = stucco ?? brick('#96523c'), m = k.on('matte')
  k.at([x, y, z0], () => {
    for (let i = 0; i < 4; i++) side(k, 0.85, 0.62, i, (len) => panel(k, { x0: -len / 2, x1: len / 2, z0: 0, z1: z1 - z0 }, { ...s, dirt: 0 }, i))
    m.color('#a7a093').at([0, 0, z1 - z0], () => m.box(1.02, 0.79, 0.1, { bevel: 0.02 })); for (const d of [-0.2, 0.2]) m.color('#a35b3c').at([d, 0, z1 - z0 + 0.1], () => m.cyl(0.12, 0.1, 0.3, 8))
  })
}
/** Evenly spread windows (and one door) along a wall. */
function windows(k: K, len: number, r: Rng, o: { trim: THREE.Color; shutter?: THREE.Color; h?: number; door?: { slot: number; c: THREE.Color }; from?: number; to?: number; pitch?: number }): Hole[] {
  const a = o.from ?? -len / 2, b = o.to ?? len / 2, n = Math.max(1, Math.floor((b - a) / (o.pitch ?? 2.5))), s = (b - a) / n, out: Hole[] = []
  for (let i = 0; i < n; i++) {
    const x = a + s * (i + 0.5)
    if (o.door && i === Math.min(n - 1, Math.floor(o.door.slot * n))) { const { c } = o.door, glazed = r.next() > 0.5; out.push({ x, z: 0, w: 0.96, h: 2.08, fill: () => door(k, 0.96, 2.08, c, o.trim, glazed) }); continue }
    if (s < 1.3) continue
    const wide = s > 2.7 && r.next() > 0.6, h = o.h ?? r.pick([1.2, 1.2, 1.4, 0.8]), w = wide ? 1.9 : r.pick([0.95, 1.1, 1.25]), blind = r.next() > 0.55 ? r.range(0.2, 0.6) : 0
    out.push({ x, z: 2.12 - h, w, h, fill: () => pane(k, w, h, { trim: o.trim, cols: wide ? 3 : 2, rows: h > 1 ? 2 : 1, shutter: wide || s < 2.3 ? undefined : o.shutter, blind }) })
  }
  return out
}
const WALLS: (() => Cover)[] = [
  () => plain('#e9dfc8'), () => lap('#eceae2'), () => plain('#d8b48c'), () => lap('#a3b096'), () => plain('#f0ece2'), () => brick('#a5654a', 0.2, 0.46), () => lap('#8fa3b2'), () => batten('#d9d3c4', 0.5), () => plain('#cfc3ac'), () => lap('#d8c48f'),
]
const ROOFS: (() => Cover)[] = [
  () => barrel('#b5623f'), () => shingle('#5f5d5a'), () => barrel('#a4573a'), () => shingle('#7a5c46'), () => seam('#5d6b66'), () => shingle('#6d4a3e'), () => barrel('#c17a50'), () => shingle('#4e565c'), () => seam('#8a4b3a'),
]
const TRIMS = ['#f4f1e8', '#f1eee4', '#6b4a33', '#f4f1e8', '#3f4a45'], DOORS = ['#6e2f26', '#2f4b57', '#7a5534', '#375241', '#c9a24a', '#e8e4d8']

/** A single-storey farm house; big plots get a front wing (an L plan), the others a porch as deep as the plot allows. */
function house(k: K, p: Plot): number {
  const { L, W, r, n } = p, F = 0.36, over = 0.45, h = r.range(2.6, 2.9), wing = W > 9.5 && L > 9, m = k.on('matte')
  const porch = wing ? 0 : W > 8 ? 2.3 : W > 6.4 ? 1.7 : 1.1, trim = col(TRIMS[n % TRIMS.length]), skin = ROOFS[(n * 5 + (n >> 2)) % ROOFS.length](), wallC = WALLS[(n * 3 + (n >> 3)) % WALLS.length]()
  const doorC = col(DOORS[(n * 5 + 1) % DOORS.length]), shutter = n % 3 === 1 ? col(DOORS[(n + 2) % DOORS.length]) : undefined
  const body = wing ? W * 0.56 : W - porch - over * 2, len = L - over * 2, cy = W / 2 - over - body / 2, garage = !wing && len > 9.4 && n % 2 === 0
  const kind = wing ? 'gable' as const : n % 4 === 2 || (n % 4 === 3 && skin.rib && skin.row) ? 'hip' as const : 'gable' as const, pitch = skin.rib && skin.row ? r.range(0.36, 0.42) : r.range(0.42, 0.62)
  const b: Block = { L: len, W: body, h, kind, pitch, over, rake: 0.4, wall: wallC, end: n % 5 === 1 ? batten('#c9c4b6', 0.36) : undefined, roof: skin, trim, gutter: true }
  const yF = cy - body / 2, gx = garage ? (n % 4 ? 1 : -1) : 0, gw = 2.7, wx = (n % 2 ? 1 : -1) * (len / 2 - len * 0.2 - 0.7), ww = len * 0.4, wd = W / 2 - over + yF     // wing: position, width, depth
  let doorX = 0, top = 0
  k.at([0, 0, F], () => {
    k.at([0, cy, 0], () => {
      plinth(k, len, body, 0, F + p.deep)
      top = block(k, b, (i, l) => {
        if (i === 0) {
          const lo = wing && wx < 0 ? wx + ww / 2 : garage && gx < 0 ? -l / 2 + gw + 0.6 : -l / 2, hi = wing && wx > 0 ? wx - ww / 2 : garage && gx > 0 ? l / 2 - gw - 0.6 : l / 2
          const hs = windows(k, l, r, { trim, shutter, door: { slot: r.next(), c: doorC }, from: lo, to: hi })
          doorX = hs.find((o) => o.z === 0)?.x ?? 0
          if (garage) hs.push({ x: gx * (l / 2 - gw / 2 - 0.35), z: -F + 0.05, w: gw, h: 2.2 + F - 0.1, fill: () => bigDoor(k, gw, 2.2 + F - 0.1, n % 3 ? col('#ece8dc') : col('#8a6a4c')) })
          return hs
        }
        return windows(k, l, r, { trim, shutter: i === 2 ? undefined : shutter, pitch: i === 2 ? 3.3 : 2.7, door: i === 2 ? { slot: 0.5, c: doorC } : undefined })
      }, n)
      if (garage) { const x = gx * (body ? len / 2 - gw / 2 - 0.35 : 0); bar(m, x - gw / 2, x + gw / 2, -body / 2 - 0.06, -body / 2 + 0.1, -F - 0.1, -F + 0.05, CONCRETE) }
      if (kind === 'gable') for (const i of [1, 3]) side(k, len, body, i, () => {      // attic vent
        for (let j = 0; j < 4; j++) bar(m, -0.24, 0.24, -0.05, 0, h + (body / 2) * pitch * 0.42 + j * 0.11, h + (body / 2) * pitch * 0.42 + j * 0.11 + 0.07, trim)
      })
      const cx = (n % 2 ? -1 : 1) * len * r.range(0.18, 0.36), yc = body * 0.22
      if (n % 5 !== 4) chimney(k, cx, yc, h + (body / 2 - yc) * pitch - 0.35, top + 0.75, wallC.row || wallC.rib ? null : wallC)
      for (const [x, y] of [[-cx * 0.6, 0.3], [-cx * 0.6 + 0.7, 0.28]]) k.on('metal').color('#9ea3a5').at([x, body * y, h + body * (0.5 - y) * pitch], () => k.on('metal').cyl(0.05, 0.05, 0.5, 7))
      if (n % 3 === 0 && !wing) roofSolar(k, b, Math.min(4, Math.floor(len / 2.6)), -cx * 0.5)
    })
    const wp = Math.min(pitch, (0.92 * body * pitch) / ww), reach = ((ww / 2) * wp) / pitch + 0.1, wl = wd - 0.4 + reach     // the wing's ridge runs front to back and dies into the main roof
    if (wing) k.at([wx, yF + reach - wl / 2, 0], () => {
      k.at([0, 0, 0], () => plinth(k, wl, ww, 0, F + p.deep), [0, 0, PI / 2])
      k.at([0, 0, 0], () => block(k, { ...b, L: wl, W: ww, pitch: wp }, (i, l) => (i === 1 ? null : i === 3 ? windows(k, l, r, { trim, shutter, h: 1.4, pitch: Math.max(2.4, l / 2) }) : windows(k, l, r, { trim, from: i === 0 ? l / 2 - wd * 0.9 : -l / 2, to: i === 0 ? l / 2 : -l / 2 + wd * 0.9 }).map((o) => ({ ...o, x: -o.x }))), n + 9), [0, 0, PI / 2])
    })
    // the porch: deck, posts, beam, railing, a lean-to roof hung under the eaves, steps
    const pd = wing ? Math.min(2.4, wd - 0.4) : porch, full = !garage && porch > 1.5, x0 = wing ? (wx > 0 ? -len / 2 + 0.2 : wx + ww / 2 + 0.1) : full ? -len / 2 + 0.1 : Math.max(-len / 2 + 0.2, doorX - 1.6), x1 = wing ? (wx > 0 ? wx - ww / 2 - 0.1 : len / 2 - 0.2) : full ? len / 2 - 0.1 : Math.min(len / 2 - 0.2, doorX + 1.6)
    const yo = yF - pd, z = h - 0.12, wood = n % 2 === 0, pc = wood ? trim : col('#efeadd'), rail = porch > 1.5 && n % 3 !== 0
    bar(m, x0, x1, yo + 0.1, yF, -F - p.deep, -0.03, CONCRETE)
    if (wood) for (let i = 0, c = Math.round((x1 - x0) / 0.5); i < c; i++) bar(m, x0 + ((x1 - x0) * i) / c, x0 + ((x1 - x0) * (i + 0.95)) / c, yo + 0.04, yF, -0.03, 0.01, WOOD)
    k.at([(x0 + x1) / 2, yo - 0.05, z - (pd + 0.05) * 0.2], () => lean(k, x1 - x0 + 0.3, pd + 0.05, 0.2, skin.rib && !skin.row ? skin : skin.rib ? skin : { ...skin, row: { p: 0.36, step: 0.03, tile: 0.72 } }, trim, n + 4))
    const np = Math.max(2, Math.round((x1 - x0) / 2.6) + 1), zb = z - (pd - 0.2) * 0.2 - 0.02
    bar(m, x0, x1, yo + 0.12, yo + 0.26, zb - 0.2, zb, pc, true)
    for (let i = 0; i < np; i++) {
      const x = x0 + 0.1 + ((x1 - x0 - 0.2) * i) / (np - 1); post(m, x, yo + 0.19, 0, zb - 0.1, 0.13, pc)
      post(m, x, yo + 0.19, 0, 0.18, 0.2, pc); post(m, x, yo + 0.19, zb - 0.3, zb - 0.18, 0.2, pc)
      const xn = x + (x1 - x0 - 0.2) / (np - 1)
      if (rail && i + 1 < np && !(doorX > x - 0.4 && doorX < xn + 0.4)) { for (const q of [0.12, 0.85]) bar(m, x, xn, yo + 0.16, yo + 0.22, q, q + 0.06, pc, true); for (let j = 1, c = Math.floor((xn - x) / 0.24); j < c; j++) bar(m, x + (j * (xn - x)) / c - 0.02, x + (j * (xn - x)) / c + 0.02, yo + 0.17, yo + 0.21, 0.18, 0.85, pc) }
    }
    for (let i = 0; i < 2; i++) bar(m, doorX - 0.75, doorX + 0.75, yo + 0.1 - (i + 1) * 0.3, yo + 0.1 - i * 0.3, -F - 0.4, -0.03 - (i + 1) * 0.12, CONCRETE)
    k.on('glow').color('#ffe2a8').at([doorX + 0.75, yF - 0.08, 1.9], () => k.on('glow').box(0.09, 0.09, 0.16))
    if (rail && n % 2) k.at([doorX > (x0 + x1) / 2 ? x0 + 1.4 : x1 - 1.4, yF - 0.4, 0], () => { bar(m, -0.7, 0.7, -0.25, 0.2, 0.36, 0.42, WOOD, true); bar(m, -0.7, 0.7, 0.16, 0.2, 0.42, 0.85, WOOD, true); for (const s of [-0.6, 0.6]) bar(m, s - 0.04, s + 0.04, -0.22, 0.18, 0, 0.6, WOOD, true) })   // a bench
  })
  // the garden: path, drive, shrubs along the plinth, fence, woodpile, a car
  strip(k, p.g, doorX, yF - (wing ? 2.4 : porch) - 0.55, -W / 2 - 2.6, 1.1, col('#b9ad97'))
  if (garage) strip(k, p.g, gx * (len / 2 - gw / 2 - 0.35), yF - 0.05, -W / 2 - 2.6, gw + 0.4, col('#aaa598'))
  for (let i = 0; i < 6; i++) { const x = -L / 2 + 0.7 + ((L - 1.4) * (i + 0.5 + 0.3 * hash2(i, n))) / 6, y = -W / 2 - 0.35; if (Math.abs(x - doorX) > 1.3 && !(garage && Math.abs(x - gx * (len / 2 - gw / 2 - 0.35)) < 2)) k.at([x, y, p.g(x, y)], () => shrub(k, r.range(0.35, 0.55), r.range(0.6, 1.05), i + n)) }
  const s = n % 2 ? 1 : -1
  if (n % 3 !== 2) {
    const c = col(n % 3 ? '#e9e5da' : '#8b7355'), y = -W / 2 - 1.7, gap = garage ? Math.max(1.2, gw / 2 + 0.4) : 0.9, stop = garage ? gx * (len / 2 - gw / 2 - 0.35) : doorX
    const run = (a: number, b: number) => { if (b - a > 1 && [a, (a + b) / 2, b].every((x) => p.clear(x, y, 0.3))) fence(k, p.g, a, y, b, y, n % 3 ? 'picket' : 'rail', c) }
    run(-L / 2, Math.min(doorX - 0.9, stop - gap)); run(Math.max(doorX, stop) + gap, L / 2)
  }
  if (n % 3 !== 1 && p.clear(s * (L / 2 + 1.4), 0, 1.7)) k.at([s * (L / 2 + 1.35), 0.3, p.g(s * (L / 2 + 1.35), 0.3)], () => pickup(k, r.pick(['#b7bcc0', '#7d2a24', '#33475c', '#e6e3da', '#4d5a48'])), [0, 0, -PI / 2 + 0.05 * hash2(n, 3)])
  else if (p.clear(s * (L / 2 + 0.7), W * 0.2, 0.9)) k.at([s * (L / 2 + 0.25), W * 0.2, p.g(s * (L / 2 + 0.3), W * 0.2)], () => woodpile(k, 2.2, 5, n), [0, 0, (s * PI) / 2])
  return top + F
}
/** A few solar modules on the front slope of a roof. */
function roofSolar(k: K, b: Block, count: number, x: number) {
  const a = Math.atan(b.pitch), S = b.W / 2 / Math.cos(a), h = Math.min(1.65, S - 0.7)
  if (h < 1) return
  k.at([x, -b.W / 2, b.h + THICK], () => {
    for (let i = 0; i < count; i++) k.at([(i - (count - 1) / 2) * 1.05, -0.14, (S - h) / 2], () => { bar(k.on('metal'), -0.5, 0.5, -0.03, 0.1, 0, h, STEEL); for (let u = 0; u < 3; u++) for (let v = 0; v < 5; v++) quad(k.on('glass'), [-0.47 + u * 0.315, -0.036, 0.03 + (v * (h - 0.06)) / 5], [-0.47 + u * 0.315 + 0.305, -0.036, 0.03 + (v * (h - 0.06)) / 5], [-0.47 + u * 0.315 + 0.305, -0.036, 0.02 + ((v + 1) * (h - 0.06)) / 5], [-0.47 + u * 0.315, -0.036, 0.02 + ((v + 1) * (h - 0.06)) / 5], CELL) })
  }, [-(PI / 2 - a), 0, 0])
}
const CELL = col('#14264a')

/** A garage or workshop with one or two big doors. */
function garage(k: K, p: Plot): number {
  const { L, W, r, n } = p, l = Math.min(L - 0.7, 8.6), w = W - 0.8, h = 2.55, trim = col('#efeadf'), two = l > 5.6, dw = two ? 2.5 : 2.6
  const b: Block = { L: l, W: w, h, kind: n % 3 === 2 ? 'hip' : 'gable', pitch: 0.4, over: 0.35, rake: 0.3, wall: WALLS[(n * 3 + 2) % WALLS.length](), roof: ROOFS[(n * 5 + 3) % ROOFS.length](), trim, gutter: true }
  let top = 0
  k.at([0, 0, 0.12], () => {
    plinth(k, l, w, 0, p.deep)
    top = block(k, b, (i, len) => i === 0 ? (two ? [-1, 1] : [0]).map((s) => ({ x: s * (len / 4 + 0.05), z: 0.02, w: dw, h: 2.15, fill: () => bigDoor(k, dw, 2.15, n % 2 ? col('#e6e1d4') : col('#7d8b8f')) })) : i === 1 ? windows(k, len, r, { trim, h: 0.8, door: { slot: 0.7, c: col('#6b5a45') }, pitch: 1.9 }) : i === 3 ? windows(k, len, r, { trim, h: 0.8 }) : [], n)
  })
  for (const s of two ? [-1, 1] : [0]) strip(k, p.g, s * (l / 4 + 0.05), -w / 2 - 0.05, -W / 2 - 2, dw + 0.5, col('#a5a093'))
  if (p.clear(L / 2 + 0.7, 0, 0.9)) for (let i = 0; i < 3; i++) k.at([l / 2 + 0.35, w * 0.1 - i * 0.65, p.g(l / 2 + 0.35, 0)], () => { if (i < 2) { const m = k.on('paint').color(i ? '#3d6b45' : '#4a4f55'); m.box(0.5, 0.52, 0.95, { bevel: 0.05 }); m.at([0, 0, 0.95], () => m.box(0.55, 0.57, 0.07, { bevel: 0.02 })) } else drum(k, '#2f5f86') })
  return top + 0.12
}
/** A timber garden shed with whatever a smallholder keeps next to it: a tractor, logs, a water butt. */
function shed(k: K, p: Plot): number {
  const { L, W, n } = p, l = Math.min(4.4, L * 0.48), w = Math.min(3.4, W - 0.7), x = (n % 2 ? 1 : -1) * (L / 2 - l / 2 - 0.35), h = 2.15, trim = col(n % 3 ? '#ece6d8' : '#5b4431'), c = batten(['#8d6a49', '#6f7f6a', '#8b3a2c', '#77828a'][n % 4], 0.22)
  const b: Block = { L: l, W: w, h, kind: 'gable', pitch: 0.55, over: 0.28, rake: 0.25, wall: c, roof: n % 2 ? shingle('#5e5148', 0.28, 0.5) : sheet('#8f9a9e', 0.22, 'matte', 0.025), trim }
  let top = 0
  k.at([x, W / 2 - w / 2 - 0.35, 0.15], () => {
    plinth(k, l, w, 0, p.deep)
    top = block(k, b, (i, len) => i === 0 ? [{ x: len * 0.24, z: 0.7, w: 0.8, h: 0.9, fill: () => pane(k, 0.8, 0.9, { trim, cols: 2, rows: 2 }) }] : [], n)
    side(k, l, w, 0, () => k.at([-l * 0.2, 0, 0.02], () => braced(k, 1.15, 1.95, col('#7a5c40').lerp(c.c, 0.5), trim)))
  })
  const X = -Math.sign(x) * (L / 4 + 0.15), y = W / 2 - 1.7, z = p.g(X, y)
  if (n % 3 === 0) k.at([X, y, z], () => tractor(k, '#b3392b', 0.92), [0, 0, n % 2 ? 0.08 : PI - 0.1])
  else if (n % 3 === 1) { k.at([X, W / 2 - 0.7, z], () => woodpile(k, Math.min(3, L * 0.32), 6, n)); k.at([X, -0.3, p.g(X, -0.3)], () => crate(k, 1.2, 1, 0.8)) }
  else k.at([X, y, z], () => trailer(k, 3.3))
  k.at([x + Math.sign(x) * (l / 2 - 0.4), W / 2 - w - 0.75, p.g(x, 0)], () => drum(k, '#3c6e8f', 0.3, 0.95))
  return top + 0.15
}
/** A two-axle flat trailer with bales on it, drawbar towards +x. */
function trailer(k: K, l: number) {
  const m = k.on('matte'), t = k.on('paint').color('#3f6b45')
  t.at([0, 0, 0.62], () => t.box(l, 1.8, 0.12)); for (let i = 0; i < 6; i++) m.color('#97794f', 0.9 + 0.1 * (i % 2)).at([0, (i - 2.5) * 0.3, 0.74], () => m.box(l, 0.28, 0.04))
  t.tube([[l / 2, 0.3, 0.6], [l / 2 + 0.9, 0, 0.45], [l / 2, -0.3, 0.6]], 0.04, 5)
  for (const x of [-l * 0.3, l * 0.3]) for (const y of [-0.8, 0.8]) k.at([x, y, 0.36], () => wheel(k, 0.36, 0.22, '#c8b13c', 9))
  for (let i = 0; i < 6; i++) m.color('#c2a25a', 0.92 + 0.12 * hash2(i, 4)).at([((i % 3) - 1) * (l * 0.3), i < 3 ? 0.42 : -0.42, 0.78], () => m.box(l * 0.29, 0.78, 0.45, { bevel: 0.05 }))
}
/** A static caravan: cream sheet body, a coloured band, awning, steps and a gas bottle. */
function mobileHome(k: K, p: Plot): number {
  const { L, W, n } = p, l = Math.min(L - 0.4, 12.4), w = Math.min(3.1, W - 0.9), z = 0.62, h = 2.35, y = W / 2 - w / 2 - 0.15, m = k.on('matte'), trim = col('#f2efe6'), band = col(['#7f8f6a', '#9c5b3c', '#4e7287'][n % 3])
  const skin: Cover = { mat: 'paint', c: col(n % 2 ? '#e8e2d0' : '#dfe3e0'), vary: 0.015, row: { p: 0.2, step: 0.012 } }
  k.at([0, y, 0], () => {
    for (let i = 0; i < 4; i++) side(k, l, w, i, (len) => {
      panel(k, { x0: -len / 2, x1: len / 2, z0: -p.deep, z1: z }, { ...sheet('#8a8880', 0.4, 'matte', 0.02), dirt: 0.3 }, i)
      const hs: Hole[] = i === 0 ? [-0.38, -0.2, 0.12, 0.36].map((f) => ({ x: f * len, z: 1.0, w: f === 0.12 ? 1.9 : 1.2, h: 0.95, fill: () => pane(k, f === 0.12 ? 1.9 : 1.2, 0.95, { trim, cols: 2, blind: 0.25 }) })).concat({ x: -0.05 * len, z: 0.08, w: 0.85, h: 2, fill: () => door(k, 0.85, 2, trim, trim, true) }) : i === 2 ? [-0.3, 0, 0.3].map((f) => ({ x: f * len, z: 1.1, w: 1.1, h: 0.8, fill: () => pane(k, 1.1, 0.8, { trim }) })) : [{ x: 0, z: 0.95, w: 1.6, h: 1, fill: () => pane(k, 1.6, 1, { trim, cols: 3 }) }]
      k.at([0, 0, z], () => { wall(k, len, h, skin, hs, 0, i); if (i % 2 === 0) { bar(m, -len / 2, -0.05 * len - 0.55, -0.025, 0, 0.62, 0.8, band); bar(m, -0.05 * len + 0.55, len / 2, -0.025, 0, 0.62, 0.8, band) } else bar(m, -len / 2, len / 2, -0.025, 0, 0.62, 0.8, band) })
    })
    k.at([0, 0, z + h], () => roof(k, { L: l, W: w, h: 0, over: 0.12, rake: 0.12, pitch: 0.16, kind: 'gable', skin: seam('#c9cdca', 0.8), trim }, n)); for (const i of [1, 3]) side(k, l, w, i, () => gableWall(k, { W: w, pitch: 0.16, kind: 'gable' }, z + h, skin))
    k.at([0.12 * l, -w / 2 - 1.3, z + h - 0.35], () => { lean(k, 3.4, 1.3, 0.2, { ...plain('#c9583a', 0), rib: { p: 0.44, at: [[0, 0], [1, 0]] }, vary: 0.35 }, trim); for (const s of [-1.6, 1.6]) k.on('metal').color('#d3d6d6').tube([[s, 0.02, 0], [s, 0.02, -z - h + 0.35]], 0.022, 5) })
    for (let i = 0; i < 3; i++) bar(m, -0.05 * l - 0.6, -0.05 * l + 0.6, -w / 2 - 0.9 + i * 0.28, -w / 2, -0.2, 0.2 * (i + 1), WOOD)
    k.on('paint').color('#d8d5cb').at([l / 2 + 0.25, 0.5, -0.1], () => k.on('paint').cyl(0.18, 0.18, 1.1, 10, { bevel: 0.08 }))
  })
  return z + h + 0.35
}
/** Two shipping containers used as a store. */
function containers(k: K, p: Plot): number {
  const { L, W, n } = p, l = Math.min(12.19, L - 0.2), h = 2.59, two = W > 5.1, m = k.on('paint'), w = 2.44
  const one = (x: number, y: number, len: number, c: RGB) => k.at([x, y, 0.15], () => {
    const s: Cover = { mat: 'paint', c: col(c), vary: 0.05, dirt: 0.3, rib: { p: 0.28, at: [[0, 0], [0.25, 0], [0.5, 0.036], [0.75, 0.036], [1, 0]] } }, e = s.c
    plinth(k, len - 0.4, w - 0.3, 0.02, p.deep, col('#6f6a60'), 0)
    for (let i = 0; i < 4; i++) side(k, len, w, i, (d) => { if (i !== 1) k.at([0, 0.04, 0], () => panel(k, { x0: -d / 2 + 0.1, x1: d / 2 - 0.1, z0: 0.1, z1: h - 0.1 }, s, i + n)); for (const q of [-1, 1]) bar(m, (q * d) / 2 - 0.08, (q * d) / 2 + 0.08, 0, 0.08, 0, h, e); bar(m, -d / 2, d / 2, 0, 0.08, 0, 0.14, e); bar(m, -d / 2, d / 2, 0, 0.08, h - 0.12, h, e) })
    side(k, len, w, 1, () => { for (const q of [-0.56, 0.56]) { bar(m, q - 0.54, q + 0.54, 0.02, 0.08, 0.15, h - 0.13, e); for (const t of [-0.25, 0.2]) k.on('metal').color('#b9bcbb').tube([[q + t, -0.03, 0.12], [q + t, -0.03, h - 0.12]], 0.02, 5); m.color('#d9d6c8').at([q, 0, h * 0.62], () => bar(m, -0.3, 0.3, 0.005, 0.02, 0, 0.35, col('#d9d6c8'))) } })
    k.at([0, w / 2, h], () => panel(k, { x0: -len / 2, x1: len / 2, z0: 0, z1: w }, { ...s, dirt: 0 }, 5), [-PI / 2, 0, PI])
  })
  const cs = ['#8c4230', '#3d6480', '#4f6b4b', '#a87b34', '#8f9493']
  one(0, W / 2 - w / 2 - 0.1, l, cs[n % 5]); if (two) one(-L / 2 + 3.2, -W / 2 + w / 2 + 0.1, 6.06, cs[(n + 2) % 5])
  k.at([L / 2 - 1.6, -W / 2 + 0.75, p.g(L / 2 - 1.6, -W / 2)], () => sacks(k, 4, '#e2ddcc', n)); k.at([L / 2 - 3.2, -W / 2 + 0.7, p.g(L / 2 - 3.2, -W / 2)], () => { pallet(k); k.at([0, 0, 0.14], () => crate(k, 1.1, 0.75, 0.7)) })
  return h + 0.15
}
/** A long thin outline is a row of wrapped or bare round bales along a field edge. */
function baleRow(k: K, p: Plot): number {
  const { L, W, n } = p, r = Math.min(0.66, W / 2.05), pitch = 1.28, c = Math.floor(L / pitch), wrap = n % 2 ? '#dfe3da' : null
  for (let i = 0; i < c; i++) { if (hash2(i, n) > 0.93) continue; const x = -L / 2 + (i + 0.5) * pitch; k.at([x, hash2(i, n) * 0.05, p.g(x, 0) - 0.03], () => bale(k, r, 1.2, i % 9 === 4 && wrap ? '#8fa38c' : wrap, i + n), [0, 0, PI / 2 + hash2(n, i) * 0.05]) }
  return r * 2
}
/** An open-fronted implement shed: posts, a lean-to sheet roof, and machinery in the bays. */
function openShed(k: K, p: Plot): number {
  const { L, W, n } = p, l = L - 0.5, w = W - 0.9, hb = 2.7, pitch = 0.16, hf = hb + w * pitch, m = k.on('matte'), bays = Math.max(2, Math.round(l / 4.1)), wood = n % 2 === 0
  const skin = wood ? batten('#7c5d42', 0.3) : sheet('#8d9a90', 0.36), inner = plain(wood ? '#6a4f39' : '#7d8780', 0.3), post_ = col(wood ? '#6b4d34' : '#8b9196')
  k.at([0, 0.1, 0.05], () => {
    plinth(k, l, w, 0.02, p.deep, col('#8f897c'))
    side(k, l, w, 2, () => { panel(k, { x0: -l / 2, x1: l / 2, z0: 0, z1: hb }, skin, 1) })
    k.at([0, w / 2 - 0.05, 0], () => panel(k, { x0: -l / 2, x1: l / 2, z0: 0, z1: hb }, inner, 2))
    for (const s of [-1, 1]) { side(k, l, w, 2 - s, () => panel(k, { x0: -w / 2, x1: w / 2, z0: 0, z1: hb }, skin, 3)); const m2 = k.on(skin.mat), X = (s * l) / 2, A: V3 = [X, w / 2, hb], B: V3 = [X, -w / 2, hb], C: V3 = [X, -w / 2, hf]; m2.color(skin.c, 0.95).face(s > 0 ? [B, A, C] : [A, B, C]); const I = X - s * 0.05, q: V3[] = [[I, -w / 2, 0], [I, w / 2, 0], [I, w / 2, hb], [I, -w / 2, hf]]; m.color(inner.c, 0.8).face(s > 0 ? q.reverse() : q) }
    for (let i = 0; i <= bays; i++) { const x = -l / 2 + 0.1 + ((l - 0.2) * i) / bays; post(m, x, -w / 2 + 0.1, -0.3, hf, 0.2, post_); post(m, x, w / 2 - 0.14, 0, hb, 0.14, post_); m.at([x, -w / 2, hf - 0.2], () => bar(m, -0.05, 0.05, 0, Math.hypot(w, hf - hb), 0, 0.16, post_, true), [-Math.atan(pitch), 0, 0]) }
    bar(m, -l / 2, l / 2, -w / 2, -w / 2 + 0.1, hf - 0.28, hf, post_, true)
    k.at([0, w / 2 + 0.2, hb - 0.2 * pitch + 0.02], () => lean(k, L, w + 0.75, pitch, wood ? sheet('#8b6a55', 0.4) : sheet('#a7afae', 0.4), post_, n), [0, 0, PI])
    for (let i = 0; i < bays; i++) k.at([-l / 2 + ((i + 0.5) * l) / bays, 0.2, 0.03], () => {
      const c = (i + n) % 5
      if (c === 0) k.at([0, -0.2, 0], () => tractor(k, n % 2 ? '#2f6b3c' : '#a83a28', Math.min(1, w / 4.4)), [0, 0, -PI / 2])
      else if (c === 1) for (let j = 0; j < 5; j++) k.at([(j < 3 ? j - 1 : j - 3.5) * 1.22, w / 2 - 1.0, j < 3 ? 0 : 1.06], () => bale(k, 0.6, 1.2, null, j + n))
      else if (c === 2) k.at([0, 0, 0], () => trailer(k, Math.min(3.4, w - 1.2)), [0, 0, -PI / 2])
      else if (c === 3) for (const s of [-1, 1]) { k.at([s * 0.8, w / 2 - 1, 0], () => crate(k, 1.3, 1.1, 0.95)); if (s > 0) k.at([s * 0.8, w / 2 - 1, 0.95], () => crate(k, 1.3, 1.1, 0.95)) }
      else for (let j = 0; j < 4; j++) k.at([-1 + j * 0.65, w / 2 - 0.7 - (j % 2) * 0.2, 0], () => drum(k, ['#3c6e8f', '#9b3a2c', '#c9a13a', '#4c5a50'][j], 0.29, 0.88, 10))
    })
  })
  for (let i = 0; i < 3; i++) strip(k, p.g, -L / 3 + (i * L) / 3, -W / 2 + 0.4, -W / 2 - 1.6, L / 3.05, col('#97896c'), 0.03)
  return hf + 0.4
}
/** A closed store or stable: a long low block with sliding or half doors. */
function stable(k: K, p: Plot): number {
  const { L, W, r, n } = p, l = L - 0.7, w = W - 0.8, h = 2.5, trim = col('#eee8da'), c = [batten('#8f3b2c', 0.36), plain('#dccfb2'), batten('#7a6a55', 0.36), lap('#dad8cd')][n % 4], doorC = col(['#e4ddcb', '#4f6550', '#6a4a30', '#8a3a2b'][n % 4])
  const b: Block = { L: l, W: w, h, kind: 'gable', pitch: 0.42, over: 0.4, rake: 0.35, wall: c, roof: n % 2 ? sheet('#7e8b8c', 0.42) : ROOFS[(n * 5) % ROOFS.length](), trim, gutter: true }, q = Math.max(3, Math.round(l / 2.9))
  let top = 0
  k.at([0, 0, 0.12], () => {
    plinth(k, l, w, 0, p.deep)
    top = block(k, b, (i, len) => i === 0 ? Array.from({ length: q }, (_, j) => ({ x: -len / 2 + ((j + 0.5) * len) / q, z: j % 2 ? 0.95 : 0.02, w: j % 2 ? 0.9 : 1.15, h: j % 2 ? 0.85 : 2.1, fill: () => (j % 2 ? pane(k, 0.9, 0.85, { trim, cols: 2, rows: 2 }) : (quad(k.on('matte'), [-0.58, 0.1, 0], [0.58, 0.1, 0], [0.58, 0.1, 2.1], [-0.58, 0.1, 2.1], DARK), k.at([0, 0.08, 0], () => braced(k, 1.1, 1.2, doorC, trim)))) })) : i === 2 ? windows(k, len, r, { trim, h: 0.8, pitch: 3.4 }) : [], n)
    if (w > 4) side(k, l, w, 1, () => braced(k, 2.2, 2.3, doorC, trim))
    for (let j = 1; j < q; j += 3) { const x = -l / 2 + (j * l) / q; k.at([x, 0, top - 0.12], () => { const m = k.on('metal').color('#a4aaab'); m.cyl(0.16, 0.16, 0.3, 10); m.at([0, 0, 0.3], () => m.ball(0.25, 0.25, 0.16, 10, 5)) }) }
  })
  if (p.clear(-L / 2 - 1.2, 0, 1.2)) fence(k, p.g, -L / 2 + 0.3, -W / 2 - 0.2, -L / 2 + 0.3 + Math.min(6, L * 0.4), -W / 2 - 1.6, 'rail', col('#8b7355'))
  strip(k, p.g, 0, -w / 2 - 0.05, -W / 2 - 0.9, l * 0.96, col('#a09a8a'))
  return top + 0.12
}
/** The big timber barn: gambrel or steep gable, boards, braced doors, a hay loft, cupolas. */
function barn(k: K, p: Plot): number {
  const { L, W, r, n } = p, l = L - 0.9, w = Math.min(W - 1, 13), h = 3.6, gam = n % 2 === 0, red = n % 3 !== 1, trim = col('#efeae0'), c = batten(red ? '#8d2f24' : '#8a8073', 0.5), m = k.on('matte')
  const b: Block = { L: l, W: w, h, kind: gam ? 'gambrel' : 'gable', pitch: 0.72, over: 0.4, rake: 0.45, wall: c, roof: gam ? shingle('#58534e', 0.6, 1.3) : seam('#6d7472', 0.55), trim }
  const dc = col(red ? '#7d281f' : '#766a5b'), q = Math.floor(l / 3.4)
  let top = 0
  k.at([0, 0, 0.2], () => {
    plinth(k, l, w, 0, p.deep, col('#97907f'))
    top = block(k, b, (i, len) => (i % 2 ? (w > 7 ? [-w * 0.33, w * 0.33] : []) : Array.from({ length: q }, (_, j) => -len / 2 + ((j + 0.5) * len) / q).filter((x) => Math.abs(x) > 2.6)).map((x) => ({ x, z: 1.4, w: 0.9, h: 0.9, fill: () => pane(k, 0.9, 0.9, { trim, cols: 2, rows: 2 }) })), n)
    side(k, l, w, 0, () => { for (const s of [-1, 1]) k.at([s * 0.97, 0, 0.02], () => braced(k, 1.88, 3.0, dc, trim)); bar(m, -3.6, 3.6, -0.12, 0, 3.05, 3.16, DARK) })
    for (const i of [1, 3]) side(k, l, w, i, () => {
      for (const s of [-1, 1]) k.at([s * 0.92, 0, 0.02], () => braced(k, 1.78, 2.9, dc, trim))
      k.at([0, 0, 4.0], () => braced(k, 1.5, 1.6, dc, trim)); bar(m, -w / 2, w / 2, -0.05, 0, h - 0.02, h + 0.16, trim)
      bar(m, -0.09, 0.09, -1.1, 0.1, top - 0.55, top - 0.35, WOOD, true); k.on('metal').color('#444').tube([[0, -0.95, top - 0.55], [0, -0.95, top - 1.1]], 0.018, 4)
      for (const s of [-1, 1]) bar(m, s * (w / 2) - 0.09, s * (w / 2) + 0.09, -0.045, 0, 0, h, trim)
    })
    for (const x of l > 18 ? [-l * 0.27, l * 0.27] : [0]) cupola(k, x, top, trim, dc)
  })
  strip(k, p.g, 0, -w / 2 - 0.05, -W / 2 - 2.2, 4.4, col('#9a8d72')); if (p.clear(L / 2 + 1.5, 0, 1.4)) for (let i = 0; i < 5; i++) { const y = -w * 0.3 + i * 1.35; k.at([l / 2 + 1.35, y, p.g(l / 2 + 1.35, y) - 0.03], () => i === 1 || i === 2 ? undefined : bale(k, 0.65, 1.2, null, i + n), [0, 0, r.range(-0.06, 0.06)]) }
  return top + 0.2
}
function cupola(k: K, x: number, z: number, trim: THREE.Color, c: THREE.Color) {
  const m = k.on('matte')
  k.at([x, 0, z - 0.45], () => {
    for (let i = 0; i < 4; i++) side(k, 1.1, 1.1, i, () => { panel(k, { x0: -0.55, x1: 0.55, z0: 0, z1: 1.35 }, plain(trim, 0)); for (let j = 0; j < 5; j++) bar(m, -0.38, 0.38, -0.05, 0, 0.62 + j * 0.13, 0.7 + j * 0.13, c) })
    k.at([0, 0, 1.35], () => k.on('paint').color('#5a625f').lathe([[0.95, 0], [0.5, 0.32], [0.12, 0.75], [0, 0.8]], 4, { sharp: true }), [0, 0, PI / 4])
    const t = k.on('metal').color('#3b3a38'); t.tube([[0, 0, 2.1], [0, 0, 2.9]], 0.02, 5); t.at([0, 0, 2.7], () => { t.box(0.7, 0.02, 0.04); t.at([0.4, 0, 0], () => t.box(0.16, 0.02, 0.16)) }, [0, 0, 0.7])
  })
}
/** A steel farm shed: corrugated sheet, translucent roof lights, sliding doors, a ridge vent. */
function metalShed(k: K, p: Plot): number {
  const { L, W, n } = p, l = L - 0.7, w = Math.min(W - 0.9, 16), h = 3.7, c = ['#a9b2ae', '#7f9486', '#b5aa92', '#7d8f9d'][n % 4], trim = col(n % 2 ? '#5d6a66' : '#e6e4da'), pr = Math.max(0.45, l / 54), m = k.on('matte'), pitch = 0.27
  const b: Block = { L: l, W: w, h, kind: 'gable', pitch, over: 0.3, rake: 0.2, wall: sheet(c, pr), roof: sheet('#9ba4a4', pr), trim, gutter: true }, nd = l > 26 ? 2 : 1
  let top = 0
  k.at([0, 0, 0.15], () => {
    plinth(k, l, w, 0.35, p.deep, CONCRETE, 0.06)
    top = block(k, b, () => [], n)
    const slide = (dw: number, dh: number, x: number) => k.at([x, 0, 0], () => {             // a dark opening with its door slid half away
      const t = k.on('paint'); bar(m, -dw / 2, dw / 2, -0.09, 0, 0, dh, DARK); bar(t, -dw / 2 - 0.12, -dw / 2, -0.12, 0, 0, dh + 0.12, trim); bar(t, dw / 2, dw / 2 + 0.12, -0.12, 0, 0, dh + 0.12, trim)
      k.at([dw * 0.55, -0.12, 0.05], () => panel(k, { x0: -dw * 0.5, x1: dw * 0.5, z0: 0, z1: dh }, { ...sheet(c, 0.3, 'paint'), vary: 0.03 }, 4)); bar(t, dw * 0.05, dw * 1.05, -0.115, -0.09, 0.05, dh + 0.05, trim); bar(t, -dw * 0.6, dw * 1.1, -0.24, 0, dh + 0.08, dh + 0.24, trim)
    })
    side(k, l, w, 0, () => { for (let i = 0; i < nd; i++) slide(3.8, 3.1, nd === 1 ? -l * 0.12 : (i ? 0.2 : -0.3) * l); for (let i = 0; i < Math.floor(l / 9); i++) { const x = -l / 2 + 2.2 + i * 9; k.at([x, -0.05, 2.5], () => bar(k.on('glass'), -0.9, 0.9, -0.03, 0, 0, 0.6, GLASS_HI)) } })
    for (const i of [1, 3]) side(k, l, w, i, () => { if (w > 6) k.at([0, 0, 0], () => slide(3.4, 3.1, -0.8)); for (let j = 0; j < 4; j++) bar(m, -0.4, 0.4, -0.08, 0, h + 0.35 + j * 0.14, h + 0.44 + j * 0.14, trim) })
    const a = Math.atan(pitch), S = w / 2 / Math.cos(a)
    for (const t of [0, PI]) k.at([0, 0, 0], () => k.at([0, -w / 2, h + THICK], () => { for (let i = 0; i < Math.floor(l / 6); i++) { const x = -l / 2 + 3 + i * 6; bar(k.on('paint'), x - 0.5, x + 0.5, -0.055, 0, S * 0.25, S * 0.82, col('#dfe4dc')) } }, [-(PI / 2 - a), 0, 0]), [0, 0, t])
    k.at([0, 0, top - 0.02], () => { bar(k.on('metal'), -l * 0.42, l * 0.42, -0.35, 0.35, 0.06, 0.22, STEEL, true) })
  })
  for (const s of [-1, 1]) if (p.clear(s * (L / 2 + 1.3), W * 0.1, 1.3)) { k.at([s * (L / 2 + 1.2), W * 0.1, p.g(s * (L / 2 + 1.2), W * 0.1)], () => bin(k, 1.05, 3.4)); break }
  strip(k, p.g, 0, -w / 2 - 0.05, -W / 2 - 1.8, Math.min(l, 12), col('#a09a8b'))
  return top + 0.4
}
/** A hopper-bottomed feed bin on legs. */
function bin(k: K, r: number, h: number) {
  const m = k.on('metal').color('#c3c8ca'), n = 5, z = 1.9, pts: [number, number][] = [[0.14, 0.75], [r, z]]
  for (let i = 0; i < n; i++) { const a = z + (h * i) / n; pts.push([r + 0.02, a + 0.03], [r, a + h / n - 0.03]) }
  m.lathe([...pts, [r * 1.03, z + h], [0.2, z + h + r * 0.55], [0.2, z + h + r * 0.55 + 0.12], [0, z + h + r * 0.55 + 0.14]], 14, { sharp: true })
  for (let i = 0; i < 4; i++) { const a = PI / 4 + (i * PI) / 2, x = Math.cos(a) * r, y = Math.sin(a) * r; m.tube([[x, y, -0.4], [x, y, z + 0.6]], 0.045, 5) }
  for (let i = 0; i < 4; i++) { const a = PI / 4 + (i * PI) / 2, b = a + PI / 2; m.tube([[Math.cos(a) * r, Math.sin(a) * r, 0.2], [Math.cos(b) * r, Math.sin(b) * r, 1.6]], 0.02, 4) }
}
/** A poultry house: long and low, side curtains between posts, fans in the end wall, feed bins, ridge chimneys. Over 90 m it is split into a row of houses. */
function poultry(k: K, p: Plot): number {
  const { L, W, n } = p, units = Math.max(1, Math.ceil(L / 90)), gap = 7, ul = (L - gap * (units - 1)) / units, w = Math.min(W - 1.6, 14), h = 2.7, pitch = 0.3, trim = col('#e9e6dc'), m = k.on('matte')
  let top = 0
  for (let u = 0; u < units; u++) k.at([-L / 2 + ul / 2 + u * (ul + gap), (W - w) / 2 - 0.6, 0], () => {
    const cx = -L / 2 + ul / 2 + u * (ul + gap), z = p.g(cx, 0) * (units > 1 ? 1 : 0), l = ul - 0.8, pr = Math.max(0.6, l / 42), bays = Math.round(l / 6)
    k.at([0, 0, z + 0.12], () => {
      plinth(k, l, w, 0.5, p.deep + 0.4, CONCRETE, 0.04)
      const skin = sheet(['#d9d6ca', '#c9cfc8', '#d6c9ae'][n % 3], pr)
      const b: Block = { L: l, W: w, h, kind: 'gable', pitch, over: 0.5, rake: 0.25, wall: skin, roof: sheet(n % 2 ? '#a3aaab' : '#87543f', pr), trim, gutter: false }
      top = block(k, b, () => [], n + u)
      for (const i of [0, 2]) side(k, l, w, i, () => {                       // the curtain: a pale tarpaulin band with a roll at the bottom
        for (let j = 0; j < bays; j++) { const a = -l / 2 + (j * l) / bays + 0.15, e = a + l / bays - 0.3, open = 0.35 + 0.3 * Math.abs(hash2(j >> 2, n + i)); bar(m, a, e, -0.05, 0, 1.0, 2.35, DARK); bar(k.on('paint'), a, e, -0.08, -0.04, 1.0, 1.0 + 1.35 * open, col('#dfe6e4')); bar(m, a - 0.22, a - 0.08, -0.1, 0, 0, h, trim) }
        k.on('metal').color('#aab0b2').tube([[-l / 2, -0.12, 0.98], [l / 2, -0.12, 0.98]], 0.04, 5)
      })
      for (const i of [1, 3]) side(k, l, w, i, () => {
        const f = Math.min(3, Math.floor(w / 2.4))
        for (let j = 0; j < f; j++) k.at([(j - (f - 1) / 2) * 1.75 + (i === 1 ? 0 : 0), 0, i === 1 ? 0.75 : 0.75], () => fan(k)); k.at([w / 2 - 0.75, -0.02, 0.02], () => bar(k.on('paint'), -0.5, 0.5, -0.05, 0, 0, 2.05, col('#5f7d8a')))
      })
      for (let j = 0; j < Math.floor(l / 7); j++) k.at([-l / 2 + 3.5 + j * 7, 0, top - 0.15], () => { const q = k.on('metal').color('#b7bdbf'); q.cyl(0.28, 0.28, 0.65, 10); q.at([0, 0, 0.72], () => q.cyl(0.42, 0.05, 0.22, 10)) })
    })
    for (const x of [-l * 0.32, -l * 0.32 + 2.6]) k.at([x, -w / 2 - 1.3, p.g(cx + x, -w / 2 - 1.3)], () => bin(k, 0.9, 2.5))
  })
  return top + 0.6
}
/** A square extraction fan with shutters. */
function fan(k: K) {
  const p = k.on('paint'), t = 0.72; bar(p, -t, t, -0.16, 0, 0, t * 2, col('#c9cdcb')); bar(k.on('matte'), -t + 0.09, t - 0.09, -0.165, -0.1, 0.09, t * 2 - 0.09, DARK)
  for (let i = 0; i < 6; i++) k.on('metal').color('#aeb4b6').at([0, -0.17, t], () => k.on('metal').at([0, 0, 0.32], () => bar(k.on('metal'), -0.11, 0.11, -0.01, 0.01, -0.25, 0.25, STEEL)), [0, (i * PI) / 3, 0])
}

/** What a yard site needs free, in metres from its centre [x0, x1, y0, y1]: the pad with the view on it from the south, and the strip north of it. */
const KEEP = [[-3.9, 3.9, -9, 3.9], [-3.6, 8.4, 3.9, 8.3]] as const
interface Box { x: number; y: number; a: number; L: number; W: number; area: number }
/** The planner sometimes puts a yard site against, or partly in, a detected building. Cut such a building back
 * (by its end or its side, whichever leaves more of it) from the ground the site needs. */
function trim(b: Box, yard: Site[]): Box {
  for (const s of yard) for (const [x0, x1, y0, y1] of KEEP) {
    const c = Math.cos(b.a), q = Math.sin(b.a), at = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [s.x + x - b.x, s.y + y - b.y]), us = at.map(([x, y]) => x * c + y * q), vs = at.map(([x, y]) => y * c - x * q)
    const u0 = Math.min(...us), u1 = Math.max(...us), v0 = Math.min(...vs), v1 = Math.max(...vs), l = b.L / 2, w = b.W / 2
    if (u0 >= l || u1 <= -l || v0 >= w || v1 <= -w) continue
    const [p0, p1, q0, q1] = [[-l, u0, -w, w], [u1, l, -w, w], [-l, l, -w, v0], [-l, l, v1, w]].reduce((m, r) => (Math.max(0, r[1] - r[0]) * Math.max(0, r[3] - r[2]) > Math.max(0, m[1] - m[0]) * Math.max(0, m[3] - m[2]) ? r : m))
    const L = Math.max(0, p1 - p0), W = Math.max(0, q1 - q0), u = (p0 + p1) / 2, v = (q0 + q1) / 2
    b = { x: b.x + u * c - v * q, y: b.y + u * q + v * c, a: b.a + (W > L ? PI / 2 : 0), L: Math.max(L, W), W: Math.min(L, W), area: (b.area * L * W) / (b.L * b.W) }
  }
  return b
}
/** The neighbours' buildings around the farm, from satellite outlines: all in one mesh per material, plus a proxy box each.
 * With the farm's `yard` sites given, what overlaps them is cut back. */
export function buildNeighbours(obstacles: Obstacle[], toXY: (lat: number, lng: number) => [number, number], groundAt: Ground, yard: Site[] = []): THREE.Group {
  const group = new THREE.Group(), k = newKit()
  group.name = 'neighbours'
  const boxes = obstacles.filter((o) => o.kind === 'building' && o.lnglat.length > 2).map((o) => {
    const pts = o.lnglat.map(([lng, lat]) => toXY(lat, lng))
    let len = 0, a = 0
    pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length], d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d > len) { len = d; a = Math.atan2(q[1] - p[1], q[0] - p[0]) } })
    const c = Math.cos(a), s = Math.sin(a), u = pts.map((p) => p[0] * c + p[1] * s), v = pts.map((p) => p[1] * c - p[0] * s)
    const u0 = Math.min(...u), u1 = Math.max(...u), v0 = Math.min(...v), v1 = Math.max(...v), mu = (u0 + u1) / 2, mv = (v0 + v1) / 2
    let L = u1 - u0, W = v1 - v0
    if (W > L) { [L, W] = [W, L]; a += PI / 2 }
    const x = mu * c - mv * s, y = mu * s + mv * c
    if (-x * Math.sin(a) + y * Math.cos(a) < 0) a += PI                       // the front looks at the farm (the origin)
    return trim({ x, y, a, L, W, area: o.area_m2 }, yard)
  }).filter((b) => b.L * b.W > 6)
  const count: Record<string, number> = {}
  boxes.forEach((b, i) => {
    const c = Math.cos(b.a), s = Math.sin(b.a), at = (lx: number, ly: number): [number, number] => [b.x + lx * c - ly * s, b.y + lx * s + ly * c]
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1]].map(([p, q]) => groundAt(...at((p * b.L) / 2, (q * b.W) / 2)))
    const z = groundAt(b.x, b.y), aspect = b.L / b.W
    const clear = (lx: number, ly: number, rad: number) => { const [x, y] = at(lx, ly); return !yard.some((q) => KEEP.some(([x0, x1, y0, y1]) => x > q.x + x0 - rad && x < q.x + x1 + rad && y > q.y + y0 - rad && y < q.y + y1 + rad)) && boxes.every((o, j) => { if (j === i) return true; const dx = x - o.x, dy = y - o.y, u = Math.abs(dx * Math.cos(o.a) + dy * Math.sin(o.a)), v = Math.abs(dy * Math.cos(o.a) - dx * Math.sin(o.a)); return u > o.L / 2 + rad || v > o.W / 2 + rad }) }
    // which building fits this outline; kinds take turns so that neighbours differ
    const turn = (key: string, fs: ((k: K, p: Plot) => number)[]) => fs[(count[key] = (count[key] ?? -1) + 1) % fs.length]
    const make = b.W < 2.4 ? baleRow
      : b.L > 38 && aspect > 3.4 ? turn('long', [poultry, metalShed])
        : b.area > 170 && b.W > 7 && aspect > 1.9 ? turn('barn', [barn, metalShed])
          : b.area > 250 ? turn('barn', [barn, metalShed])
            : b.area < 45 ? (b.L > 10 && aspect > 2.4 && b.W < 5.4 ? turn('trailer', [mobileHome, containers]) : turn('small', [garage, shed]))
              : aspect > 2.15 || b.W < 5 ? turn('shed', [openShed, stable]) : house
    const p: Plot = { L: b.L, W: b.W, r: rng(i * 31 + Math.round(b.area)), n: i, deep: BASE + Math.max(0, z - Math.min(...corners)), clear, g: (lx, ly) => groundAt(...at(lx, ly)) - z }
    let h = 3
    k.at([b.x, b.y, z], () => { h = make(k, p) }, [0, 0, b.a])
    const box = proxyBox([b.L, b.W, h + BASE], [b.x, b.y, z + (h - BASE) / 2], 'building', `building ${Math.round(b.area)} m²`)
    box.rotation.z = b.a; group.add(box)
  })
  for (const mesh of [...k.build(SURFACES).children]) group.add(mesh)
  return group
}

// ================================================================ the farmstead
// Robots park on a ring of 2.2 m round the centre of a concrete pad and must be seen there. The map camera
// looks north, tilted 44 degrees from straight down, so a wall 3 m high hides the 3 m of ground behind it. A
// site is therefore laid out by the compass (+x east, +y north) and not by its open side: whatever stands
// higher than 1 m stands on a strip north of the pad, from x = -3.5 to 8. Only when the robots come in from
// the north is that strip on the east side. The pad with its markings and bollards still faces the way in.
const PAD = 3.6, HAZARD = col('#d9a81e'), GREEN = col('#4fb36a'), WHITE = col('#dcdad0'), FLOOR = col('#8a867b')
interface Yard { k: K; g: Ground; box: (w: number, d: number, h: number, x: number, y: number, z?: number) => void }
/** The same yard seen in a frame turned by q quarters. */
const turned = ({ k, g, box }: Yard, q: number, fn: (y: Yard) => void) => {
  const c = Math.round(Math.cos((q * PI) / 2)), s = Math.round(Math.sin((q * PI) / 2))
  k.at([0, 0, 0], () => fn({ k, g: (x, y) => g(x * c - y * s, x * s + y * c), box: (w, d, h, x, y, z) => box(s ? d : w, s ? w : d, h, x * c - y * s, x * s + y * c, z) }), [0, 0, (q * PI) / 2])
}
/** The highest ground under a footprint: where its level floor goes. */
const floor = (g: Ground, x0: number, x1: number, y0: number, y1: number) => Math.max(g(x0, y0), g(x1, y0), g(x0, y1), g(x1, y1), g((x0 + x1) / 2, (y0 + y1) / 2)) + 0.05

/** The pad the robots park on. It follows the ground (they drive on it), with joints, tyre marks from the way in (-y), stains, cracks and two bollards. */
function pad({ k, g, box }: Yard, seed: number) {
  const m = k.on('matte'), N = 24, s = (2 * PAD) / N, base = col('#8d897e'), z = (x: number, y: number) => g(x, y) + 0.045
  const tone = (x: number, y: number) => {                                    // clean concrete darkened by wheels, oil and weather
    const track = Math.exp(-(((Math.abs(x) - 0.55) / 0.22) ** 2)) * (y < 1.2 ? 0.3 : 0.08), oil = 0.45 * Math.exp(-((x - 0.3) ** 2 + (y - 0.2) ** 2) / 0.35)
    const stain = 0.13 * Math.sin(x * 1.7 + seed) * Math.cos(y * 1.3 - seed) + 0.07 * hash2(x + seed, y), edge = 0.3 * Math.max(0, Math.max(Math.abs(x), Math.abs(y)) - 3) / 0.6
    return 1 + stain - track - oil * (0.6 + 0.4 * Math.sin(x * 9) * Math.cos(y * 8)) - edge
  }
  const id: number[][] = []
  for (let j = 0; j <= N; j++) id.push(Array.from({ length: N + 1 }, (_, i) => { const x = -PAD + i * s, y = -PAD + j * s, v = tone(x, y); return m.vert([x, y, z(x, y)], [0, 0, 1], [base.r * v, base.g * v, base.b * v * 0.98]) }))
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) m.tri(id[j][i], id[j][i + 1], id[j + 1][i + 1]).tri(id[j][i], id[j + 1][i + 1], id[j + 1][i])
  for (let e = 0; e < 4; e++) for (let i = 0; i < N; i++) {
    const p = (t: number): [number, number] => ([[t, -PAD], [PAD, t], [-t, PAD], [-PAD, -t]] as [number, number][])[e], [ax, ay] = p(-PAD + i * s), [bx, by] = p(-PAD + (i + 1) * s)
    quad(m, [ax, ay, g(ax, ay) - BASE], [bx, by, g(bx, by) - BASE], [bx, by, z(bx, by)], [ax, ay, z(ax, ay)], base, 0.6, 0.85)
  }
  const joint = col('#5c584f'); for (const t of [-1.2, 1.2]) { line(k, g, [[t, -PAD], [t, PAD]], 0.022, joint); line(k, g, [[-PAD, t], [PAD, t]], 0.022, joint) }
  const r = rng(seed), crack = col('#6f6a60')
  for (let i = 0; i < 3; i++) { let x = r.range(-3, 3), y = r.range(-3, 3), a = r.range(0, 6.28); const c: [number, number][] = [[x, y]]; for (let j = 0; j < 6; j++) { a += r.range(-0.7, 0.7); x = Math.max(-3.5, Math.min(3.5, x + Math.cos(a) * 0.35)); y = Math.max(-3.5, Math.min(3.5, y + Math.sin(a) * 0.35)); c.push([x, y]) } line(k, g, c, 0.012, crack) }
  for (const x of [-3.35, 3.35]) { bollard(k, x, -3.3, g(x, -3.3) + 0.04); box(0.16, 0.16, 0.85, x, -3.3, g(x, -3.3)) }
}
/** A painted line on the pad, following the ground. */
function line(k: K, g: Ground, pts: readonly (readonly [number, number])[], w: number, c: THREE.Color, dash = 0) {
  const m = k.on('matte'), z = (x: number, y: number) => g(x, y) + 0.055
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1], l = Math.hypot(bx - ax, by - ay), nx = (-(by - ay) / l) * w / 2, ny = ((bx - ax) / l) * w / 2, n = Math.max(1, Math.round(l / (dash || 0.6)))
    for (let j = 0; j < n; j++) {
      if (dash && j % 2) continue
      const p = (t: number, s: number): V3 => { const x = ax + (bx - ax) * t + nx * s, y = ay + (by - ay) * t + ny * s; return [x, y, z(x, y)] }
      quad(m, p(j / n, -1), p((j + 1) / n, -1), p((j + 1) / n, 1), p(j / n, 1), c, 0.92 + 0.1 * hash2(i, j))
    }
  }
}
/** Black and yellow diagonal stripes along the pad, from (x0, y) to (x1, y). */
function hazard(k: K, g: Ground, x0: number, x1: number, y: number, w = 0.22) {
  const n = Math.round((x1 - x0) / 0.24), s = (x1 - x0) / n, m = k.on('matte'), z = (x: number, q: number): V3 => [x, q, g(x, q) + 0.054]
  for (let i = 0; i < n; i++) { const a = x0 + i * s, b = a + s, t = Math.min(w * 0.7, s), q = (u: number) => Math.min(x1, u + t); quad(m, z(a, y - w / 2), z(b, y - w / 2), z(q(b), y + w / 2), z(q(a), y + w / 2), i % 2 ? HAZARD : DARK, 0.95) }
}
/** The marked parking bay: corner brackets, a centre cross and an arrow in from the open side. */
function bay(k: K, g: Ground, c: THREE.Color) {
  for (const x of [-1, 1]) for (const y of [-1, 1]) line(k, g, [[x * 1.1, y * 1.6], [x * 1.6, y * 1.6], [x * 1.6, y * 1.1]], 0.09, c)
  line(k, g, [[0, -0.3], [0, 0.3]], 0.05, c); line(k, g, [[-0.3, 0], [0.3, 0]], 0.05, c)
  for (const y of [-3.1, -2.6]) line(k, g, [[-0.35, y], [0, y + 0.35], [0.35, y]], 0.1, c)
}
function bollard(k: K, x: number, y: number, z: number) {
  k.at([x, y, z], () => { const p = k.on('paint'); p.color('#e0b020').cyl(0.07, 0.07, 0.85, 12, { bevel: 0.02 }); p.color('#232323'); for (const q of [0.3, 0.55]) p.at([0, 0, q], () => p.lathe([[0.072, 0], [0.072, 0.1]], 12)); p.color('#8b8f92').cyl(0.12, 0.12, 0.03, 12) })
}
/** A steel equipment cabinet standing on z = 0 with its doors towards -y: louvres, handles, a screen, status LEDs. */
function cabinet(k: K, w: number, d: number, h: number, c: RGB, doors: number, seed: number) {
  const p = k.on('paint'), m = k.on('metal'), y = -d / 2, r = k.on('rubber')
  k.on('matte').color('#85827a').at([0, 0, -0.3], () => k.on('matte').box(w + 0.1, d + 0.1, 0.36, { bevel: 0.02 }))
  p.color(c).at([0, 0, 0.06], () => p.box(w, d, h, { bevel: 0.025 })); p.at([0, -0.03, h + 0.06], () => p.box(w + 0.1, d + 0.14, 0.05, { bevel: 0.015 }))
  for (let i = 0; i < doors; i++) {
    const a = -w / 2 + 0.03 + (i * (w - 0.06)) / doors, b = a + (w - 0.06) / doors - 0.015, cx = (a + b) / 2
    p.color(c, 1.07); bar(p, a, b, y - 0.022, y, 0.14, h - 0.02, col(c))
    for (let j = 0; j < 7; j++) bar(r, a + 0.07, b - 0.07, y - 0.034, y - 0.02, 0.22 + j * 0.055, 0.25 + j * 0.055, DARK)
    for (const z of [0.4, h - 0.3]) bar(m, a + 0.005, a + 0.03, y - 0.045, y - 0.02, z, z + 0.12, STEEL)
    bar(m, b - 0.075, b - 0.045, y - 0.06, y - 0.02, h * 0.5, h * 0.5 + 0.2, STEEL)
    for (let j = 0; j < 5; j++) k.on('glow').color(j < 3 + ((seed + i) % 3) ? '#4ef08a' : '#1c3b28').at([cx, y - 0.026, h * 0.62 + j * 0.05], () => k.on('glow').box(0.14, 0.008, 0.028))
    if (i === 0) { bar(r, cx - 0.17, cx + 0.17, y - 0.032, y - 0.02, h * 0.79, h * 0.93, DARK); bar(k.on('glow'), cx - 0.145, cx + 0.145, y - 0.036, y - 0.03, h * 0.805, h * 0.915, col('#2b8fb8')); for (let j = 0; j < 5; j++) bar(k.on('glow'), cx - 0.12 + j * 0.05, cx - 0.085 + j * 0.05, y - 0.039, y - 0.035, h * 0.815, h * (0.835 + 0.016 * ((j * 3 + seed) % 5)), col('#c8f6ff')) }
    else quadSign(k, cx, y - 0.026, h * 0.86)
  }
}
/** A small warning triangle: black rim, yellow field, a lightning bolt. */
function quadSign(k: K, x: number, y: number, z: number) {
  const p = k.on('paint'), tri = (r: number, d: number) => p.face([[x - r * 0.866, y - d, z - r / 2], [x + r * 0.866, y - d, z - r / 2], [x, y - d, z + r]])
  p.color('#1c1c1c'); tri(0.115, 0); p.color('#f0bf1e'); tri(0.092, 0.002)
  p.color('#1c1c1c').face([[x + 0.014, y - 0.004, z + 0.052], [x - 0.026, y - 0.004, z - 0.006], [x + 0.006, y - 0.004, z - 0.002]]).face([[x - 0.014, y - 0.004, z - 0.04], [x + 0.026, y - 0.004, z + 0.012], [x - 0.006, y - 0.004, z + 0.008]])
}
/** The robot charger: a post with a lit ring, a sprung two-link contact arm towards the bay and a coiled cable. */
function charger({ k, g, box }: Yard, x: number, y: number) {
  const z = g(x, y) + 0.045; box(0.45, 0.4, 1.6, x, y, z)
  k.at([x, y, z], () => {
    const p = k.on('paint'), m = k.on('metal'), r = k.on('rubber'), g = k.on('glow')
    p.color('#8d9296').box(0.5, 0.42, 0.05, { bevel: 0.015 }); p.color('#eceae2').at([0, 0, 0.05], () => p.box(0.34, 0.26, 1.45, { bevel: 0.05 })); p.color('#2f7f4f').at([0, 0, 1.5], () => p.box(0.36, 0.28, 0.1, { bevel: 0.04 }))
    bar(k.on('rubber'), -0.12, 0.12, -0.138, -0.12, 1.12, 1.38, DARK); bar(g, -0.1, 0.1, -0.142, -0.136, 1.16, 1.35, col('#1f6f8d')); g.color('#dffcff').at([0, -0.144, 1.25], () => g.face([[0.01, 0, 0.07], [-0.045, 0, -0.01], [0.0, 0, -0.005]]).face([[-0.01, 0, -0.07], [0.045, 0, 0.01], [0, 0, 0.005]]))
    for (const s of [-1, 1]) g.color('#4ef08a').at([s * 0.172, 0, 0.35], () => g.box(0.008, 0.05, 1.0))
    // the arm: a slide on the post, two links, the contact head with its copper shoes
    bar(m, -0.05, 0.05, -0.17, -0.12, 0.25, 0.95, STEEL); r.color('#2a2a2a').at([0, -0.2, 0.62], () => r.box(0.2, 0.12, 0.16, { bevel: 0.02 }))
    p.color('#e08a1e').tube([[0, -0.24, 0.64], [0, -0.5, 0.78]], 0.035, 8).tube([[0, -0.5, 0.78], [0, -0.74, 0.5]], 0.03, 8); m.color('#a9aeb1'); for (const [y, z] of [[-0.24, 0.64], [-0.5, 0.78], [-0.74, 0.5]]) m.at([-0.055, y, z], () => m.cyl(0.045, 0.045, 0.11, 10), [0, PI / 2, 0])
    r.at([0, -0.8, 0.4], () => r.color('#26282a').box(0.3, 0.08, 0.16, { bevel: 0.02 })); for (const x of [-0.09, 0, 0.09]) m.color('#c98a4b').at([x, -0.85, 0.42], () => m.box(0.05, 0.03, 0.11, { bevel: 0.008 }))
    const coil: V3[] = []; for (let i = 0; i <= 60; i++) { const t = i / 60, a = t * PI * 14; coil.push([0.14 + 0.035 * Math.cos(a), -0.2 - t * 0.55, 0.52 - Math.sin(t * PI) * 0.22 + 0.035 * Math.sin(a)]) }
    r.color('#1e1f20').tube(coil, 0.011, 5)
  })
}
const conduit = (k: K, pts: V3[], r = 0.03) => k.on('metal').color('#9da3a6').tube(pts, r, 8)
const beam = (m: Mesher, a: V3, b: V3, w: number, h: number) => {             // a square section from a to b
  const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]); m.at([...a], () => m.at([l / 2, 0, 0], () => m.box(l, w, h, { mid: true })), [0, -Math.asin((b[2] - a[2]) / l), Math.atan2(b[1] - a[1], b[0] - a[0])])
}

/** One solar module, 1.03 x 1.68 m, in the front frame: aluminium frame, glass, 60 cells with three busbars, junction box. */
const MOD = { w: 1.03, h: 1.68, gap: 0.02 }
function solarModule(k: K, seed: number) {
  const m = k.on('metal'), gl = k.on('glass'), { w, h } = MOD, rim = col('#c8ced1'), p = 0.1615, c = p / 2 - 0.004, e = c * 0.74, y = -0.012
  for (const s of [-1, 1]) bar(m, s * (w / 2 - 0.012) - 0.012, s * (w / 2 - 0.012) + 0.012, -0.022, 0.025, 0, h, rim, true)
  for (const z of [0, h - 0.024]) bar(m, -w / 2, w / 2, -0.022, 0.025, z, z + 0.024, rim, true)
  quad(gl, [-w / 2, -0.008, 0], [w / 2, -0.008, 0], [w / 2, -0.008, h], [-w / 2, -0.008, h], col('#6f8299')); quad(k.on('matte'), [w / 2, 0.012, 0], [-w / 2, 0.012, 0], [-w / 2, 0.012, h], [w / 2, 0.012, h], WHITE, 0.8)
  bar(k.on('rubber'), -0.08, 0.08, 0.012, 0.035, h - 0.2, h - 0.08, DARK, true)
  for (let u = 0; u < 6; u++) for (let v = 0; v < 10; v++) { const x = (u - 2.5) * p, z = h / 2 + (v - 4.5) * p, t = 1 + 0.14 * hash2(u + seed * 6, v + seed); gl.color(CELL, t).face([[x - e, y, z - c], [x + e, y, z - c], [x + c, y, z - e], [x + c, y, z + e], [x + e, y, z + c], [x - e, y, z + c], [x - c, y, z + e], [x - c, y, z - e]]) }
  for (let u = 0; u < 6; u++) for (const q of [-0.045, 0, 0.045]) { const x = (u - 2.5) * p + q; quad(m, [x - 0.0022, y - 0.0015, h / 2 - 5 * p], [x + 0.0022, y - 0.0015, h / 2 - 5 * p], [x + 0.0022, y - 0.0015, h / 2 + 5 * p], [x - 0.0022, y - 0.0015, h / 2 + 5 * p], STEEL) }
}
/** A ground-mounted table of `cols` x 2 modules facing -y (south), its low edge at (x, y): driven I-posts, rafters, purlins, braces. */
function solarTable({ k, g, box }: Yard, x: number, y: number, cols: number, inverter: boolean, seed: number) {
  const m = k.on('metal'), tilt = 0.49, c = Math.cos(tilt), s = Math.sin(tilt), P = MOD.w + 0.02, half = (cols * P) / 2, S = 2 * (MOD.h + MOD.gap), z0 = floor(g, x - half, x + half, y, y + S * c) + 0.5
  const under = (u: number, d: number): [number, number] => [y + u * c + d * s, z0 + u * s - d * c]      // u up the slope, d below the modules
  k.at([x, y, z0], () => {
    for (let i = 0; i < cols; i++) for (let j = 0; j < 2; j++) k.at([(i - (cols - 1) / 2) * P, 0, j * (MOD.h + MOD.gap)], () => solarModule(k, seed + i * 2 + j))
    for (const u of [0.35, 1.3, 2.05, 3.0]) bar(m, -half - 0.12, half + 0.12, 0.028, 0.088, u, u + 0.045, STEEL, true)
    for (let i = 0; i <= cols; i++) for (const u of [0.35, 1.3, 2.05, 3.0]) bar(m, (i - cols / 2) * P - 0.02, (i - cols / 2) * P + 0.02, -0.03, -0.018, u, u + 0.045, STEEL)      // clamps
    for (const j of [0, 1]) k.on('rubber').color('#1c1d1e').tube(Array.from({ length: cols * 4 + 1 }, (_, i) => [-half + 0.5 + ((2 * half - 0.75) * i) / (cols * 4), 0.075 + 0.05 * Math.abs(Math.sin((i * PI) / 4)), (j + 1) * MOD.h - 0.16] as V3), 0.009, 4)
  }, [-(PI / 2 - tilt), 0, 0])
  const bays = Math.max(1, Math.round((2 * half) / 2.2)), at = Array.from({ length: bays + 1 }, (_, i) => x - half + 0.35 + ((2 * half - 0.7) * i) / bays), [fy, fz] = under(0.6, 0.2), [ry, rz] = under(2.75, 0.2)
  for (const px of at) {
    for (const [py, top] of [[fy, fz], [ry, rz]]) {
      const q = g(px, py); m.color('#a3aaad').at([px, py, q - 0.2], () => { for (const a of [-1, 1]) m.at([0, a * 0.05, 0], () => m.box(0.08, 0.008, top - q + 0.2)); m.box(0.008, 0.1, top - q + 0.2) })
      k.on('matte').color('#98948a').at([px, py, q - 0.2], () => k.on('matte').cyl(0.17, 0.15, 0.26, 12))
    }
    m.color('#aeb4b7'); beam(m, [px, ...under(0.1, 0.14)], [px, ...under(S - 0.1, 0.14)], 0.05, 0.1); beam(m, [px, ry - 0.03, g(px, ry) + 0.35], [px, ...under(1.55, 0.2)], 0.04, 0.04)
  }
  m.color('#9aa1a4'); for (let i = 0; i < bays; i++) for (const d of [0, 1]) m.tube([[at[i + d], ry + 0.06, g(at[i + d], ry) + 0.25], [at[i + 1 - d], ry + 0.06, rz - 0.2]], 0.012, 5)
  box(2 * half, S * c / 2, z0 - g(x, y) + (S * s) / 2, x, y + S * c * 0.25, g(x, y)); box(2 * half, S * c / 2, z0 - g(x, y) + S * s, x, y + S * c * 0.75, g(x, y))
  if (inverter) k.at([(at[0] + at[1]) / 2, ry + 0.12, g(x, ry)], () => {        // the inverter hangs between two posts on the north side, in the shade
    const p = k.on('paint'), w = (at[1] - at[0]) / 2; for (const z of [0.75, 1.3]) bar(m, -w, w, 0.02, 0.06, z, z + 0.045, STEEL, true)
    p.color('#e4e4de').at([0, -0.12, 0.62], () => p.box(0.72, 0.24, 0.84, { bevel: 0.03 })); bar(p, -0.36, 0.36, -0.245, -0.238, 0.74, 0.84, col('#d8772a')); bar(k.on('glow'), -0.13, 0.13, -0.247, -0.238, 1.14, 1.28, col('#2b8fb8')); quadSign(k, 0.22, -0.242, 0.98)
    for (let i = 0; i < 9; i++) bar(m, -0.32 + i * 0.08, -0.305 + i * 0.08, 0, 0.05, 0.7, 1.4, STEEL, true)
    p.color('#d9a81e').at([0.6, -0.06, 0.95], () => p.box(0.2, 0.12, 0.28, { bevel: 0.015 })); p.color('#b7372b').at([0.6, -0.12, 1.09], () => p.cyl(0.045, 0.045, 0.04, 12), [PI / 2, 0, 0])
    for (const q of [-0.2, -0.1, 0]) conduit(k, [[q, -0.12, 0.64], [q, -0.12, 0.1], [q, -0.02, -0.06]], 0.018); conduit(k, [[0.6, -0.06, 0.96], [0.6, -0.06, 0.5], [0.3, -0.12, 0.5], [0.3, -0.12, 0.64]], 0.014)
  }, [0, 0, PI])
}
/** Solar dock: two tables of modules north of the pad, facing south, with the battery cabinet and the charger beside them. */
function solarDock(y: Yard, seed: number) {
  const { k, g, box } = y, n = 4, w = n * (MOD.w + 0.02)
  for (const i of [0, 1]) solarTable(y, -0.75 + w / 2 + i * (w + 0.3), 4.25, n, i === 0, seed + i * 9)
  const q = g(-2.6, 4.3) + 0.03; k.at([-2.6, 4.3, q], () => cabinet(k, 1.45, 0.66, 1.75, '#d6d8d3', 2, seed)); box(1.55, 0.76, 1.9, -2.6, 4.3, q)
  conduit(k, [[-0.45, 6.55, g(-0.45, 6.55) + 0.5], [-0.45, 6.55, g(-0.45, 6.55) + 0.06], [-1.9, 6.0, g(-1.9, 6) + 0.06], [-2.4, 4.7, q + 0.06]]); charger(y, -1.3, 3.35)
}

/** A blade along +z: aerofoil sections, tapered and twisted, smooth-shaded. The wind comes from +x. */
function blade(m: Mesher, R: number) {
  const foil: [number, number][] = [[1, 0.0], [0.7, 0.055], [0.4, 0.1], [0.15, 0.09], [0.03, 0.045], [0, 0], [0.03, -0.03], [0.15, -0.045], [0.4, -0.04], [0.7, -0.02]], N = 14, rows: V3[][] = []
  for (let i = 0; i <= N; i++) {
    const t = i / N, z = 0.12 + t * (R - 0.12), root = Math.min(1, t / 0.18), c = t < 0.18 ? 0.13 + 0.21 * root : 0.34 - 0.24 * ((t - 0.18) / 0.82) ** 0.9, tw = 0.62 * (1 - t) ** 2 + 0.05, thick = 1 + 2.2 * (1 - root)
    const w = t > 0.97 ? c * 0.55 : c, ct = Math.cos(tw), st = Math.sin(tw)
    rows.push(foil.map(([u, v]) => { const y = (u - 0.3) * w, x = v * w * thick; return [x * ct + y * st, y * ct - x * st, z] as V3 }))
  }
  const n = foil.length, V = (i: number, j: number) => new THREE.Vector3(...rows[i][(j + n) % n])
  const id = rows.map((r, i) => r.map((p, j) => { const a = V(i, j + 1).sub(V(i, j - 1)), b = V(Math.min(N, i + 1), j).sub(V(Math.max(0, i - 1), j)), q = b.cross(a); return m.vert(p, [q.x, q.y, q.z]) }))
  for (let i = 0; i < N; i++) for (let j = 0; j < n; j++) { const e = (j + 1) % n; m.tri(id[i][j], id[i + 1][e], id[i][e]).tri(id[i][j], id[i + 1][j], id[i + 1][e]) }
  const c = m.vert([(rows[N][3][0] + rows[N][8][0]) / 2, (rows[N][3][1] + rows[N][8][1]) / 2, R + 0.01], [0, 0, 1]); for (let j = 0; j < n; j++) m.tri(c, id[N][(j + 1) % n], id[N][j])
}
/** Wind dock: a 10 kW farm turbine on a tubular tower. Returns the head, whose rotor turns and which yaws into the wind. */
function windDock(yard: Yard, heading: number, seed: number): THREE.Group {
  const { k, g, box } = yard, p = k.on('paint'), m = k.on('metal'), X = 2.7, Y = 4.7, z = g(X, Y), H = 10.8, R = 3.1
  k.on('matte').color('#9b978c').at([X, Y, z - 0.5], () => k.on('matte').cyl(0.72, 0.7, 0.68, 20, { bevel: 0.04 }))
  k.at([X, Y, z + 0.18], () => {
    m.color('#a9afb2').cyl(0.5, 0.5, 0.05, 24); for (let i = 0; i < 12; i++) m.at([Math.cos((i * PI) / 6) * 0.43, Math.sin((i * PI) / 6) * 0.43, 0.05], () => m.cyl(0.025, 0.025, 0.06, 6))
    p.color('#e6e8e6').lathe([[0.33, 0.05], [0.3, 1.5], [0.265, 3.6], [0.235, 5.6], [0.2, 7.6], [0.165, H - 0.12]], 20); for (const [r, q] of [[0.29, 3.2], [0.235, 6.4]]) p.at([0, 0, q], () => p.lathe([[r - 0.03, -0.05], [r, -0.05], [r, 0.05], [r - 0.03, 0.05]], 20, { sharp: true }))
    k.at([0, 0, 0], () => { bar(p, -0.16, 0.16, -0.345, -0.2, 0.5, 1.45, col('#c4c9c8')); bar(m, 0.09, 0.12, -0.375, -0.34, 0.95, 1.08, STEEL); quadSign(k, 0, -0.35, 1.28) }, [0, 0, 0.5])
    for (let i = 0; i < 26; i++) m.color('#a0a6a9').tube([[-0.12, 0.3 - i * 0.0055 - 0.03, 2.3 + i * 0.3], [-0.12, 0.42 - i * 0.0055, 2.3 + i * 0.3], [0.12, 0.42 - i * 0.0055, 2.3 + i * 0.3], [0.12, 0.27 - i * 0.0055, 2.3 + i * 0.3]], 0.012, 4)   // climbing rungs
  })
  box(0.66, 0.66, H, X, Y, z)
  const q = g(-1.9, 4.4) + 0.03
  k.at([-2.3, 4.4, q], () => cabinet(k, 1.9, 0.62, 1.6, '#c9d0cb', 3, seed)); box(2, 0.7, 1.75, -2.3, 4.4, q); charger(yard, -0.75, 3.35)
  conduit(k, [[X - 0.3, Y + 0.1, z + 0.4], [X - 0.75, Y + 0.1, g(X - 0.75, Y) + 0.06], [-1.2, 4.6, q + 0.06]])
  // the head: nacelle, spinner and blades along +x (upwind), a tail vane behind
  const head = new THREE.Group(), body = new Kit<Surface>(), rotor = new Kit<Surface>(), b = body.on('paint').color('#e9ebe9'), r = rotor.on('paint').color('#f2f3f1')
  b.at([-0.62, 0, 0.2], () => b.lathe([[0, 0], [0.13, 0.02], [0.2, 0.14], [0.235, 0.5], [0.235, 0.95], [0.2, 1.16], [0, 1.18]], 20), [0, PI / 2, 0]); b.at([0, 0, -0.18], () => b.cyl(0.17, 0.2, 0.25, 18)); b.tube([[-0.55, 0, 0.22], [-2.0, 0, 0.3]], (t) => 0.06 - 0.02 * t, 10)
  b.color('#3f8f5a').at([0, 0.012, 0], () => b.prism([[-1.75, 0.12], [-1.62, 0.5], [-1.95, 0.86], [-2.55, 0.92], [-2.45, 0.3], [-2.2, 0.06]], 0.024), [PI / 2, 0, 0]); body.on('glow').color('#ff5040').at([-0.35, 0, 0.44], () => body.on('glow').ball(0.045, 0.045, 0.06, 8, 5)); body.on('metal').color('#8f9598').at([0.52, 0, 0.2], () => body.on('metal').cyl(0.1, 0.1, 0.16, 14), [0, PI / 2, 0])
  r.lathe([[0.17, 0], [0.18, 0.1], [0.15, 0.24], [0.08, 0.34], [0, 0.37]], 18); for (let i = 0; i < 3; i++) r.at([0, 0, 0.11], () => { r.at([0, 0, 0], () => blade(r, R), [0, PI / 2, 0]) }, [0, 0, (i * 2 * PI) / 3])
  const spin = rotor.build(SURFACES), axis = new THREE.Group(); axis.rotation.y = PI / 2; axis.position.set(0.66, 0, 0.2); axis.add(spin); head.add(body.build(SURFACES), axis)
  head.position.set(X, Y, z + 0.18 + H); let yaw = Math.atan2(-WIND.dir.value.y, -WIND.dir.value.x) - heading; head.rotation.z = yaw
  head.userData.tick = (dt: number, t: number) => {                          // slow gusts change the speed; the vane keeps the head into the wind
    spin.rotation.z += dt * (1.2 + 5 * WIND.strength.value) * (1 + 0.25 * Math.sin(t * 0.21 + seed))
    yaw = Math.atan2(-WIND.dir.value.y, -WIND.dir.value.x) - heading + 0.16 * Math.sin(t * 0.13 + seed * 2); head.rotation.z += Math.atan2(Math.sin(yaw - head.rotation.z), Math.cos(yaw - head.rotation.z)) * Math.min(1, dt * 0.5)
  }
  return head
}

/** Storage: a portal-frame machine shed north of the pad with its sliding door half open, stock around it, a grain silo beside it. */
function storage({ k, g, box }: Yard, seed: number) {
  const L = 7.4, W = 4.1, cx = 0.8, cy = 5.85, h = 3.0, pitch = 0.24, m = k.on('matte'), t = k.on('metal'), p = k.on('paint'), z = floor(g, cx - L / 2, cx + L / 2, cy - W / 2, cy + W / 2), clad = sheet('#8ea79a', 0.24, 'paint', 0.034), trim = col('#44574f'), inner = col('#a9b3ac')
  const b = { L, W, h, kind: 'gable' as const, pitch }, dx = -0.55, dw = 4.9, dh = 2.55, top = h + (W / 2) * pitch
  bar(m, cx - L / 2, cx + L / 2, PAD, cy + W / 2, z - 0.7, z, FLOOR)
  k.at([cx, cy, z], () => {
    const F = { L, W: W + 0.1 }
    for (const [x, y, l, d] of [[0, W / 2 + 0.03, L + 0.14, 0.14], [-L / 2 - 0.03, 0, 0.14, W], [L / 2 + 0.03, 0, 0.14, W]]) m.color('#98948a').at([x, y, -0.65], () => m.box(l, d, 0.9))       // low concrete walls on three sides
    side(k, L, W, 0, () => wall(k, L, h, clad, [{ x: dx, z: -0.1, w: dw, h: dh + 0.08 }], 0, 1))
    for (const i of [1, 2, 3]) side(k, L, W, i, (len) => { wall(k, len, h, clad, i === 2 ? [] : [{ x: 0, z: 1.55, w: 1.5, h: 0.8, fill: () => pane(k, 1.5, 0.8, { trim, cols: 3 }) }], 0, i) })
    for (const i of [1, 3]) side(k, L, W, i, () => { gableWall(k, b, h, clad); bar(m, -0.32, 0.32, -0.05, 0, h + 0.1, h + 0.38, trim) })
    // inside faces, then the steel: columns, rafters, purlins, wall rails
    for (let i = 0; i < 4; i++) side(k, L - 0.09, W - 0.09, i, (len) => { if (i === 0) for (const [a, e, lo] of [[-len / 2, dx - dw / 2, 0], [dx + dw / 2, len / 2, 0], [dx - dw / 2, dx + dw / 2, dh]]) quad(m, [e, 0, lo], [a, 0, lo], [a, 0, h], [e, 0, h], inner, 0.75, 0.9); else quad(m, [len / 2, 0, 0], [-len / 2, 0, 0], [-len / 2, 0, h], [len / 2, 0, h], inner, 0.75, 0.9) })
    for (const x of [-L / 2 + 0.12, -L / 6, L / 6, L / 2 - 0.12]) {
      for (const y of [-1, 1]) { if (y < 0 && Math.abs(x) < 2.6) continue; t.color('#8f5a3c').at([x, y * (W / 2 - 0.13), 0], () => { t.box(0.12, 0.012, h); t.at([0, 0.08, 0], () => t.box(0.12, 0.012, h)); t.at([0, 0.04, 0], () => t.box(0.012, 0.08, h)) }) }
      for (const y of [-1, 1]) { t.color('#8f5a3c'); beam(t, [x, y * (W / 2 - 0.08), h - 0.1], [x, 0, top - 0.1], 0.1, 0.16) }
    }
    for (const y of [-1.5, -0.8, 0.8, 1.5]) t.color('#a5abad').at([0, y, h + (W / 2 - Math.abs(y)) * pitch - 0.02], () => t.box(L - 0.1, 0.05, 0.08))
    roof(k, { ...F, h, over: 0.28, rake: 0.18, pitch, kind: 'gable', skin: sheet('#b3ada2', 0.24, 'paint', 0.034), trim, gutter: true }, seed)
    for (const s of [0, PI]) k.at([0, 0, 0], () => k.at([0, -F.W / 2, h + THICK], () => { for (const x of [-1.8, 1.8]) bar(p, x - 0.42, x + 0.42, -0.05, 0, 0.45, 1.6, col('#dfe8e2')) }, [-(PI / 2 - Math.atan(pitch)), 0, 0]), [0, 0, s])
    side(k, L, W, 0, () => {                                                 // the door: a framed leaf on a rail, pushed half way back
      bar(p, dx - dw / 2 - 0.1, L / 2 + 0.65, -0.2, -0.03, dh + 0.06, dh + 0.2, trim); const c = 3.0
      k.at([c, -0.1, 0.04], () => { panel(k, { x0: -1.28, x1: 1.28, z0: 0, z1: dh }, { ...sheet('#c4703a', 0.2, 'paint', 0.022), dirt: 0.35 }, 9); for (const s of [-1.28, 0, 1.28]) bar(p, s - 0.05, s + 0.05, -0.045, 0.03, 0, dh, trim); for (const q of [0, dh * 0.5, dh - 0.1]) bar(p, -1.28, 1.28, -0.04, 0.03, q, q + 0.1, trim); for (const s of [-0.9, 0.9]) t.color('#6e7477').at([s, -0.05, dh + 0.1], () => t.cyl(0.07, 0.07, 0.04, 12), [PI / 2, 0, 0]); quad(k.on('matte'), [1.28, 0.035, 0], [-1.28, 0.035, 0], [-1.28, 0.035, dh], [1.28, 0.035, dh], inner, 0.8); bar(t, -1.2, -1.15, -0.1, -0.04, 1.0, 1.3, STEEL) })
      bar(k.on('glow'), dx - 0.35, dx + 0.35, -0.12, -0.02, dh + 0.26, dh + 0.32, col('#fff1cf')); bar(p, dx - 1.1, dx - 0.55, -0.02, 0, dh + 0.24, dh + 0.36, col('#e8e4d6'))
    })
    // stock: seen from the map through the open door, so it stands forward of the back wall
    k.at([-2.35, 0.55, 0], () => sacks(k, 6, '#ded6c0', seed)); k.at([-0.95, 0.7, 0], () => sacks(k, 4, '#d6c7a2', seed + 3)); k.at([-2.4, -0.6, 0], () => sacks(k, 3, '#cfd6c4', seed + 6))
    for (const [x, y, fill] of [[0.45, 0.6, '#b9432c'], [0.5, -0.55, '#c99a3a']] as const) k.at([x, y, 0], () => { pallet(k); k.at([0, 0, 0.13], () => crate(k, 1.15, 0.78, 0.8, '#a9824f', fill)) })
    k.at([2.75, 1.45, 0], () => { for (const x of [-0.72, 0.72]) for (const y of [-0.28, 0.28]) t.color('#3f6d9b').at([x, y, 0], () => t.box(0.05, 0.05, 2.3)); for (const q of [0.35, 1.0, 1.65]) { t.color('#c96a28').at([0, 0, q], () => t.box(1.5, 0.6, 0.06)); for (let i = 0; i < 4; i++) p.color(['#3d7a50', '#c7b48a', '#8f3b2f', '#4a6f94'][(i + Math.round(q * 3)) % 4]).at([-0.52 + i * 0.35, 0, q + 0.06], () => p.box(0.28, 0.42, 0.3 + 0.12 * ((i + Math.round(q * 2)) % 2), { bevel: 0.02 })) } })   // racking
  })
  box(L, 0.12, h, cx, cy + W / 2, z); for (const s of [-1, 1]) box(0.12, W, h, cx + (s * L) / 2, cy, z); box(2.6, 0.2, dh, cx + 3.0, cy - W / 2 - 0.08, z); box(4.2, 2.1, 1.1, cx - 0.9, cy, z); box(1.5, 0.6, 2.3, cx + 2.75, cy + 1.45, z)
  // harvest crates on the north corners of the pad, a fuel tank on its saddle beside it
  const g2 = g(5.1, 3.1) + 0.02
  for (const [x, wood, fill] of [[-2.6, '#b08a56', '#b9432c'], [2.6, '#a37c49', '#c99a3a']] as const) { const q = g(x, 3) + 0.045; k.at([x, 3.0, q], () => crate(k, 1.05, 1.05, 0.72, wood, fill), [0, 0, x * 0.015]); box(1.1, 1.1, 0.8, x, 3.0, q) }
  k.at([5.3, 3.1, g2], () => { for (const y of [-0.5, 0.5]) p.color('#4b5157').at([0, y, 0], () => p.box(0.7, 0.1, 0.42)); p.color('#d9d5c8').at([0, -0.85, 0.85], () => p.lathe([[0, 0], [0.3, 0.02], [0.45, 0.12], [0.48, 0.22], [0.48, 1.48], [0.45, 1.58], [0.3, 1.68], [0, 1.7]], 24), [-PI / 2, 0, 0]); for (const y of [-0.45, 0.45]) p.color('#3c6b8f').at([0, y - 0.04, 0.85], () => p.lathe([[0.487, 0], [0.487, 0.08]], 24), [-PI / 2, 0, 0]); p.color('#4b5157').at([0, 0.2, 1.3], () => p.cyl(0.11, 0.11, 0.12, 14)); p.color('#b7372b').at([-0.38, -0.95, 0.3], () => p.box(0.24, 0.2, 0.42, { bevel: 0.03 })); k.on('rubber').color('#1f1f1f').tube([[-0.38, -1.05, 0.6], [-0.42, -1.2, 0.35], [-0.4, -1.12, 0.12], [-0.46, -1.0, 0.5]], 0.018, 6) }, [0, 0, PI / 2]); box(1.75, 1, 1.35, 5.3, 3.1, g2)
  silo(k, 6.85, 5.9, g(6.85, 5.9)); box(2.5, 2.5, 6.6, 6.85, 5.9, g(6.85, 5.9))
}
/** A corrugated grain silo with a conical roof, stiffeners, a caged ladder and an auger spout. */
function silo(k: K, x: number, y: number, z: number) {
  const m = k.on('metal'), R = 1.25, H = 4.9, pts: [number, number][] = [], n = 40
  for (let i = 0; i <= n; i++) pts.push([R + (i % 2 ? 0.014 : 0), (i * H) / n])
  k.at([x, y, z], () => {
    k.on('matte').color('#a09c91').at([0, 0, -BASE], () => k.on('matte').cyl(R + 0.2, R + 0.2, BASE + 0.18, 32, { bevel: 0.03 }))
    k.at([0, 0, 0.18], () => {
      k.on('paint').color('#aeb4b3').lathe(pts, 32, { sharp: true }); for (let i = 0; i < 12; i++) m.color('#a9b0b3').at([0, 0, 0], () => m.at([R + 0.03, 0, 0], () => m.box(0.04, 0.07, H)), [0, 0, (i * PI) / 6 + 0.13]); for (const q of [1.6, 3.25]) m.color('#939a9e').at([0, 0, q], () => m.lathe([[R + 0.03, 0], [R + 0.05, 0.03], [R + 0.03, 0.06]], 32))
      m.color('#aeb6b9').at([0, 0, H], () => m.lathe([[R + 0.1, -0.03], [R + 0.1, 0.03], [0.24, 0.78]], 32, { sharp: true })); for (let i = 0; i < 16; i++) { const a = (i * PI) / 8; m.color('#c6cccd').tube([[Math.cos(a) * (R + 0.09), Math.sin(a) * (R + 0.09), H + 0.05], [Math.cos(a) * 0.24, Math.sin(a) * 0.24, H + 0.8]], 0.018, 4) }
      m.color('#8c9396').at([0, 0, H + 0.76], () => m.cyl(0.25, 0.25, 0.14, 20)); m.color('#b9bfc1').at([0, 0, H + 0.9], () => m.cyl(0.36, 0.06, 0.16, 20))
      const a = -2.2, c = Math.cos(a), s = Math.sin(a); k.at([c * (R + 0.2), s * (R + 0.2), 0], () => {     // the ladder and its cage
        for (const u of [-0.2, 0.2]) m.color('#d0b13a').tube([[0, u, 0.1], [0, u, H + 0.3], [-0.35, u, H + 0.45]], 0.018, 6); for (let i = 0; i < 17; i++) m.tube([[0, -0.2, 0.3 + i * 0.28], [0, 0.2, 0.3 + i * 0.28]], 0.012, 5)
        for (let i = 0; i < 6; i++) { const q = 2.1 + i * 0.52; m.tube(Array.from({ length: 9 }, (_, j) => [0.36 * Math.sin((j * PI) / 8) * 1.1, -0.28 * Math.cos((j * PI) / 8), q] as V3), 0.012, 4) } for (const u of [0.9, PI / 2, PI - 0.9]) m.tube([[0.396 * Math.sin(u), -0.28 * Math.cos(u), 2.1], [0.396 * Math.sin(u), -0.28 * Math.cos(u), 4.7]], 0.01, 4)
      }, [0, 0, a])
      k.at([0, 0, 0], () => { bar(m, -0.4, 0.4, -R - 0.05, -R + 0.12, 0.35, 1.35, col('#8f979a')); bar(m, -0.33, 0.33, -R - 0.075, -R, 0.42, 1.28, STEEL); bar(k.on('paint'), 0.22, 0.27, -R - 0.13, -R - 0.05, 0.78, 0.95, col('#c23b2e')) }, [0, 0, -0.35]); quadSign(k, 0, -R - 0.03, 2.3)
    })
  })
}

/** Repair station: an open-fronted workshop north of the pad and a gantry crane at its mouth. */
function repairStation({ k, g, box }: Yard) {
  const m = k.on('matte'), t = k.on('metal'), p = k.on('paint'), cx = 0.5, cy = 3.6, X = 3.5, yb = 3.55, yf = 0.75, hb = 2.75, pitch = 0.2, hf = hb + (yb - yf) * pitch, clad = sheet('#b4553a', 0.24, 'paint', 0.032), inner = col('#c6c3b8'), trim = col('#33393c'), z = floor(g, cx - X, cx + X, cy, cy + yb)
  bar(m, cx - X, cx + X, PAD, cy + yb, z - 0.7, z, FLOOR); hazard(k, () => z - 0.045, cx - X, cx + X, cy + yf + 0.05, 0.16)
  k.at([cx, cy, z], () => {
    m.color('#98948a'); m.at([0, yb + 0.02, -0.65], () => m.box(2 * X + 0.14, 0.18, 0.95)); for (const s of [-1, 1]) m.at([s * X, (yb + yf) / 2, -0.65], () => m.box(0.18, yb - yf, 0.95))
    k.at([0, yb, 0.02], () => panel(k, { x0: -X, x1: X, z0: 0, z1: hb }, clad, 1), [0, 0, PI]); quad(m, [-X, yb - 0.05, 0], [X, yb - 0.05, 0], [X, yb - 0.05, hb], [-X, yb - 0.05, hb], inner, 0.75, 0.95)
    for (const s of [-1, 1]) {                                                 // side walls with a sloping top
      const len = yb - yf; k.at([s * X, (yb + yf) / 2, 0.02], () => panel(k, { x0: -len / 2, x1: len / 2, z0: 0, z1: hb }, clad, 2 + s), [0, 0, (s * PI) / 2])
      const o = s * X, a: V3 = [o, yf, hb], b: V3 = [o, yb, hb], c: V3 = [o, yf, hf]; p.color(clad.c, 0.9).face(s > 0 ? [a, b, c] : [b, a, c]); const i = s * (X - 0.05), q: V3[] = [[i, yb, 0], [i, yf, 0], [i, yf, hf], [i, yb, hb]]; m.color(inner, 0.85).face(s > 0 ? q : q.slice().reverse())
      t.color('#5b6165').at([o - s * 0.06, yf + 0.06, 0], () => t.box(0.14, 0.14, hf, { bevel: 0.01 })); beam(t, [o - s * 0.1, yb, hb - 0.08], [o - s * 0.1, yf - 0.4, hf + 0.0], 0.09, 0.16)
    }
    t.color('#5b6165'); beam(t, [-X, yf + 0.06, hf - 0.06], [X, yf + 0.06, hf - 0.06], 0.1, 0.2); beam(t, [0, yb, hb - 0.08], [0, yf - 0.4, hf], 0.08, 0.14)
    k.at([0, yb + 0.3, hb - 0.3 * pitch + 0.05], () => lean(k, 2 * X + 0.4, yb - yf + 0.95, pitch, sheet('#8c9598', 0.24, 'paint', 0.034), trim, 3), [0, 0, PI])
    bar(p, -1.5, 1.5, yf - 0.62, yf - 0.56, hf + 0.02, hf + 0.42, col('#2c3a40'), true); spanner(k, 0, yf - 0.63, hf + 0.22); for (const s of [-1, 1]) for (let i = 0; i < 4; i++) { const u = s * (0.75 + i * 0.17); p.color('#e3b32c').face([[u - 0.07, yf - 0.625, hf + 0.06], [u, yf - 0.625, hf + 0.06], [u + 0.07, yf - 0.625, hf + 0.38], [u, yf - 0.625, hf + 0.38]]) }
    // tool wall: a pegboard with spanners by size, hammers, saws, screwdrivers
    bar(m, -2.5, 0.5, yb - 0.09, yb - 0.05, 1.12, 2.25, col('#3f5a66'))
    for (let i = 0; i < 9; i++) { const h = 0.16 + i * 0.035, x = -2.35 + i * 0.13, y = yb - 0.105; t.color('#c4cacd').at([x, y, 2.12 - h], () => t.box(0.028, 0.012, h)); for (const q of [2.12 - h, 2.12]) t.at([x, y + 0.008, q], () => t.cyl(0.032, 0.032, 0.014, 8), [PI / 2, 0, 0]) }
    for (let i = 0; i < 4; i++) { const x = -1.0 + i * 0.2; m.color('#a8763f').at([x, yb - 0.11, 1.62], () => m.box(0.03, 0.025, 0.36)); t.color('#7d8386').at([x, yb - 0.115, 1.98], () => t.box(0.14, 0.05, 0.06, { bevel: 0.01 })) }
    for (let i = 0; i < 7; i++) { const x = -0.12 + i * 0.085; p.color(['#c2372b', '#e0b020', '#2d6ea3'][i % 3]).at([x, yb - 0.11, 1.98], () => p.cyl(0.018, 0.016, 0.11, 8)); t.color('#c4cacd').at([x, yb - 0.11, 1.8], () => t.cyl(0.007, 0.007, 0.18, 5)) }
    for (let i = 0; i < 6; i++) p.color(['#c2372b', '#2d6ea3', '#e0b020'][i % 3]).at([-2.3 + i * 0.3, yb - 0.17, 1.2], () => p.box(0.22, 0.17, 0.12, { bevel: 0.015 }))
    bar(m, 0.75, 1.6, yb - 0.08, yb - 0.05, 1.35, 2.1, col('#e6e2d4')); for (let i = 0; i < 5; i++) bar(m, 0.85, 1.35 + 0.15 * hash2(i, 2), yb - 0.085, yb - 0.08, 1.95 - i * 0.12, 1.97 - i * 0.12, DARK)
    // workbench with a vice, drawers and a robot battery on it
    m.color('#a87f4f').at([-1.0, 3.18, 0.86], () => m.box(3.0, 0.64, 0.07, { bevel: 0.01 })); for (const x of [-2.42, 0.42]) for (const y of [2.92, 3.44]) t.color('#4f6d7d').at([x, y, 0], () => t.box(0.06, 0.06, 0.86)); m.color('#7c6040').at([-1.0, 3.18, 0.22], () => m.box(2.8, 0.55, 0.04))
    p.color('#b23a2d').at([-1.9, 3.18, 0.1], () => p.box(0.62, 0.52, 0.74, { bevel: 0.02 })); for (let i = 0; i < 4; i++) bar(t, -2.05, -1.75, 2.9, 2.925, 0.22 + i * 0.17, 0.25 + i * 0.17, STEEL)
    p.color('#3d6d94').at([-0.1, 3.05, 0.93], () => { p.cyl(0.09, 0.08, 0.06, 12); p.at([0, 0.06, 0.06], () => p.box(0.13, 0.2, 0.12, { bevel: 0.015 })); p.at([0, -0.1, 0.06], () => p.box(0.13, 0.06, 0.12, { bevel: 0.015 })) }); t.color('#c4cacd').tube([[-0.1, 2.8, 1.03], [-0.1, 2.95, 1.03]], 0.018, 6).tube([[-0.21, 2.81, 1.03], [0.01, 2.81, 1.03]], 0.01, 5)
    p.color('#33383b').at([-0.95, 3.2, 0.93], () => p.box(0.5, 0.32, 0.2, { bevel: 0.02 })); k.on('glow').color('#4ef08a').at([-0.95, 3.036, 1.03], () => k.on('glow').box(0.2, 0.008, 0.025))
    for (let i = 0; i < 2; i++) for (let j = 0; j < 4; j++) k.at([1.55 + j * 0.42, 3.2, 0.42 + i * 0.95], () => wheel(k, 0.33 - 0.03 * i, 0.2, '#b9bdc0', 18), [0, 0, PI / 2]); for (const y of [2.98, 3.42]) for (const q of [0.12, 1.1]) t.color('#c78b2a').tube([[1.25, y, q], [3.1, y, q]], 0.025, 6); for (const x of [1.25, 3.1]) for (const y of [2.98, 3.42]) t.tube([[x, y, 0], [x, y, 1.9]], 0.025, 6)      // tyre rack
    k.at([-3.12, 2.35, 0], () => { drum(k, '#2f5f86'); k.at([0, 0.64, 0], () => drum(k, '#a3392c')) }); k.at([-3.15, 1.55, 0], () => { p.color('#c9502b').at([0, -0.45, 0.42], () => p.lathe([[0, 0], [0.12, 0.02], [0.19, 0.12], [0.19, 0.78], [0.12, 0.88], [0, 0.9]], 14), [-PI / 2, 0, 0]); p.color('#30363a').at([0, 0.02, 0.6], () => p.box(0.26, 0.34, 0.24, { bevel: 0.03 })); for (const y of [-0.28, 0.28]) k.at([0, y, 0.13], () => wheel(k, 0.13, 0.07, '#8b9094', 10), [0, 0, PI / 2]) })   // compressor
    for (const x of [-1.8, 1.8]) { bar(p, x - 0.7, x + 0.7, 1.75, 1.95, 2.86, 2.93, trim, true); bar(k.on('glow'), x - 0.66, x + 0.66, 1.79, 1.91, 2.845, 2.86, col('#fff6dc'), true); for (const s of [-0.5, 0.5]) t.color('#777').tube([[x + s, 1.85, 2.93], [x + s, 1.85, hb + (yb - 1.85) * pitch]], 0.008, 3) }
  })
  box(2 * X, 0.14, hb, cx, cy + yb, z); for (const s of [-1, 1]) box(0.14, yb - yf, hb, cx + s * X, cy + (yb + yf) / 2, z); box(5.9, 0.6, 1.0, cx + 0.1, cy + 3.18, z)
  // the gantry crane: two A-frames on castors, an I-beam, a trolley with a chain hoist
  const y = 3.2, gx = 3.15, H = 3.15, yellow = '#e0a81e', zg = Math.max(g(cx - gx, y), g(cx + gx, y)) + 0.05
  k.at([cx, y, zg], () => {
    for (const s of [-1, 1]) {
      p.color(yellow); for (const d of [-1, 1]) { beam(p, [s * gx, d * 0.75, 0.16], [s * gx, d * 0.09, H], 0.09, 0.09); k.on('rubber').color('#2a2a2a').at([s * gx - 0.03, d * 0.75, 0.08], () => k.on('rubber').cyl(0.08, 0.08, 0.06, 12), [0, PI / 2, 0]) } beam(p, [s * gx, -0.75, 0.2], [s * gx, 0.75, 0.2], 0.09, 0.09); beam(p, [s * gx, -0.42, 1.65], [s * gx, 0.42, 1.65], 0.06, 0.06); beam(p, [s * gx, 0, 2.55], [s * (gx - 0.6), 0, H], 0.07, 0.07)
    }
    const l = 2 * gx + 0.5; p.at([0, 0, H], () => { p.box(l, 0.16, 0.022); p.at([0, 0, 0.022], () => p.box(l, 0.014, 0.2)); p.at([0, 0, 0.222], () => p.box(l, 0.16, 0.022)) }); for (let i = 0; i < 6; i++) k.on('matte').color('#1f1f1f').at([-l / 2 + 0.12 + (i % 3) * 0.16 + (i > 2 ? l - 0.56 : 0), -0.009, H + 0.03], () => k.on('matte').box(0.08, 0.016, 0.18))
    k.at([0.45, 0, H], () => { p.color('#3a4146'); for (const d of [-1, 1]) { p.at([0, d * 0.1, -0.16], () => p.box(0.26, 0.014, 0.34, { bevel: 0.004 })); for (const x of [-0.08, 0.08]) t.color('#9ba1a4').at([x, d * 0.09, 0.06], () => t.cyl(0.035, 0.035, 0.03, 10, { mid: true }), [PI / 2, 0, 0]) } p.color('#c2372b').at([0, 0, -0.45], () => p.box(0.34, 0.22, 0.28, { bevel: 0.05 })); t.color('#b5bbbe'); chain(t, 0.05, -0.45, 0.42); chain(t, -0.12, -0.45, 0.24); t.at([0.05, 0, -0.93], () => { t.box(0.07, 0.05, 0.08, { bevel: 0.01 }); t.tube(Array.from({ length: 9 }, (_, i) => [0.05 * Math.sin(i * 0.62), 0, -0.055 + 0.05 * Math.cos(i * 0.62)] as V3), 0.013, 6) }) })
  })
  for (const s of [-1, 1]) box(0.16, 1.6, H, cx + s * gx, y, zg)
  k.at([4.75, 4.6, g(4.75, 4.6) + 0.02], () => { crate(k, 0.8, 0.7, 0.5, '#7f8a8f', '#5f676b') }); box(0.8, 0.7, 0.5, 4.75, 4.6, g(4.75, 4.6)); k.at([-3.2, -2.9, g(-3.2, -2.9) + 0.045], () => { p.color('#e07a1f').lathe([[0.17, 0], [0.17, 0.03], [0.11, 0.03], [0.025, 0.5], [0, 0.5]], 14, { sharp: true }); p.color('#f1f1ea').at([0, 0, 0.2], () => p.lathe([[0.083, 0], [0.057, 0.11]], 14)) })
}
/** Chain links hanging from z, each turned a quarter against the last. */
const chain = (m: Mesher, x: number, z: number, len: number) => { for (let i = 0; i < Math.floor(len / 0.05); i++) m.at([x, 0, z - i * 0.05], () => { for (const s of [-1, 1]) m.tube([[s * 0.012, 0, 0], [s * 0.012, 0, -0.065]], 0.0055, 4, { cap: false }) }, [0, 0, (i % 2) * (PI / 2)]) }
/** A white open-ended spanner lying flat on a sign. */
function spanner(k: K, x: number, y: number, z: number) {
  const p = k.on('paint').color('#f0ede2')
  p.at([x, y, z], () => { p.face([[-0.38, 0, -0.035], [0.38, 0, -0.035], [0.38, 0, 0.035], [-0.38, 0, 0.035]]); for (const s of [-1, 1]) p.at([s * 0.4, 0, 0], () => p.at([0, 0.006, 0], () => p.prism(Array.from({ length: 13 }, (_, i) => { const a = 0.55 + (i * (2 * PI - 1.1)) / 12; return [Math.cos(a) * 0.12, Math.sin(a) * 0.12] as [number, number] }).concat([[0.02, -0.045], [0.02, 0.045]]), 0.008), [PI / 2, 0, s > 0 ? 0 : PI]), [0, 0, 0]) }, [0, -0.35, 0])
}

const BAY: Record<string, THREE.Color> = { solar_dock: GREEN, wind_dock: GREEN, storage: WHITE, repair_station: col('#e3b32c') }
/** The farm's own yard: one group per site at (x, y, ground), its open side turned towards `face(site)`. */
export function buildYard(sites: Site[], groundAt: Ground, face: (s: Site) => number): THREE.Group {
  const root = new THREE.Group()
  root.name = 'yard'
  sites.forEach((s, i) => {
    // `way` is the quarter the robots come from (0 east, 1 north, ...); what is left of the angle turns the whole site a little
    const open = face(s), way = Math.round(open / (PI / 2)), shift = (way & 3) === 1 ? -1 : 0
    const heading = open - ((way - shift) * PI) / 2, z = groundAt(s.x, s.y), c = Math.cos(heading), q = Math.sin(heading), group = new THREE.Group(), k = newKit(), label = s.kind.replace('_', ' '), seed = i + 1
    const y: Yard = { k, g: (lx, ly) => groundAt(s.x + lx * c - ly * q, s.y + lx * q + ly * c) - z, box: (w, d, h, x, by, bz = 0) => group.add(proxyBox([w, d, h], [x, by, bz + h / 2], 'yard')) }     // no label of its own: the LiDAR reports the site, not each box
    group.name = s.id; group.userData.kind = 'yard'; group.userData.label = label
    group.position.set(s.x, s.y, z); group.rotation.z = heading
    turned(y, way - shift + 1, (f) => { pad(f, seed); bay(k, f.g, BAY[s.kind] ?? WHITE); if (s.kind === 'repair_station') hazard(k, f.g, -PAD + 0.1, PAD - 0.1, -PAD + 0.2) })
    if (s.kind === 'solar_dock') solarDock(y, seed)
    else if (s.kind === 'wind_dock') group.add(windDock(y, heading, seed))
    else if (s.kind === 'storage') storage(y, seed)
    else if (s.kind === 'repair_station') repairStation(y)
    group.add(k.build(SURFACES)); root.add(group)
  })
  return root
}

// ================================================================ the model lab
const flat: Ground = () => 0, hilly: Ground = (x, y) => 0.35 * Math.sin(x * 0.09) + 0.3 * Math.cos(y * 0.11) + 0.02 * x
/** An outline L x W centred on (x, y), turned by `deg`, as satellite detection reports it (lng = x, lat = y here). */
const outline = (x: number, y: number, L: number, W: number, deg = 0): Obstacle => {
  const a = (deg * PI) / 180, pts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([p, q]) => [x + ((p * L) / 2) * Math.cos(a) - ((q * W) / 2) * Math.sin(a), y + ((p * L) / 2) * Math.sin(a) + ((q * W) / 2) * Math.cos(a)])
  return { kind: 'building', area_m2: L * W * 0.92, lnglat: [...pts, pts[0]] }
}
const same = (lat: number, lng: number): [number, number] => [lng, lat]
/** One outline on its own; `turn` picks the i-th of its kind, by building (and dropping) the ones before it. */
const single = (L: number, W: number, make?: (k: K, p: Plot) => number, n = 0) => () => {
  if (!make) return buildNeighbours([outline(0, 0.01, L, W)], same, flat)
  const k = newKit(); make(k, { L, W, n, r: rng(n * 31 + 7), g: flat, deep: BASE, clear: () => true }); return k.build(SURFACES)
}
/** Sites with grey blocks for robots on the parking ring; `face` is the side they come from (0 east, PI / 2 north). */
const farmstead = (kinds: string[], g: Ground, face = -PI / 2) => {
  const sites = kinds.map((kind, i) => ({ id: kind, kind, x: (i - (kinds.length - 1) / 2) * 15, y: 0 })), root = buildYard(sites, g, () => face)
  for (const s of sites) for (let i = 0; i < 5; i++) {
    const robot = new THREE.Mesh(new THREE.BoxGeometry(2, 1.3, 1.2), new THREE.MeshStandardMaterial({ color: 0xc8602a })), x = s.x + 2.2 * Math.cos(i * 0.4 * PI), y = 2.2 * Math.sin(i * 0.4 * PI)
    robot.position.set(x, y, g(x, y) + 0.75); robot.castShadow = true; root.add(robot)
  }
  return root
}
const KINDS = ['solar_dock', 'wind_dock', 'storage', 'repair_station'], site = (kind: string) => () => farmstead([kind], flat)
/** Put a composed scene on rolling ground of its own, to see how foundations, pads and fences meet a slope. */
const land = (g: THREE.Group, h: Ground) => {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(200, 160, 100, 80), new THREE.MeshStandardMaterial({ color: 0x7d7a4c, roughness: 1 })), p = m.geometry.attributes.position
  for (let i = 0; i < p.count; i++) p.setZ(i, h(p.getX(i), p.getY(i)))
  m.geometry.computeVertexNormals(); m.receiveShadow = true; g.add(m); g.userData.ownGround = true
  return g
}
/** Three outlines of the test farm, as detected. */
const REAL: Obstacle[] = [
  { kind: 'building', area_m2: 139, lnglat: [[-120.2508867, 36.9289768], [-120.2508867, 36.928831], [-120.2507311, 36.928831], [-120.2507311, 36.9289768]] },
  { kind: 'building', area_m2: 49, lnglat: [[-120.2508706, 36.9286766], [-120.2508706, 36.9285908], [-120.2507901, 36.9285908], [-120.2507901, 36.9286766]] },
  { kind: 'building', area_m2: 214, lnglat: [[-120.2508491, 36.9285265], [-120.2508491, 36.9282478], [-120.2507311, 36.9282478], [-120.2507311, 36.9285265]] },
]
export const lab: Record<string, () => THREE.Object3D> = {
  solar_dock: site('solar_dock'), wind_dock: site('wind_dock'), storage: site('storage'), repair_station: site('repair_station'),
  yard: () => land(farmstead(KINDS, hilly), hilly), 'yard-east': () => land(farmstead(KINDS, hilly, 0), hilly), 'yard-north': () => land(farmstead(KINDS, hilly, PI / 2), hilly), 'yard-west': () => land(farmstead(KINDS, hilly, PI), hilly),
  house1: single(11, 7.6, house, 0), house2: single(12, 8.8, house, 1), house3: single(16, 13.8, house, 2), house4: single(9.5, 6.2, house, 3),
  barn1: single(24, 11, barn, 0), barn2: single(30, 10.5, barn, 1), metal: single(30, 9, metalShed, 0), poultry: single(56, 8.5, poultry, 0), open: single(17, 6, openShed, 0), stable: single(17, 6, stable, 0),
  small1: single(9.1, 6.2, garage, 0), small2: single(9.1, 4.7, shed, 0), small3: single(12.7, 3.8, mobileHome, 0), small4: single(12.2, 5.2, containers, 0), bales: single(25, 1.4),
  street: () => {                                                             // twelve outlines in two rows along a lane, their fronts to the origin
    const sizes = [[11, 7.6], [9.5, 7.2], [16, 13.8], [9.1, 6.2], [17.5, 6.2], [11.4, 8.6], [30.8, 10.5], [12.7, 3.8], [10, 6.7], [9.1, 4.7], [29.8, 8.8], [11.8, 6.7]], x = [-34, -34], out: Obstacle[] = []
    sizes.forEach(([L, W], i) => { const row = i < 6 ? 0 : 1; out.push(outline(x[row] + L / 2, 14 + row * 24 + W / 2 + (i % 3), L, W, (i % 4) - 1.5)); x[row] += L + 5 })
    return land(buildNeighbours(out, same, hilly), hilly)
  },
  real: () => { const lat0 = 36.92883, lng0 = -120.2514; return buildNeighbours(REAL, (lat, lng) => [(lng - lng0) * 111320 * Math.cos((lat0 * PI) / 180), (lat - lat0) * 110540], flat) },
}
