/** The farm's ground as one continuous surface, and the countryside around it.
 *
 * What lies where is not modelled as separate slabs and planes (those sink into or float over a sloping
 * terrain) but looked up by the fragment shader of a single terrain mesh:
 *   mask   signed distances to roads, tracks and the headland, so edges stay sharp however close you look;
 *   place  signed distances to wet spots and the field edge, plus which section a point belongs to;
 *   flow   the direction wheels go, for the streaks they wear;
 *   bedGeo / bedDyn  every section's rectangle, and its soil, moisture and layer colour (a few bytes to change).
 * What it looks like is a small picture of turf, crumbled soil and gravel, painted blade by blade and clod by
 * clod when the farm is built (`grainData`), laid over the ground at three sizes at once, under broad noise.
 * The graphics chip filters it, so it is as fine as the screen can show at any distance and hardly shimmers;
 * its heights decide where grass gives way to soil, so every edge breaks up into tufts and clods.
 *
 * Beyond the terrain bounds the same meadow runs on to a hedge and into a patchwork of fields, hills and
 * tree lines out to 2.5 km (`landscape`). */
import * as THREE from 'three'
import type { TerrainGrid, WorldConfig } from '../../lib/world'
import { FOLIAGE } from './materials'
import { hash2, Mesher, noHit, rng, type Rng } from './mesh'
import type { TreeSpot } from './vegetation'

export interface Ground {
  group: THREE.Group
  /** Is this open meadow (not a bed, track, pad, yard or wet spot)? */
  isGrass(x: number, y: number): boolean
  setBed(i: number, soil: THREE.Color, moisture: number): void
  setLayer(i: number, colour: THREE.Color | null): void
  setSatellite(tex: { texture: THREE.Texture; uv: (x: number, y: number) => [number, number] } | null): void
  /** Trees of the countryside near enough to be seen as trees; the caller plants them. */
  trees: TreeSpot[]
  update(time: number): void
  dispose(): void
}
type P2 = readonly [number, number]
type Height = (x: number, y: number) => number

const MASK = 2048                 // texels over the longer side of the farm
const LAND = 1280, REACH = 2500   // landscape map texels, and how far the countryside goes (m)
const COLS = 128                  // sections per row of the section textures
const VERGE = 4                   // grass between a hedge and the crop (m); also hides the coarse field-id texels
const { clamp, lerp, smoothstep } = THREE.MathUtils

// ---- maps: byte images in ground coordinates

/** Four bytes per texel over a rectangle of ground. */
class ByteMap {
  readonly data: Uint8Array
  readonly x0: number; readonly y0: number; readonly cell: number; readonly w: number; readonly h: number
  constructor(x0: number, y0: number, width: number, height: number, cell: number) {
    this.x0 = x0; this.y0 = y0; this.cell = cell; this.w = Math.ceil(width / cell); this.h = Math.ceil(height / cell)
    this.data = new Uint8Array(this.w * this.h * 4)
  }
  /** Offset of the texel under a point, or -1. */
  at(x: number, y: number) {
    const i = Math.floor((x - this.x0) / this.cell), j = Math.floor((y - this.y0) / this.cell)
    return i < 0 || j < 0 || i >= this.w || j >= this.h ? -1 : (j * this.w + i) * 4
  }
  max(o: number, v: number) { if (v > this.data[o]) this.data[o] = v }
  /** Visit every texel within `reach` of the segment a-b with its distance to it and the position t (0..1) of the closest point. */
  near(a: P2, b: P2, reach: number, fn: (o: number, d: number, t: number) => void) {
    const { x0, y0, cell, w, h } = this, dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1e-9
    const slant = Math.abs(dy) > 1e-6 ? (reach * Math.sqrt(l2)) / Math.abs(dy) : Infinity
    const lo = Math.min(a[0], b[0]) - reach, hi = Math.max(a[0], b[0]) + reach
    const j1 = Math.min(h - 1, Math.floor((Math.max(a[1], b[1]) + reach - y0) / cell))
    for (let j = Math.max(0, Math.floor((Math.min(a[1], b[1]) - reach - y0) / cell)); j <= j1; j++) {
      const y = y0 + (j + 0.5) * cell, xl = slant === Infinity ? 0 : a[0] + ((y - a[1]) / dy) * dx     // only the part of the row the strip crosses
      const from = Math.max(0, Math.floor((Math.max(lo, xl - slant) - x0) / cell)), to = Math.min(w - 1, Math.floor((Math.min(hi, xl + slant) - x0) / cell))
      for (let i = from; i <= to; i++) {
        const px = x0 + (i + 0.5) * cell - a[0], py = y - a[1], t = Math.max(0, Math.min(1, (px * dx + py * dy) / l2))
        const ex = px - t * dx, ey = py - t * dy, d = Math.sqrt(ex * ex + ey * ey)
        if (d < reach) fn((j * w + i) * 4, d, t)
      }
    }
  }
  /** Visit every texel whose centre is inside a polygon. */
  fill(poly: readonly P2[], fn: (o: number) => void) {
    const ys = poly.map((p) => p[1]), xs: number[] = []
    const j1 = Math.min(this.h - 1, Math.floor((Math.max(...ys) - this.y0) / this.cell))
    for (let j = Math.max(0, Math.floor((Math.min(...ys) - this.y0) / this.cell)); j <= j1; j++) {
      const y = this.y0 + (j + 0.5) * this.cell
      xs.length = 0
      for (let k = 0; k < poly.length; k++) { const p = poly[k], q = poly[(k + 1) % poly.length]; if (p[1] > y !== q[1] > y) xs.push(p[0] + ((y - p[1]) / (q[1] - p[1])) * (q[0] - p[0])) }
      xs.sort((a, b) => a - b)
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const to = Math.min(this.w - 1, Math.ceil((xs[k + 1] - this.x0) / this.cell - 0.5) - 1)
        for (let i = Math.max(0, Math.ceil((xs[k] - this.x0) / this.cell - 0.5)); i <= to; i++) fn((j * this.w + i) * 4)
      }
    }
  }
  texture(mips: boolean) {
    const t = new THREE.DataTexture(this.data, this.w, this.h)
    t.magFilter = THREE.LinearFilter; t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter
    t.generateMipmaps = mips; t.anisotropy = mips ? 4 : 1; t.needsUpdate = true
    return t
  }
  get rect() { return new THREE.Vector4(this.x0, this.y0, 1 / (this.w * this.cell), 1 / (this.h * this.cell)) }
}
/** Distance inside an edge, -2..6 m, as a byte (the shader undoes it). */
const sdf = (d: number) => clamp(((d + 2) / 8) * 255, 0, 255)

// ---- roads

/** A road as it is drawn: a smooth line, the half width, and which of its ends run out into the grass. */
interface Road { line: P2[]; half: number; free: [boolean, boolean] }

/** The roads to draw. Those of the world config were traced from a satellite photo and come as short pieces,
 * with loops round the neighbours' buildings. Pieces whose ends face each other are joined; every loop is
 * opened where it is longest (or runs through a yard); short stubs and islands that lead nowhere are left out. */
function roadLines(tracks: WorldConfig['tracks'], sites: readonly { x: number; y: number }[]): Road[] {
  interface Piece { a: number; b: number; line: P2[]; width: number; cost: number }
  const gap = (p: P2, q: P2) => Math.hypot(q[0] - p[0], q[1] - p[1]), length = (l: readonly P2[]) => l.reduce((s, p, k) => s + (k ? gap(l[k - 1], p) : 0), 0)
  const nodes: P2[] = [], ways: Piece[] = []
  const node = (p: P2) => { const i = nodes.findIndex((q) => gap(p, q) < 3); return i < 0 ? nodes.push(p) - 1 : i }
  for (const t of tracks) if (t.kind === 'road' && t.coords.length > 1) {
    const line = t.coords.map((p): P2 => [p[0], p[1]]), yard = sites.some((s) => line.some((p) => gap(p, [s.x, s.y]) < 11))
    ways.push({ a: node(line[0]), b: node(line[line.length - 1]), line, width: t.width, cost: length(line) * (yard ? 3 : 1) })
  }
  // where two ends look at each other across a gap, the road goes on; the longer the gap, the straighter it has to be
  const ends = ways.flatMap((w, k) => [w.line, [...w.line].reverse()].map((l, e) => { const n = l.length - 1, d = gap(l[n - 1], l[n]) || 1; return { k, at: e ? w.a : w.b, p: l[n], x: (l[n][0] - l[n - 1][0]) / d, y: (l[n][1] - l[n - 1][1]) / d } }))
  const joins: Piece[] = []
  for (const s of ends) for (const t of ends) if (s.k < t.k && s.at !== t.at) {
    const d = gap(s.p, t.p), dx = (t.p[0] - s.p[0]) / d, dy = (t.p[1] - s.p[1]) / d, straight = Math.min(s.x * dx + s.y * dy, -t.x * dx - t.y * dy)
    if (d < 12 ? straight > 0.2 : d < 24 ? straight > 0.7 : d < 52 && straight > 0.93) joins.push({ a: s.at, b: t.at, line: [nodes[s.at], nodes[t.at]], width: Math.min(ways[s.k].width, ways[t.k].width), cost: 1000 + d })
  }
  // a tree of the cheapest pieces, gaps last: no loops
  const root = nodes.map((_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])))
  let kept = [...ways, ...joins].sort((p, q) => p.cost - q.cost).filter((w) => { const a = find(w.a), b = find(w.b); root[a] = b; return a !== b })
  const at = (i: number) => kept.filter((w) => w.a === i || w.b === i)
  /** A line of pieces from a dead end to the next fork or the other end. */
  const twig = (w: Piece, i: number) => {
    const run = [w]
    for (let k = w.a === i ? w.b : w.a, on = at(k); ; on = at(k)) {
      if (on.length !== 2) return { run, fork: on.length > 2, l: run.reduce((s, x) => s + length(x.line), 0) }
      const next = on[0] === run[run.length - 1] ? on[1] : on[0]
      run.push(next); k = next.a === k ? next.b : next.a
    }
  }
  const touches = (l: readonly P2[]) => tracks.some((t) => t.kind !== 'road' && t.coords.some((p) => l.some((q) => gap(q, [p[0], p[1]]) < 6)))
  for (;;) {
    const loose = nodes.flatMap((_, i) => { const on = at(i); return on.length === 1 ? [twig(on[0], i)] : [] })
      .filter((t) => t.l < 45 && !t.run.some((w) => touches(w.line))).sort((p, q) => p.l - q.l)[0]
    if (!loose) break
    kept = kept.filter((w) => !loose.run.includes(w))
  }
  // chain what is left into long lines, straight on at a fork, and round the corners off
  const roads: Road[] = [], left = new Set(kept)
  const heading = (w: Piece, i: number) => { const l = w.a === i ? w.line : [...w.line].reverse(), n = Math.min(2, l.length - 1), d = gap(l[0], l[n]) || 1; return [(l[n][0] - l[0][0]) / d, (l[n][1] - l[0][1]) / d] }
  for (const start of [...kept].sort((p, q) => length(q.line) - length(p.line))) {
    if (!left.delete(start)) continue
    let line = start.line, weight = 0, sum = 0
    const free: [boolean, boolean] = [true, true], count = (w: Piece) => { const l = length(w.line); weight += l; sum += l * Math.min(w.width, 6) }
    count(start)
    for (const e of [1, 0]) {
      for (let i = e ? start.b : start.a, last = start; ;) {
        const h = heading(last, i), next = at(i).filter((w) => left.has(w)).map((w) => { const g = heading(w, i); return { w, c: -g[0] * h[0] - g[1] * h[1] } }).sort((p, q) => q.c - p.c)[0]
        if (!next || next.c < 0.1) { free[e] = at(i).length === 1; break }
        const add = next.w.a === i ? next.w.line : [...next.w.line].reverse()
        line = e ? [...line, ...add.slice(1)] : [...[...add].reverse(), ...line.slice(1)]
        left.delete(next.w); count(next.w); last = next.w; i = next.w.a === i ? next.w.b : next.w.a
      }
    }
    for (let k = 0; k < 3; k++) line = [line[0], ...line.slice(1).flatMap((q, i): P2[] => { const p = line[i]; return [[p[0] * 0.75 + q[0] * 0.25, p[1] * 0.75 + q[1] * 0.25], [p[0] * 0.25 + q[0] * 0.75, p[1] * 0.25 + q[1] * 0.75]] }), line[line.length - 1]]
    roads.push({ line, half: Math.max(3.4, Math.min(5, sum / weight)) / 2, free })
  }
  return roads
}

// ---- the grain: turf, soil and gravel as one small tiling picture each

const GRAIN = 512                 // texels of a tile; the shader lays it 2.6 m wide, so one is 5 mm

let grainBytes: Uint8Array | null = null
/** Three tiles (turf, soil, gravel), four bytes a texel: slope along x and y, tone and height, all neutral at
 * the middle. Tones near the top are odd ones out: dead blades in the turf, straw on the soil. */
function grainData() {
  const N = GRAIN, M = N - 1, out = new Uint8Array(N * N * 4 * 3), r = rng(11), h = new Float32Array(N * N), tone = new Float32Array(N * N)
  const rough = Array.from({ length: 4096 }, () => r.next())
  let next = 0
  const dot = (x: number, y: number, z: number, t: number) => { const i = (((y + N) & M) * N) | ((x + N) & M); if (z > h[i]) { h[i] = z; tone[i] = t } }
  /** A blade or straw: from (x, y) along angle a, bending, narrowing, rising from z0 to z1. */
  const blade = (x: number, y: number, a: number, len: number, w: number, z0: number, z1: number, t: number, bend: number, dark = 0.55) => {
    let c = Math.cos(a), d = Math.sin(a)
    const turn = (bend * 0.8) / len
    for (let s = 0; s < len; s += 0.8) {
      const u = s / len, k = w * (1 - u * u * 0.8), z = z0 + (z1 - z0) * u * (2.3 - 1.4 * u), shade = t * (dark + (1.1 - dark) * u)
      x += c * 0.8; y += d * 0.8; c -= d * turn; d += c * turn
      for (let e = -k; e <= k; e += 0.8) dot(x - d * e, y + c * e, z - Math.abs(e) * 0.4, shade)
    }
  }
  /** A clod or stone: a squashed dome with a rough top; the ones large enough to see are broken off on two sides. */
  const lump = (x: number, y: number, R: number, tall: number, z: number, t: number) => {
    const a = r.range(0, 6.3), c = Math.cos(a) / R, s = Math.sin(a) / R, q = r.range(1, 1.4), p = r.range(-0.35, 0.35), o = r.range(-0.35, 0.35), e = Math.ceil(R * 1.2)
    const cut = R > 2 ? r.range(0.45, 1) : 9, cut2 = R > 2 ? r.range(0.45, 1) : 9
    for (let j = -e; j <= e; j++) for (let i = -e; i <= e; i++) {
      const u = i * c + j * s, v = (j * c - i * s) * q, d = u * u * (1 + p * v) + v * v * (1 + o * u)
      if (d >= 1) continue
      const up = Math.min(Math.sqrt(1 - d), (cut - u - 0.4 * v) * 2, (cut2 + 0.5 * u - 0.85 * v) * 2)
      if (up > 0) { const k = rough[next++ & 4095]; dot(x + i, y + j, z + tall * (up + 0.14 * k), t * (0.8 + 0.22 * up + 0.1 * k)) }
    }
  }
  /** Turn heights and tones into bytes: hollows darker, the average tone exactly neutral. */
  const bake = (layer: number, relief: number, shade: number) => {
    let zs = 0, z2 = 0, ts = 0
    for (const z of h) { zs += z; z2 += z * z }
    const mean = zs / (N * N), sd = Math.sqrt(z2 / (N * N) - mean * mean)
    for (let i = 0; i < h.length; i++) ts += tone[i] *= 1 + shade * clamp((h[i] - mean) / sd, -1.8, 1.2)
    const k = 127.5 / (ts / (N * N)), byte = (v: number) => clamp(128 + v * 127, 0, 255)
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const at = j * N + i, o = (layer * N * N + at) * 4
      out[o] = byte((h[j * N + ((i + 1) & M)] - h[j * N + ((i - 1) & M)]) * relief)
      out[o + 1] = byte((h[((j + 1) & M) * N + i] - h[((j - 1) & M) * N + i]) * relief)
      out[o + 2] = clamp(tone[at] * k, 0, 255); out[o + 3] = byte((h[at] - mean) / (sd * 2.5))
    }
  }
  const any = () => r.next() * N, floor = (z: number, t: number, wild: number) => { for (let i = 0; i < h.length; i++) { h[i] = z * r.next(); tone[i] = t * (1 + wild * (r.next() - 0.5)) } }

  // turf: tufts of blades leaning outwards, single blades between them, clover leaves, a few dead stalks
  floor(1.5, 0.5, 0.4)
  for (let k = 0; k < 420; k++) {
    const x = any(), y = any(), big = r.range(0.5, 1.25), t = r.range(0.75, 1.2)
    for (let b = 0; b < 12; b++) { const a = r.range(0, 6.3), o = r.range(0, 11) * big; blade(x + Math.cos(a) * o, y + Math.sin(a) * o, a + r.range(-1.1, 1.1), r.range(9, 26) * big, r.range(0.7, 1.4), 2, r.range(5, 11) * big, t * r.range(0.8, 1.25), r.range(-0.9, 0.9)) }
  }
  for (let k = 0; k < 5200; k++) blade(any(), any(), r.range(0, 6.3), r.range(8, 20), r.range(0.6, 1.2), 1.5, r.range(3, 8), r.range(0.65, 1.2), r.range(-1, 1))
  for (let k = 0; k < 420; k++) { const x = any(), y = any(), t = r.range(0.85, 1.05); for (let l = 0; l < 3; l++) lump(x + 2.6 * Math.cos(l * 2.1 + k), y + 2.6 * Math.sin(l * 2.1 + k), r.range(1.9, 2.7), 1.5, r.range(3, 6), t) }
  for (let k = 0; k < 170; k++) blade(any(), any(), r.range(0, 6.3), r.range(10, 26), 0.6, 4, 8, 2.3, r.range(-0.4, 0.4), 0.9)
  bake(0, 0.07, 0.2)

  // soil: clods of every size, many small ones to one big one, and bits of straw
  floor(1.2, 0.9, 0.4)
  for (let k = 0; k < 10500; k++) { const R = Math.min(12, 1.5 / Math.sqrt(1.003 - r.next())); lump(any(), any(), R, R * r.range(0.45, 0.8), r.range(-0.4, 0.3) * R, r.range(0.88, 1.1)) }
  for (let k = 0; k < 90; k++) blade(any(), any(), r.range(0, 6.3), r.range(8, 26), r.range(0.4, 0.8), 7, 9, 2.4, r.range(-0.15, 0.15), 1)
  bake(1, 0.17, 0.16)

  // gravel: stones side by side
  floor(0.8, 0.6, 0.4)
  for (let k = 0; k < 11000; k++) { const R = r.range(1.3, 3.6) * (r.next() < 0.06 ? 1.7 : 1); lump(any(), any(), R, R * 0.7, r.range(0, 1), r.range(0.7, 1.35)) }
  bake(2, 0.2, 0.16)
  return out
}
function grainTexture() {
  const t = new THREE.DataArrayTexture(grainBytes ??= grainData(), GRAIN, GRAIN, 3)
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter
  t.generateMipmaps = true; t.anisotropy = 4; t.needsUpdate = true
  return t
}

// ---- the shader

const col = (hex: string) => { const c = new THREE.Color(hex); return `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})` }

const NOISE = /* glsl */ `
uniform sampler2D uDirs;                                         // a table of random directions
varying vec3 vPos;
varying vec2 vBroad;                                             // the two widest octaves
float px;                                                        // how much ground one pixel covers (m)
const mat2 R1 = mat2(0.8, 0.6, -0.6, 0.8), R2 = mat2(0.28, 0.96, -0.96, 0.28);
vec2 dirAt(ivec2 i) { return texelFetch(uDirs, i & 255, 0).rg * 2.0 - 1.0; }
/** Gradient noise, about -1..1, with its slope g; zero once a wavelength is only a few pixels. */
float octave(vec2 p, float wl, mat2 m, out vec2 g) {
  g = vec2(0.0);
  float k = 1.0 - smoothstep(0.2, 0.55, px / wl);
  if (k <= 0.0) return 0.0;
  k *= 1.7;
  vec2 q = m * p / wl, i = floor(q), f = q - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  ivec2 n = ivec2(i);
  vec2 ga = dirAt(n), gb = dirAt(n + ivec2(1, 0)), gc = dirAt(n + ivec2(0, 1)), gd = dirAt(n + 1);
  float a = dot(ga, f), b = dot(gb, f - vec2(1, 0)) - a, c = dot(gc, f - vec2(0, 1)) - a, d = dot(gd, f - 1.0) - a - b - c;
  vec2 s = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd) + du * (vec2(b, c) + d * u.yx);
  g = (k / wl) * (s * m);
  return k * (a + b * u.x + c * u.y + d * u.x * u.y);
}
`

const COMMON = /* glsl */ `
uniform float uTime;
uniform sampler2DArray uGrain;
struct Surf { vec3 c; float rough; float metal; vec2 g; };       // colour, roughness, mirror, slope of the relief
struct Grain { float k; float h; float odd; vec2 g; };           // tone (about 1), height (-1..1), dead blades or straw, slope
vec2 ddx, ddy;
float v0, v1, v2, v3; vec2 g3;                                   // noise octaves (-1..1) and their slopes
void noises(vec2 p) {
  ddx = dFdx(p); ddy = dFdy(p);
  px = max(1e-4, sqrt(length(ddx) * length(ddy)));
  vec2 g;
  #ifdef FARM
    v0 = vBroad.x; v1 = vBroad.y;
  #else
    v0 = octave(p, 83.0, R1, g); v1 = octave(p, 23.0, R2, g);
  #endif
  v2 = octave(p, 6.1, R1, g); v3 = octave(p, 1.7, R2, g3);
}
/** Turf (0), soil (1) or gravel (2) at three sizes at once, and a fourth when the eye is right above it.
 * At the widest size everything is lumps: the soil's picture then reads as tussocks, or as uneven ground. */
Grain grain(float layer, float broad, vec2 p) {
  vec4 a = vec4(0.0), b = texture(uGrain, vec3(R2 * p / 9.3, layer)) - 0.5, c = texture(uGrain, vec3(p.yx / 37.0, 1.0)) - 0.5;
  if (px < 0.3) a = texture(uGrain, vec3(R1 * p / 2.6, layer)) - 0.5;                       // averaged out beyond that
  Grain o = Grain(1.0 + 1.8 * a.b + broad * (1.6 * min(b.b, 0.25) + 1.0 * min(c.b, 0.25)), a.a + broad * (b.a + c.a), smoothstep(0.33, 0.45, a.b), 2.0 * (a.rg * R1) + broad * (b.rg * R2));
  float near = 1.0 - smoothstep(0.002, 0.006, px);
  if (near > 0.0) { vec4 d = texture(uGrain, vec3(R2 * p / 0.61, layer)) - 0.5; o.k += 1.3 * near * min(d.b, 0.3); o.h += 0.4 * near * d.a; o.g += near * (d.rg * R2); }
  o.k = max(o.k, 0.25);
  return o;
}
void lay(inout Surf s, Surf o, float k) { s.c = mix(s.c, o.c, k); s.rough = mix(s.rough, o.rough, k); s.metal = mix(s.metal, o.metal, k); s.g = mix(s.g, o.g, k); }
/** How far a step of one pixel can go along direction n: the width edges across n are softened by. */
float foot(vec2 n) { return abs(dot(ddx, n)) + abs(dot(ddy, n)); }
/** Coverage of an edge at distance d (positive inside), softened over at least the ground one pixel spans. */
float cover(float d, float soft, float pixel) { float w = max(soft, pixel * 0.7); return smoothstep(-w, w, d); }
float hash(vec2 p) { vec3 q = fract(p.xyx * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

Surf meadow(vec2 p, Grain t) {
  vec3 c = mix(${col('#5f6e33')}, ${col('#8a8049')}, 0.55 * smoothstep(-0.1, 0.9, v0 * 0.5 + v1 * 0.55 + v2 * 0.3 + t.h * 0.3));
  c = mix(c, ${col('#465c27')}, 0.65 * smoothstep(-0.1, 0.8, v2 * 0.35 - v0 * 0.4 - v1 * 0.5 + v3 * 0.2 - t.h * 0.25));
  c = mix(c, ${col('#50672c')}, 0.6 * smoothstep(0.2, 0.7, v2 * 0.7 + v3 * 0.5 - v1 * 0.3 + t.h * 0.3));           // clover
  // mown in passes, every other one brushed the other way, and here and there a foot path
  float swath = smoothstep(-0.25, 0.25, sin(p.x * 1.05 + v1 * 1.2)) - 0.5;
  c *= 1.0 + 0.2 * swath * smoothstep(-0.5, 0.4, v0) * (1.0 - smoothstep(0.5, 1.2, px));
  float path = (1.0 - smoothstep(0.012, 0.03 + px * 0.05, abs(v1 + v2 * 0.06 + 0.12))) * smoothstep(0.0, 0.35, v0);
  c = mix(c, ${col('#85794a')}, path * (0.5 - 0.3 * t.h));
  c = mix(c * t.k, ${col('#b3a265')}, 0.75 * t.odd);
  if (px < 0.2) {                                                                              // daisies, clover heads and dandelions, in drifts
    vec2 q = p / 0.34, i = floor(q), w = vec2(hash(i), hash(i + 5.3)), d = q - i - 0.2 - 0.6 * w;
    float many = smoothstep(0.1, 0.7, v2 * 0.6 - v1 * 0.5 + v3 * 0.3) * 0.5, e = px / 0.34, r = 0.035 + 0.03 * w.y + min(0.3 * e, 0.06);
    c = mix(c, w.y < 0.6 ? ${col('#d9d8c4')} : ${col('#cda92a')}, step(w.x, many) * (1.0 - smoothstep(r - e * 0.6, r + e * 0.6, length(d))) * min(1.0, r * r * 3.0 / (e * e + 1e-5)) * (1.0 - smoothstep(0.1, 0.2, px)));
  }
  return Surf(c, 0.95, 0.0, g3 * 0.04 + t.g * 0.5);
}
`

const FARM = /* glsl */ `
uniform sampler2D uMask, uPlace, uFlow, uBedDyn, uSat;
uniform highp sampler2D uBedGeo;
uniform vec4 uMaskRect, uPlaceRect, uSatUv, uBounds;
uniform float uHead, uSatOn;
ivec2 bedAt(int i, int k) { return ivec2((i % ${COLS}) * 2 + k, i / ${COLS}); }
vec3 sq(vec3 c) { return c * c; }

/** Bare trodden earth: tracks, headland, gaps. */
Surf earth(Grain e) {
  vec3 c = mix(${col('#6a563c')}, ${col('#84704f')}, 0.5 + 0.5 * clamp(v1 * 0.5 + v3 * 0.4 + e.h * 0.5, -1.0, 1.0));
  c = mix(c * mix(1.0, e.k, 0.75), ${col('#a8926a')}, 0.7 * e.odd);
  return Surf(c, 0.94, 0.0, e.g * 0.45);
}
Surf gravel(vec2 p, float lat, Surf grass, Grain t) {
  Grain e = grain(2.0, 0.15, p);
  vec3 c = mix(${col('#695c44')}, ${col('#8d7d5e')}, clamp(0.5 + 0.35 * v1 + 0.3 * v2 + 0.35 * v3, 0.0, 1.0));
  c = mix(c, ${col('#7f7a70')}, clamp(e.h * 0.8, 0.0, 0.5)) * mix(1.0, e.k, 0.75);            // the stones are greyer than the dust between them
  float wheel = 1.0 - smoothstep(0.25, 0.6, abs(lat - 0.95));
  c *= 1.0 - 0.2 * wheel;
  Surf s = Surf(c, 0.9 - 0.1 * wheel, 0.0, e.g * (0.6 - 0.3 * wheel));
  lay(s, grass, 0.8 * smoothstep(0.0, 0.5, v3 * 0.35 + v2 * 0.3 + t.h * 0.6) * (1.0 - smoothstep(0.2, 0.5, lat)));      // weeds between the wheels
  return s;
}
/** Where a point lies in section i: along and across it (q), and how far inside the edge that way out_ (e). */
struct Spot { vec2 dir; vec2 q; vec2 out_; float e; float along; float next; float width; };
Spot spot(int i, vec2 p) {
  vec4 a = texelFetch(uBedGeo, bedAt(i, 0), 0), b = texelFetch(uBedGeo, bedAt(i, 1), 0);
  vec2 dir = a.zw, side = vec2(-dir.y, dir.x), r = p - a.xy, q = vec2(dot(r, dir), dot(r, side));
  // sections butt against each other along a bed: no edge there, only the soil changes
  Spot o = Spot(dir, q, side * sign(q.y), b.y - abs(q.y), b.x - abs(q.x), q.x > 0.0 ? b.z : b.w, 2.0 * b.y);
  if (o.next < 0.0 && o.along < o.e) { o.e = o.along; o.out_ = dir * sign(q.x); }
  return o;
}
/** Section i's bed, painted over s. */
void bed(inout Surf s, int i, Spot at, vec2 p, Grain n, out vec4 layer) {
  vec2 dir = at.dir, side = vec2(-dir.y, dir.x), q = at.q, out_ = at.out_;
  float next = at.next, along = at.along, e = at.e, edge = foot(out_), k = cover(e + n.h * 0.09, 0.05, edge);
  vec4 soil = texelFetch(uBedDyn, bedAt(i, 0), 0);
  layer = texelFetch(uBedDyn, bedAt(i, 1), 0);
  if (next >= 0.0) {
    int o = int(next);
    soil = mix(soil, texelFetch(uBedDyn, bedAt(o, 0), 0), cover(-along + v3 * 0.3, 0.25, foot(dir)));
    layer = mix(layer, texelFetch(uBedDyn, bedAt(o, 1), 0), cover(-along, 0.02, foot(dir)));
  }
  layer.rgb = 0.55 * sq(layer.rgb);                                                              // under full sun this comes out as the colour asked for
  float pitch = at.width / max(1.0, floor(at.width / 0.75 + 0.01));                       // the plants stand on the ridges
  float ph = 6.2832 * ((q.y + 0.5 * at.width) / pitch + v2 * 0.04 + v3 * 0.05 + n.h * 0.05);
  float fine = 1.0 - smoothstep(0.2, 0.5, foot(side) / pitch);
  float ridge = mix(0.5, 0.5 - 0.5 * cos(ph), fine), wet = clamp(soil.a * (1.1 - 0.3 * ridge) + 0.12 * v2 * soil.a, 0.0, 1.0);
  Surf t;
  vec3 raw = sq(soil.rgb);
  t.c = mix(raw, dot(raw, vec3(0.3, 0.5, 0.2)) * vec3(1.0, 0.98, 0.72), 0.2) * (1.0 + 0.1 * v1 + 0.1 * v2 + 0.08 * v3) * n.k * (0.78 + 0.5 * ridge) * mix(1.05, 0.56, wet);
  t.c = mix(t.c, ${col('#a8926a')}, n.odd * (1.0 - 0.6 * wet));
  t.rough = mix(0.97, 0.55, wet * wet);
  t.metal = 0.0;
  t.g = side * (0.3 / pitch * sin(ph) * fine) + g3 * 0.03 + n.g * (1.0 - 0.3 * wet);
  float rise = clamp(e / 0.4, 0.0, 1.0);
  t.g -= out_ * (1.5 * rise * (1.0 - rise)) * (1.0 - smoothstep(0.1, 0.4, px));             // the raised shoulder
  float on = 0.8 * layer.a;
  t.c = mix(t.c, layer.rgb * (0.82 + 0.3 * ridge), on); t.rough = mix(t.rough, 0.95, on); t.g *= 1.0 - 0.5 * on;
  layer.a *= k;
  lay(s, t, k);
  float w = max(0.14, edge * 0.8), m = (e + 0.08) / w;
  s.c *= 1.0 - 0.4 * exp(-m * m) * (0.14 / w);                                                // soft shadow line at the foot
}

Surf surface(vec2 p) {
  noises(p);
  vec4 m = texture2D(uMask, (p - uMaskRect.xy) * uMaskRect.zw);
  vec2 puv = (p - uPlaceRect.xy) * uPlaceRect.zw;
  vec4 at = texture2D(uPlace, puv), id = texelFetch(uPlace, ivec2(puv * vec2(textureSize(uPlace, 0))), 0);
  float road = m.r * 8.0 - 2.0, track = m.g * 8.0 - 2.0, lat = (1.0 - m.b) * 6.0, head = m.a * 8.0 - 2.0;
  float field = (at.g - 0.502) * 16.0, wetness = at.r * 1.6 - 0.6;
  float wRoad = fwidth(road), wTrack = fwidth(track), wHead = fwidth(head), wPool = fwidth(wetness);
  int i = int(id.b * 255.0 + 0.5) + 256 * int(id.a * 255.0 + 0.5) - 1;
  Spot in_ = spot(max(i, 0), p);
  bool bare = i >= 0 && in_.e > 0.5 && max(track, road) < -0.8 && uSatOn == 0.0;                 // well inside a bed: no grass to work out
  Grain turf = Grain(1.0, 0.0, 0.0, vec2(0.0)), soil = turf;
  Surf s = Surf(vec3(0.0), 1.0, 0.0, vec2(0.0));
  if (!bare) { turf = grain(0.0, 0.8, p); s = meadow(p, turf); }
  Surf grass = s;
  float rag = v3 * 0.3 + turf.h * 0.45;
  vec4 layer = vec4(0.0);
  if (uSatOn < 1.0) {
    bool open = max(max(road, max(track, head)) + 1.95, max(field + 1.5, wetness + 0.55)) <= 0.0;      // out in the meadow there is nothing to add
    if (!open) soil = grain(1.0, 0.6, p);
    if (bare) bed(s, i, in_, p, soil, layer);
    else if (!open) {
      Surf dirt = earth(soil);
      // wheels wear long streaks, not spots: the soil's own picture, drawn out along the way they go
      float dirn = texelFetch(uFlow, ivec2((p - uMaskRect.xy) * uMaskRect.zw * vec2(textureSize(uFlow, 0))), 0).r * 3.14159;
      vec2 u = vec2(cos(dirn), sin(dirn));
      float streak = (texture(uGrain, vec3(dot(p, u) / 60.0, dot(p, vec2(-u.y, u.x)) / 11.0, 1.0)).a - 0.5) * 2.0;
      // inside the field: short grass, thin on the soil
      Surf sod = grass;
      sod.c = mix(grass.c, ${col('#7a7044')} * turf.k, 0.45); sod.g *= 0.7;
      lay(s, sod, cover(field, 0.4, px));
      lay(s, dirt, cover(field + rag * 2.0, 0.4, px) * smoothstep(0.0, 0.5, streak * 0.4 + v3 * 0.2 + v2 * 0.15 - turf.h * 0.5) * 0.8);
      // headland: worn through along the wheel ways
      float h = cover(head + rag * 1.2, 0.25, wHead);
      if (h > 0.0) {
        float mid = uHead - head + v2 * 0.2, soft = 0.45 + px;
        float ways = 1.0 - smoothstep(0.1, 0.1 + soft, abs(abs(mid) - 0.8)), old = 1.0 - smoothstep(0.05, 0.1 + soft, abs(abs(mid - 2.9 + v1 * 0.5) - 0.75));
        float thin = 0.5 * ways + 0.32 * old + 0.4 * streak + 0.2 * v2 + 0.2 * v3 - 0.5 * turf.h - 0.36;
        lay(s, sod, h);
        lay(s, dirt, 0.8 * h * smoothstep(-0.2, 0.25, thin));
        s.c *= 1.0 - 0.1 * ways * h;
      }
      if (i >= 0) bed(s, i, in_, p, soil, layer);
      // lanes, alleys and spurs: two wheel ruts, grass between and beside them
      float t = cover(track + rag * 0.4, 0.08, wTrack) * (1.0 - 0.6 * smoothstep(0.5, 3.0, head));
      if (t > 0.0) {
        Surf l = sod;
        float near = (1.0 - smoothstep(0.12, 0.45, px)) * (1.0 - smoothstep(1.0, 4.0, head)), off = abs(lat - 0.58) + v3 * 0.05 + turf.h * 0.04 - streak * 0.05, rut = 1.0 - smoothstep(0.12, 0.3, off);
        lay(l, dirt, 0.9 * smoothstep(-0.15, 0.25, mix(0.25, rut * 0.95, near) + 0.4 * streak + 0.1 * v2 - 0.4 * turf.h - 0.4));
        l.c *= 1.0 - 0.22 * rut * near;
        l.rough -= 0.1 * rut;
        if (px < 0.05) {                                                                      // tyre treads, where the soil was soft
          float lug = dot(p, u) * 34.0, tread = rut * smoothstep(0.0, 0.4, v2 + streak * 0.4) * (1.0 - smoothstep(0.02, 0.05, px));
          l.g += u * 0.22 * tread * cos(lug + 9.0 * abs(lat - 0.58)); l.c *= 1.0 + 0.1 * tread * sin(lug + 9.0 * abs(lat - 0.58));
        }
        if (px < 0.12) {                                                                        // the ruts are pressed into the soil
          vec2 q = 0.3 * uMaskRect.zw, uv = (p - uMaskRect.xy) * uMaskRect.zw;
          vec2 across = clamp(20.0 * (m.b - vec2(texture2D(uMask, uv + vec2(q.x, 0.0)).b, texture2D(uMask, uv + vec2(0.0, q.y)).b)), -1.0, 1.0);
          float x = (lat - 0.58) / 0.27;
          l.g += across * clamp(x, -1.0, 1.0) * max(0.0, 1.0 - x * x) * 0.55;
        }
        lay(s, l, t);
      }
      // roads and yard aprons: gravel that frays into the grass
      if (road > -1.9) {
        lay(s, dirt, 0.8 * cover(road + 0.5 + rag * 1.5, 0.25, wRoad));
        lay(s, gravel(p, lat, grass, turf), cover(road + rag * 0.9, 0.1, wRoad));
      }
    }
    // wet spots: churned mud that turns into a shallow brown puddle, clearer at its rim
    float mud = smoothstep(-0.35, 0.35, wetness + v2 * 0.25 + v3 * 0.2 + soil.h * 0.12);
    if (mud > 0.0) {
      Surf w = Surf(${col('#3f3225')} * (1.0 + 0.2 * v3) * soil.k, 0.38, 0.0, g3 * 0.05 + soil.g * 0.8);
      lay(s, w, mud * 0.92);
      vec2 rip = p * 5.0 + uTime * vec2(0.6, 0.35);
      Surf pool = Surf(${col('#54462f')}, 0.1, 0.08, 0.006 * vec2(cos(rip.x + 1.7 * sin(rip.y)), cos(rip.y * 1.3 + 1.3 * sin(rip.x * 0.8))));
      float shore = wetness - 0.5 + v2 * 0.25 + v3 * 0.28 + soil.h * 0.1;
      s.c *= 1.0 - 0.35 * smoothstep(-0.12, 0.0, shore);
      lay(s, pool, cover(shore, 0.1, wPool) * mix(0.45, 0.9, smoothstep(0.0, 0.35, shore)));
    }
  }
  if (uSatOn > 0.0) {
    vec2 b = min(p - uBounds.xy, uBounds.zw - p);
    float k = cover(min(b.x, b.y) - 9.0 + v2 * 4.0 + v1 * 4.0, 5.0, px);                           // the photo dissolves into the meadow around it
    s = grass;
    lay(s, Surf(texture2D(uSat, p * uSatUv.xy + uSatUv.zw).rgb, 0.95, 0.0, vec2(0.0)), k);
    if (i >= 0) { Surf hidden = s; bed(hidden, i, in_, p, soil, layer); s.c = mix(s.c, layer.rgb, 0.8 * layer.a); }
  }
  return s;
}`

const COUNTRY = /* glsl */ `
uniform sampler2D uLand;
uniform highp sampler2D uFields;
uniform vec4 uLandRect;
Surf surface(vec2 p) {
  noises(p);
  vec2 uv = (p - uLandRect.xy) * uLandRect.zw;
  vec4 m = texture2D(uLand, uv), id = texelFetch(uLand, ivec2(uv * vec2(textureSize(uLand, 0))), 0);
  int i = int(id.b * 255.0 + 0.5) + 256 * int(id.a * 255.0 + 0.5);
  float edge = m.r * 24.0, lane = (1.0 - m.g) * 24.0, wEdge = fwidth(edge), wLane = fwidth(lane);
  Grain turf = grain(0.0, 0.8, p);
  Surf s = meadow(p, turf);
  vec4 a = texelFetch(uFields, ivec2(i, 0), 0), b = texelFetch(uFields, ivec2(i, 1), 0);      // colour + crop strength; direction, row pitch, tramlines
  if (a.a > 0.0) {
    vec2 q = vec2(dot(p, b.xy), dot(p, vec2(-b.y, b.x)));
    float across = foot(vec2(-b.y, b.x));
    float streak = 2.0 * texture(uGrain, vec3(q / vec2(2600.0, 170.0), 1.0)).a - 1.0;           // drilled in passes: long streaks
    float rows = cos(6.2832 * q.y / b.z) * (1.0 - smoothstep(0.2, 0.5, across / b.z));
    vec3 c = a.rgb * (1.0 + 0.13 * v0 + 0.1 * v1 + 0.07 * v2 + 0.08 * v3 + 0.6 * (turf.k - 1.0) + 0.09 * streak + 0.16 * rows);
    float w = max(0.5, across), tram = step(0.0, b.w) * (1.0 - smoothstep(0.5, 0.5 + w, abs(abs(mod(q.y, 24.0) - 12.0) - 0.9))) * 0.5 / w;
    c = mix(c, ${col('#8a7450')}, 0.45 * tram * b.w);
    vec2 relief = vec2(-b.y, b.x) * rows * 0.12;
    if (b.w < 0.0) { vec2 g; float crowns = octave(p, 9.0, R1, g); c = a.rgb * (0.75 + 0.6 * abs(crowns) + 0.2 * v2); relief = g * sign(crowns) * 2.0; }      // a wood from above
    lay(s, Surf(c, 0.96, 0.0, relief), a.a * cover(edge - ${VERGE}.0 + v2 * 0.8, 0.5, wEdge));
  }
  s.c *= 1.0 - 0.35 * (1.0 - smoothstep(1.0, 3.5, edge));                                      // under the hedge
  Surf tar = Surf(${col('#6e6656')} * (1.0 + 0.08 * v2 + 0.3 * (turf.k - 1.0)), 0.9, 0.0, vec2(0.0));
  lay(s, tar, cover(2.6 - lane + v3 * 0.2, 0.2, wLane));
  return s;
}`

/** A standard material whose colour, roughness and relief come from `surface(p)` in ground coordinates. */
function groundMaterial(name: 'farm' | 'country', surface: string, grain: THREE.Texture, uniforms: Record<string, THREE.IUniform>) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 }), dirs = new Uint8Array(256 * 256 * 2), r = rng(3)
  for (let i = 0; i < dirs.length; i++) dirs[i] = r.next() * 256
  const table = new THREE.DataTexture(dirs, 256, 256, THREE.RGFormat)
  table.needsUpdate = true
  mat.addEventListener('dispose', () => table.dispose())
  if (name === 'farm') mat.defines = { ...mat.defines, FARM: '' }
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms, { uDirs: { value: table }, uGrain: { value: grain } })
    sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>\n${NOISE}`).replace('#include <begin_vertex>', '#include <begin_vertex>\nvPos = position;\npx = 0.0;\nvec2 slope;\nvBroad = vec2(octave(position.xy, 83.0, R1, slope), octave(position.xy, 23.0, R2, slope));')
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${NOISE}${COMMON}${surface}`)
      .replace('#include <color_fragment>', 'Surf surf = surface(vPos.xy);\ndiffuseColor.rgb = surf.c;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(surf.rough, 0.04, 1.0);')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = surf.metal;')
      .replace('#include <normal_fragment_maps>', 'normal = normalize(normal - (viewMatrix * vec4(surf.g, 0.0, 0.0)).xyz);')
  }
  mat.customProgramCacheKey = () => `arcadia-ground-${name}`
  return mat
}

// ---- the farm

export function buildGround(o: { world: WorldConfig; grid: TerrainGrid | null; ring: [number, number][] | null; groundAt: Height }): Ground {
  const { world, groundAt } = o, b = world.terrain, W = b.max_x - b.min_x, H = b.max_y - b.min_y, n = world.sections.length
  const group = new THREE.Group()
  group.name = 'ground'

  // roads, tracks and headland: signed distances to their edges, and the distance to the nearest centre line
  const cell = Math.max(W, H) / MASK, mask = new ByteMap(b.min_x, b.min_y, W, H, cell)
  const flow = new ByteMap(b.min_x, b.min_y, W, H, cell * 4)                                 // which way the wheels go: an angle, 0..180 degrees
  let headHalf = 5
  for (const t of [...world.tracks].sort((p, q) => +(q.kind === 'headland') - +(p.kind === 'headland'))) if (t.kind !== 'road') {
    const half = Math.min(t.width, 14) / 2, ch = t.kind === 'headland' ? 3 : 1, last = t.coords.length - 2
    if (ch === 3) headHalf = half
    for (let k = 0; k <= last; k++) {
      const p = t.coords[k] as [number, number], q = t.coords[k + 1] as [number, number], a = (Math.atan2(q[1] - p[1], q[0] - p[0]) / Math.PI + 2) % 1
      mask.near(p, q, half + 2, (i, d, u) => {
        mask.max(i + ch, sdf(half - d))
        if (ch !== 3 && (u > 0 || k > 0) && (u < 1 || k < last)) mask.max(i + 2, 255 * (1 - d / 6))           // no wheel marks round a dead end
      })
      flow.near(p, q, half + 1, (i, d) => { const v = 255 * (1 - d / (half + 1)); if (ch === 3 ? v > flow.data[i + 1] : !flow.data[i + 1]) { flow.data[i] = Math.round(a * 255); if (ch === 3) flow.data[i + 1] = v } })
    }
  }
  for (const r of roadLines(world.tracks, world.infrastructure ?? [])) {                       // a road that ends in the grass narrows and fades
    const run = [0]
    for (let k = 1; k < r.line.length; k++) run.push(run[k - 1] + Math.hypot(r.line[k][0] - r.line[k - 1][0], r.line[k][1] - r.line[k - 1][1]))
    for (let k = 1; k < run.length; k++) mask.near(r.line[k - 1], r.line[k], r.half + 2, (i, d, u) => {
      const s = lerp(run[k - 1], run[k], u), tip = Math.min(r.free[0] ? s : 99, r.free[1] ? run[run.length - 1] - s : 99)
      mask.max(i, sdf(r.half * smoothstep(tip, -4, 16) - d))
      if (tip > 0) mask.max(i + 2, 255 * (1 - d / 6))
    })
  }
  for (const s of world.infrastructure ?? []) mask.near([s.x, s.y], [s.x, s.y], 12, (i) => {                    // a yard is a square with round corners
    const j = i / 4, x = Math.abs(b.min_x + ((j % mask.w) + 0.5) * cell - s.x) - 4.5, y = Math.abs(b.min_y + (Math.floor(j / mask.w) + 0.5) * cell - s.y) - 4.5
    mask.max(i, sdf(2 - Math.hypot(Math.max(x, 0), Math.max(y, 0)) - Math.min(Math.max(x, y), 0)))
  })

  // wet spots, the field edge and the section under each texel
  const place = new ByteMap(b.min_x, b.min_y, W, H, cell * 2)
  for (const h of world.hazards ?? []) place.near([h.x, h.y], [h.x, h.y], h.r * 1.6, (i, d) => place.max(i, 255 * ((1 - d / h.r + 0.6) / 1.6)))
  const beds = world.sections.map((s) => ({ ...s, c: Math.cos(s.angle), s: Math.sin(s.angle) }))
  const corners = (s: (typeof beds)[number], grow: number): P2[] => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => { const x = u * (s.length / 2 + grow), y = v * (s.width / 2 + grow); return [s.x + x * s.c - y * s.s, s.y + x * s.s + y * s.c] as const })
  const ring: readonly P2[] = o.ring ?? [[b.min_x + W * 0.1, b.min_y + H * 0.1], [b.max_x - W * 0.1, b.min_y + H * 0.1], [b.max_x - W * 0.1, b.max_y - H * 0.1], [b.min_x + W * 0.1, b.max_y - H * 0.1]]
  ring.forEach((p, k) => place.near(p, ring[(k + 1) % ring.length], 8, (i, d) => place.max(i + 1, 127 * (1 - d / 8))))
  for (let i = 1; i < place.data.length; i += 4) place.data[i] += 1                      // closeness to the edge, 1..128; mirrored inside
  place.fill(ring, (i) => { place.data[i + 1] = 255 - (place.data[i + 1] - 1) })
  for (const grow of [1.2, 0]) beds.forEach((s, i) => place.fill(corners(s, grow), (k) => { if (!grow || !(place.data[k + 2] || place.data[k + 3])) { place.data[k + 2] = (i + 1) & 255; place.data[k + 3] = (i + 1) >> 8 } }))

  // the sections: rectangle and neighbours along the bed; soil, moisture and layer colour
  const rows = Math.max(1, Math.ceil(n / COLS)), geo = new Float32Array(COLS * 2 * rows * 4), dyn = new Uint8Array(COLS * 2 * rows * 4)
  const slot = (i: number, k: number) => (Math.floor(i / COLS) * COLS * 2 + (i % COLS) * 2 + k) * 4
  const near = new Map<string, number[]>(), key = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`
  beds.forEach((s, i) => { const k = key(s.x - (s.length / 2) * s.c, s.y - (s.length / 2) * s.s); near.set(k, [...(near.get(k) ?? []), i]) })     // by the start of the section
  beds.forEach((s, i) => { geo.set([s.x, s.y, s.c, s.s], slot(i, 0)); geo.set([s.length / 2, s.width / 2, -1, -1], slot(i, 1)) })
  beds.forEach((s, i) => {
    const ex = s.x + (s.length / 2) * s.c, ey = s.y + (s.length / 2) * s.s
    for (const u of [-1, 0, 1]) for (const v of [-1, 0, 1]) for (const j of near.get(key(ex + u, ey + v)) ?? []) {
      const t = beds[j], dx = t.x - (t.length / 2) * t.c - ex, dy = t.y - (t.length / 2) * t.s - ey
      if (j !== i && Math.hypot(dx, dy) < 0.5 && Math.abs(t.c - s.c) < 0.02) { geo[slot(i, 1) + 2] = j; geo[slot(j, 1) + 3] = i }
    }
  })
  const bedGeo = new THREE.DataTexture(geo, COLS * 2, rows, THREE.RGBAFormat, THREE.FloatType), bedDyn = new THREE.DataTexture(dyn, COLS * 2, rows)
  bedGeo.needsUpdate = bedDyn.needsUpdate = true
  // colours are stored as square roots: eight bits are then enough for dark soils
  const put = (at: number, c: THREE.Color, a: number) => { dyn[at] = Math.sqrt(clamp(c.r, 0, 1)) * 255; dyn[at + 1] = Math.sqrt(clamp(c.g, 0, 1)) * 255; dyn[at + 2] = Math.sqrt(clamp(c.b, 0, 1)) * 255; dyn[at + 3] = clamp(a, 0, 1) * 255; bedDyn.needsUpdate = true }
  const fallow = new THREE.Color('#75573a')
  for (let i = 0; i < n; i++) put(slot(i, 0), fallow, 0.15)

  const grain = grainTexture(), flowTex = flow.texture(false)
  flowTex.minFilter = flowTex.magFilter = THREE.NearestFilter
  const maskTex = mask.texture(true), placeTex = place.texture(false), uTime = { value: 0 }, uSat = { value: null as THREE.Texture | null }, uSatOn = { value: 0 }, uSatUv = { value: new THREE.Vector4() }
  const mat = groundMaterial('farm', FARM, grain, {
    uTime, uSat, uSatOn, uSatUv, uMask: { value: maskTex }, uPlace: { value: placeTex }, uBedGeo: { value: bedGeo }, uBedDyn: { value: bedDyn }, uHead: { value: headHalf }, uFlow: { value: flowTex },
    uMaskRect: { value: mask.rect }, uPlaceRect: { value: place.rect }, uBounds: { value: new THREE.Vector4(b.min_x, b.min_y, b.max_x, b.max_y) },
  })

  // the terrain: a grid whose vertices sit exactly on groundAt (a flat farm needs hardly any)
  const step = Math.max(o.grid ? 2.8 : 5, Math.sqrt((W * H) / 58000)), nx = Math.ceil(W / step), ny = Math.ceil(H / step)
  const land = landscape(b, groundAt, uTime, grain)
  const terrain = new THREE.Mesh(surfaceGeometry((put3) => { for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) put3(b.min_x + (W * i) / nx, b.min_y + (H * j) / ny) }, (tri) => {
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, c = a + nx + 1; tri(a, a + 1, c + 1); tri(a, c + 1, c) }
  }, land.height), mat)
  terrain.name = 'terrain'; terrain.receiveShadow = true; terrain.raycast = noHit
  const border: P2[] = []                                                                  // counter-clockwise, on the terrain's own edge vertices
  for (let i = 0; i < nx; i++) border.push([b.min_x + (W * i) / nx, b.min_y])
  for (let j = 0; j < ny; j++) border.push([b.max_x, b.min_y + (H * j) / ny])
  for (let i = nx; i > 0; i--) border.push([b.min_x + (W * i) / nx, b.max_y])
  for (let j = ny; j > 0; j--) border.push([b.min_x, b.min_y + (H * j) / ny])
  group.add(terrain, ...land.build(border))

  return {
    trees: land.trees(),
    group,
    isGrass(x, y) {
      const m = mask.at(x, y), p = place.at(x, y)
      if (m < 0 || p < 0) return land.isMeadow(x, y)
      if (mask.data[m] > 48 || mask.data[m + 1] > 48 || mask.data[m + 3] > 56 || place.data[p] > 70) return false     // more than about half a metre from any edge
      const s = beds[place.data[p + 2] + 256 * place.data[p + 3] - 1]
      return !s || Math.abs((x - s.x) * s.c + (y - s.y) * s.s) > s.length / 2 + 0.2 || Math.abs((y - s.y) * s.c - (x - s.x) * s.s) > s.width / 2 + 0.2
    },
    setBed(i, soil, moisture) { if (i >= 0 && i < n) put(slot(i, 0), soil, moisture) },
    setLayer(i, colour) { if (i >= 0 && i < n) put(slot(i, 1), colour ?? fallow, colour ? 1 : 0) },
    setSatellite(tex) {
      uSat.value = tex?.texture ?? null; uSatOn.value = tex ? 1 : 0
      if (!tex) return
      const [u0, v0] = tex.uv(b.min_x, b.min_y), [u1, v1] = tex.uv(b.max_x, b.max_y), su = (u1 - u0) / W, sv = (v1 - v0) / H
      uSatUv.value.set(su, sv, u0 - su * b.min_x, v0 - sv * b.min_y)
    },
    update(time) { uTime.value = time },
    dispose() {
      group.traverse((x) => { const m = x as THREE.InstancedMesh; m.geometry?.dispose(); if (m.isInstancedMesh) m.dispose() })
      for (const t of [mat, grain, maskTex, placeTex, flowTex, bedGeo, bedDyn]) t.dispose()
      land.dispose()
    },
  }
}

/** A mesh on a height function: its normals come from the function, so separate meshes meet without a seam. */
function surfaceGeometry(verts: (put: (x: number, y: number) => void) => void, tris: (tri: (a: number, b: number, c: number) => void) => void, height: Height) {
  const pos: number[] = [], nor: number[] = [], idx: number[] = [], e = 2
  verts((x, y) => {
    const gx = (height(x - e, y) - height(x + e, y)) / (2 * e), gy = (height(x, y - e) - height(x, y + e)) / (2 * e), l = Math.hypot(gx, gy, 1)
    pos.push(x, y, height(x, y)); nor.push(gx / l, gy / l, 1 / l)
  })
  tris((a, b, c) => idx.push(a, b, c))
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3)); g.setIndex(idx)
  return g
}

// ---- the countryside

/** What the neighbours grow: colour, share of the fields, row pitch (m) and whether sprayer tramlines show. */
const FIELDS: readonly { c: string; share: number; pitch: number; tram: number }[] = [
  { c: '#7d9a45', share: 0, pitch: 3, tram: 0 },                                             // 0: the meadow round the farm
  { c: '#566e2b', share: 5, pitch: 0.9, tram: 1 }, { c: '#6d7d38', share: 4, pitch: 0.9, tram: 1 }, { c: '#435826', share: 3, pitch: 1.5, tram: 0 },
  { c: '#a88c4c', share: 4, pitch: 0.9, tram: 1 }, { c: '#93804f', share: 2, pitch: 1.8, tram: 0 }, { c: '#64492f', share: 3, pitch: 1.8, tram: 0 }, { c: '#786045', share: 2, pitch: 1.8, tram: 0 },
]
const noise = (x: number, y: number) => {
  const i = Math.floor(x), j = Math.floor(y), u = smoothstep(x - i, 0, 1), v = smoothstep(y - j, 0, 1)
  return lerp(lerp(hash2(i, j), hash2(i + 1, j), u), lerp(hash2(i, j + 1), hash2(i + 1, j + 1), u), v)
}
interface Edge { a: P2; b: P2; lane: boolean }
interface Leaf { poly: P2[]; kind: number }

/** Cut the country into fields: four long cuts fence off the farm, then every piece is halved across its
 * longer side, a little askew, until it has a farmer's size (larger towards the horizon). */
function parcels(b: WorldConfig['terrain'], c: P2, size: number, r: Rng) {
  const edges: Edge[] = [], leaves: Leaf[] = []
  /** Split by the line through p along angle a; the part to its left first. */
  const cut = (poly: P2[], p: P2, a: number, lane = false): [P2[], P2[]] => {
    const dx = Math.cos(a), dy = Math.sin(a), left: P2[] = [], right: P2[] = [], on: P2[] = []
    poly.forEach((q, k) => {
      const s = poly[(k + 1) % poly.length], dq = dx * (q[1] - p[1]) - dy * (q[0] - p[0]), ds = dx * (s[1] - p[1]) - dy * (s[0] - p[0])
      ;(dq >= 0 ? left : right).push(q)
      if (dq >= 0 !== ds >= 0) { const t = dq / (dq - ds), x: P2 = [lerp(q[0], s[0], t), lerp(q[1], s[1], t)]; left.push(x); right.push(x); on.push(x) }
    })
    if (on.length === 2) edges.push({ a: on[0], b: on[1], lane })
    return [left, right]
  }
  const split = (poly: P2[]) => {
    let area = 0, cx = 0, cy = 0, best = 0, dir = 0
    poly.forEach((p, k) => {
      const q = poly[(k + 1) % poly.length], l = Math.hypot(q[0] - p[0], q[1] - p[1])
      area += (p[0] * q[1] - q[0] * p[1]) / 2; cx += p[0] / poly.length; cy += p[1] / poly.length
      if (l > best) { best = l; dir = Math.atan2(q[1] - p[1], q[0] - p[0]) }
    })
    const far = Math.hypot(cx - c[0], cy - c[1]), limit = (3.5 + 11 * smoothstep(far, 400, 2300)) * 1e4 * r.range(0.7, 1.5)
    if (Math.abs(area) < limit) {
      let pick = r.next() * FIELDS.reduce((s, f) => s + f.share, 0), kind = 0
      while (pick > 0 && kind < FIELDS.length - 1) pick -= FIELDS[++kind].share
      leaves.push({ poly, kind: far > 500 && r.next() < 0.03 ? -1 : kind })                     // -1: a wood
      return
    }
    const slip = r.range(-0.18, 0.18) * best
    cut(poly, [cx + Math.cos(dir) * slip, cy + Math.sin(dir) * slip], dir + Math.PI / 2 + r.range(-0.2, 0.2)).forEach(split)
  }
  const S = size * 1.02
  let rest: P2[] = [[c[0] - S, c[1] - S], [c[0] + S, c[1] - S], [c[0] + S, c[1] + S], [c[0] - S, c[1] + S]]
  const W = (b.max_x - b.min_x) / 2, H = (b.max_y - b.min_y) / 2, outer: P2[][] = []
  for (const [k, half, span] of [[0, W, H], [1, H, W], [2, W, H], [3, H, W]] as const) {
    const gap = r.range(22, 55), a = (k * Math.PI) / 2, tilt = (r.range(-0.8, 0.8) * (gap - 12)) / span      // never through the terrain
    const [left, right] = cut(rest, [c[0] + Math.cos(a) * (half + gap), c[1] + Math.sin(a) * (half + gap)], a + Math.PI / 2 + tilt, k === 0)
    rest = left; outer.push(right)
  }
  leaves.push({ poly: rest, kind: 0 })
  outer.forEach(split)
  return { edges, leaves }
}

function landscape(b: WorldConfig['terrain'], groundAt: Height, uTime: THREE.IUniform, grain: THREE.Texture) {
  const c: P2 = [(b.min_x + b.max_x) / 2, (b.min_y + b.max_y) / 2], size = REACH + Math.max(b.max_x - b.min_x, b.max_y - b.min_y) / 2, r = rng(7)
  const from = (x: number, y: number) => Math.hypot(Math.max(b.min_x - x, 0, x - b.max_x), Math.max(b.min_y - y, 0, y - b.max_y))
  let level = 0
  for (let i = 0; i < 40; i++) { const t = i / 40; level += (groundAt(lerp(b.min_x, b.max_x, t), i % 2 ? b.min_y : b.max_y) + groundAt(i % 2 ? b.min_x : b.max_x, lerp(b.min_y, b.max_y, t))) / 80 }
  /** The terrain itself, running out into gentle hills that rise towards the horizon. */
  const height: Height = (x, y) => {
    const d = from(x, y), g = groundAt(clamp(x, b.min_x, b.max_x), clamp(y, b.min_y, b.max_y))
    if (d <= 0) return g
    return lerp(g, level, smoothstep(d, 0, 300)) + smoothstep(d, 60, 1000) * (noise(x / 620, y / 620) * 13 + noise(x / 240 + 9, y / 240) * 4) + smoothstep(d, 700, REACH) * (30 + 22 * noise(x / 900 + 3, y / 900))
  }
  const { edges, leaves } = parcels(b, c, size, r)

  // the map: distance to the nearest field edge and lane, and the field's number
  const map = new ByteMap(c[0] - size, c[1] - size, size * 2, size * 2, (size * 2) / LAND)
  for (const e of edges) map.near(e.a, e.b, 24, (i, d) => { map.max(i, 255 * (1 - d / 24)); if (e.lane) map.max(i + 1, 255 * (1 - d / 24)) })
  for (let i = 0; i < map.data.length; i += 4) map.data[i] = 255 - map.data[i]
  const fields = new Float32Array(leaves.length * 8), tint = new THREE.Color()
  leaves.forEach((f, k) => {
    map.fill(f.poly, (i) => { map.data[i + 2] = k & 255; map.data[i + 3] = k >> 8 })
    const t = FIELDS[Math.max(0, f.kind)], [p, q] = f.poly, a = Math.atan2(q[1] - p[1], q[0] - p[0])
    tint.set(f.kind < 0 ? '#3a4f24' : t.c).offsetHSL(r.range(-0.012, 0.012), r.range(-0.06, 0.04), r.range(-0.035, 0.035))
    fields.set([tint.r, tint.g, tint.b, f.kind === 0 ? 0 : 1], k * 4); fields.set([Math.cos(a), Math.sin(a), t.pitch, f.kind < 0 ? -1 : t.tram], (leaves.length + k) * 4)
  })
  const mapTex = map.texture(false), fieldTex = new THREE.DataTexture(fields, leaves.length, 2, THREE.RGBAFormat, THREE.FloatType)
  fieldTex.needsUpdate = true
  const mat = groundMaterial('country', COUNTRY, grain, { uTime, uLand: { value: mapTex }, uFields: { value: fieldTex }, uLandRect: { value: map.rect } })

  /** The land from the terrain's border outwards: loops of vertices, thinning out as they widen. */
  const ringMesh = (border: readonly P2[]) => {
    const loops: number[][] = [], outs = [0, 9, 26, 55, 100, 165, 250, 360, 500, 680, 900, 1150, 1450, 1800, 2150, REACH]
    const mesh = new THREE.Mesh(surfaceGeometry((put) => {
      let id = 0
      outs.forEach((d, k) => {
        const every = [1, 2, 4][k] ?? 8, loop: number[] = []
        for (let i = 0; i < border.length; i += every) {
          const [x, y] = border[i], a = Math.atan2(y - c[1], x - c[0]), t = d / REACH
          put(lerp(x, c[0] + Math.cos(a) * size, t), lerp(y, c[1] + Math.sin(a) * size, t)); loop.push(id++)
        }
        loops.push(loop)
      })
    }, (tri) => {
      for (let k = 0; k + 1 < loops.length; k++) {
        const A = loops[k], B = loops[k + 1]
        for (let i = 0, j = 0; i < A.length || j < B.length;) {                                // zip two loops of different density
          if (j >= B.length || (i < A.length && (i + 1) / A.length <= (j + 1) / B.length)) { tri(A[i], B[j % B.length], A[(i + 1) % A.length]); i++ }
          else { tri(A[i % A.length], B[j], B[(j + 1) % B.length]); j++ }
        }
      }
    }, height), mat)
    mesh.name = 'country'; mesh.receiveShadow = true; mesh.raycast = noHit
    return mesh
  }

  /** Hedges along the field edges, with trees in them and a few woods. */
  const near: number[][] = []
  const hedges = () => {
    const m = new Mesher(), far: number[][] = [], fine = 4.5 * Math.max(1, (b.max_x - b.min_x + b.max_y - b.min_y) / 1140)      // a big farm has more hedge to share the triangles
    const FINE = [[-1.5, 0], [-1.6, 1.3], [-0.7, 2.3], [0.7, 2.3], [1.6, 1.3], [1.5, 0]], COARSE = [[-1.9, 0], [0, 2.7], [1.9, 0]]
    const tree = (x: number, y: number, s: number) => (from(x, y) < 130 ? near : far).push([x, y, s])
    for (const e of edges) for (const side of e.lane ? [-6, 6] : [0]) {
      const L = Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]), ux = (e.b[0] - e.a[0]) / L, uy = (e.b[1] - e.a[1]) / L, full = r.next()
      const at = (s: number): P2 => [e.a[0] + ux * s - uy * side, e.a[1] + uy * s + ux * side]
      let last: number[] | null = null
      for (let s = 0; s < L;) {
        const p = at(s), d = from(p[0], p[1])
        if (Math.hypot(p[0] - c[0], p[1] - c[1]) > size * 0.97) { s += 60; last = null; continue }
        const profile = d < 130 ? FINE : COARSE, step = d < 130 ? fine : d < 900 ? 28 : 80, z = height(p[0], p[1]), gap = noise(s / 60, full * 99) > 0.62 || full > 0.93
        const tall = gap ? 0.12 : 0.9 + 0.5 * hash2(s, full * 50) + 0.25 * noise(s / 40, full * 20)
        const ring: number[] = profile.map(([o, h], k) => {
          const j = 1 + 0.22 * hash2(s + k, full * 31), lit = 0.4 + 0.65 * (h / 2.7), g = 0.85 + 0.6 * hash2(s, k)
          m.color(d > 900 ? '#5f7a42' : '#5d7d3c', lit * (0.75 + 0.45 * g))
          return m.vert([p[0] - uy * o * j, p[1] + ux * o * j, z - 0.2 + h * tall * j], [-uy * o, ux * o, 1 + h * 0.8])
        })
        if (last && last.length === ring.length) for (let k = 0; k + 1 < ring.length; k++) { m.tri(last[k], ring[k], ring[k + 1]); m.tri(last[k], ring[k + 1], last[k + 1]) }
        last = ring
        if (!gap && r.next() < step * (d < 130 ? 0.012 : 0.004)) tree(p[0] + r.range(-1, 1), p[1] + r.range(-1, 1), r.range(0.75, 1.35))
        s += step
      }
    }
    for (const f of leaves) if (f.kind < 0) {
      const xs = f.poly.map((p) => p[0]), ys = f.poly.map((p) => p[1]), cell = map.cell
      for (let x = Math.min(...xs); x < Math.max(...xs); x += 19) for (let y = Math.min(...ys); y < Math.max(...ys); y += 19) {
        const px = x + r.range(-7, 7), py = y + r.range(-7, 7), i = map.at(px, py), rim = i >= 0 && map.data[i] < 250
        // a close edge of trees; the ground shader draws the crowns inside
        if (i >= 0 && leaves[map.data[i + 2] + 256 * map.data[i + 3]] === f && map.data[i] > (cell * 255) / 24 && (rim || r.next() < 0.3)) far.push([px, py, r.range(1.5, 2.3)])
      }
    }
    const line = new THREE.Mesh(m.build(), FOLIAGE)
    line.name = 'hedges'
    const crown = () => {                                  // far off, a crown is one rough ball
      const k = new Mesher()
      k.at([0, 0, 3.7], () => k.color('#67874a').ball(3.1, 3.1, 2.95, 5, 4, (a, b2, e) => 0.13 * hash2(a * 3.1 + 1, b2 * 2.7 + e)))
      const g = k.build(), p = g.attributes.position, q = g.attributes.color
      for (let i = 0; i < p.count; i++) if (p.getZ(i) > 1.7) { const s = 0.45 + 0.6 * smoothstep(p.getZ(i), 1.5, 6.5) + 0.12 * hash2(p.getX(i), p.getY(i)); q.setXYZ(i, q.getX(i) * s, q.getY(i) * s, q.getZ(i) * s) }
      return g
    }
    const plant = (wish: number[][], most: number, g: THREE.BufferGeometry, name: string) => {
      const spots = wish.filter(([x, y]) => (hash2(y, x) + 1) / 2 < most / wish.length)             // the triangle budget
      const mesh = new THREE.InstancedMesh(g, FOLIAGE, spots.length), M = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 0, 1)
      spots.forEach(([x, y, s], i) => {
        q.setFromAxisAngle(up, hash2(x, y) * Math.PI)
        mesh.setMatrixAt(i, M.compose(new THREE.Vector3(x, y, height(x, y) - 0.15), q, new THREE.Vector3(s, s, s * (1.1 + 0.2 * hash2(y, x)))))
        mesh.setColorAt(i, tint.setHSL(0.24 + 0.04 * hash2(x, 1), 0.25, 0.86 + 0.12 * hash2(1, y)))
      })
      mesh.name = name; mesh.frustumCulled = false
      return mesh
    }
    const all = [line, plant(far, 640, crown(), 'trees-far')]
    for (const x of all) x.raycast = noHit
    return all
  }
  return {
    height,
    build: (border: readonly P2[]) => [ringMesh(border), ...hedges()],
    /** The hedgerow trees close to the farm, for the caller to plant as real ones. */
    trees: (): TreeSpot[] => near.filter(([x, y]) => (hash2(y, x) + 1) / 2 < 90 / near.length).map(([x, y, s]) => ({ x, y, z: height(x, y) - 0.15, h: 8.5 * s, yaw: hash2(x, y) * Math.PI, species: hash2(x, y * 1.7) > 0.55 ? 'poplar' : 'oak' })),
    isMeadow: (x: number, y: number) => { const i = map.at(x, y); return i >= 0 && map.data[i + 2] + map.data[i + 3] * 256 === 0 && map.data[i] > 40 },
    dispose() { mat.dispose(); mapTex.dispose(); fieldTex.dispose() },
  }
}

// ---- the lab

/** A small farm: three beds of sections with lanes between, a headland, a road, a yard and two wet spots. */
function sample(o: { angle?: number; at?: P2 } = {}) {
  const a = o.angle ?? 0, turn = (x: number, y: number): [number, number] => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]
  const sections: WorldConfig['sections'] = [], tracks: WorldConfig['tracks'] = [], line = (id: string, kind: string, width: number, pts: P2[]) => tracks.push({ id, kind, width, coords: pts.map((p) => turn(p[0], p[1])) })
  for (let r = 0; r < 9; r++) for (let c = 0; c < 6; c++) { const [x, y] = turn((c - 2.5) * 34 + (c < 3 ? -2.5 : 2.5), (r - 4) * 8.4); sections.push({ id: `${r}-${c}`, crop: 'maize', x, y, length: 34, width: 6, angle: a }) }
  for (let r = 0; r < 10; r++) line(`lane-${r}`, 'lane', 2.4, [[-112, (r - 4.5) * 8.4], [112, (r - 4.5) * 8.4]])
  line('alley', 'alley', 5, [[0, -48], [0, 48]])
  line('headland', 'headland', 10, [[-109.5, -45], [109.5, -45], [109.5, 45], [-109.5, 45], [-109.5, -45]])
  line('road', 'road', 5, [[-124, -90], [-123, -30], [-126, 20], [-122, 90]])
  line('spur-1', 'spur', 4, [[-110, 12], [-124, 12]]); line('spur-2', 'spur', 4, [[110, -10], [122, -10]])
  const wet = [turn(-18, -4.2), turn(48, 21)], yard = turn(122, -10)
  const world: WorldConfig = {
    schema: 4, farm: { id: 'lab', name: 'Lab' }, terrain: { min_x: -170, max_x: 170, min_y: -110, max_y: 110, width: 340, height: 220 }, sections, tracks,
    hazards: wet.map(([x, y], i) => ({ id: `wet-${i}`, x, y, r: 3.5 })), infrastructure: [{ id: 'dock', kind: 'solar_dock', x: yard[0], y: yard[1] }], robots: [],
  }
  const ring = ([[-114.5, -50], [114.5, -50], [114.5, 50], [-114.5, 50]] as const).map((p) => turn(p[0], p[1]))
  const groundAt: Height = (x, y) => 1.1 * Math.sin(x / 41) * Math.cos(y / 33) + 0.5 * Math.sin((x + y) / 19)
  return show(buildGround({ world, ring, groundAt, grid: { origin: [-170, -110], cell: 4, nx: 86, ny: 56, z: [], mask: [] } }), o.at)
}
/** Wrap a ground for the lab, which looks at the middle of an object's box: two far points put that at `at`. */
function show(ground: Ground, at: P2 = [0, 0]) {
  const root = new THREE.Group(), far = REACH * 1.5
  const aim = new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(at[0] - far, at[1] - far, -100), new THREE.Vector3(at[0] + far, at[1] + far, 100)]))
  aim.visible = false
  root.add(ground.group, aim)
  root.userData.ownGround = true; root.userData.ground = ground
  root.userData.tick = (_: number, t: number) => ground.update(t)
  return root
}
const paint = (root: THREE.Object3D, fn: (g: Ground, i: number) => void, n = 54) => { for (let i = 0; i < n; i++) fn(root.userData.ground as Ground, i); return root }

export const lab: Record<string, () => THREE.Object3D> = {
  farm: () => sample(),
  puddle: () => sample({ at: [-18, -4.2] }),
  corner: () => sample({ at: [-108, 20] }),
  yard: () => sample({ at: [118, -10] }),
  edge: () => sample({ at: [172, 20] }),
  turned: () => sample({ angle: 0.4 }),
  shifted: () => sample({ at: [0.3, 0] }),                                                    // 0.3 m aside: compare with `farm` for shimmer
  wet: () => paint(sample(), (g, i) => g.setBed(i, new THREE.Color('#6b4f3a'), (i % 6) / 5)),
  layers: () => paint(sample(), (g, i) => g.setLayer(i, i % 7 === 3 ? null : new THREE.Color().setHSL(0.02 + 0.3 * (0.5 + 0.5 * Math.sin(i * 1.7)), 0.8, 0.5))),
  satellite: () => {
    const c = document.createElement('canvas'), x = c.getContext('2d')!
    c.width = c.height = 512
    for (let i = 0; i < 64; i++) { x.fillStyle = `hsl(${70 + 20 * hash2(i, 1)} 30% ${35 + 12 * hash2(i, 2)}%)`; x.fillRect((i % 8) * 64, (i >> 3) * 64, 64, 64) }
    const texture = new THREE.CanvasTexture(c)
    texture.colorSpace = THREE.SRGBColorSpace
    const root = paint(sample(), (g, i) => g.setLayer(i, i % 3 ? null : new THREE.Color('#e2b44a')))
    ;(root.userData.ground as Ground).setSatellite({ texture, uv: (px, py) => [(px + 180) / 360, (py + 120) / 240] })
    return root
  },
}
