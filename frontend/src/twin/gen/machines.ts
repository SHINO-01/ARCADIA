/** The five farm robots as code-generated machines: seeder, sprayer, harvester, tracked carrier and drone.
 *
 * Each type is built once into a template (one mesh per material, plus the moving parts by name) and cloned
 * per robot, so the geometry is shared and a scene rebuild costs nothing. Wheels, track lugs and propellers
 * are instanced: a wheel set is two draw calls however many wheels there are. The frame is the robot's own:
 * +x forward, the origin on the ground between the wheels (under the landing skids for the drone). */
import * as THREE from 'three'
import { ROBOT_COLOR } from '../../lib/types'
import { SURFACES, type Surface } from './materials'
import { Kit, Mesher, hash2, noHit, type V3 } from './mesh'

type K = Kit<Surface>
type P2 = readonly [number, number]
type Outline = readonly P2[]

const PI = Math.PI
/** Rotations that lay a drawing (local x right, y up, facing +z) onto a side of the machine. */
const RIGHT: V3 = [PI / 2, 0, 0], LEFT: V3 = [PI / 2, 0, PI], FRONT: V3 = [PI / 2, 0, PI / 2], REAR: V3 = [PI / 2, 0, -PI / 2]
const DARK = '#262b2f', GRAPHITE = '#3b4247', LIGHT = '#d4d7d2', STEEL = '#b9bec1', BLACK = '#141618', RUBBER = '#2a2c2d', YELLOW = '#f2c200', RED = '#d3201c', AMBER = '#ff9a1a'

/** The interface colours are pastel; as machine paint they need more pigment to survive full sun. */
function livery(type: string): string {
  const c = new THREE.Color(ROBOT_COLOR[type] ?? '#ffffff'), h = { h: 0, s: 0, l: 0 }
  c.getHSL(h, THREE.SRGBColorSpace)
  return '#' + c.setHSL(h.h, h.s * 0.84, h.l * 0.76, THREE.SRGBColorSpace).getHexString()
}

// ---- drawing: outlines and lofts -----------------------------------------------------------------------------

const rect = (x0: number, y0: number, x1: number, y1: number): P2[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]

/** Round the corners of an outline; `r` may be given per corner. */
function fillet(pts: Outline, r: number | readonly number[], n = 4): P2[] {
  const out: P2[] = []
  pts.forEach((p, i) => {
    const a = pts[(i + pts.length - 1) % pts.length], b = pts[(i + 1) % pts.length], R = typeof r === 'number' ? r : r[i]
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]), ta = Math.min(R, la * 0.49) / la, tb = Math.min(R, lb * 0.49) / lb
    if (R <= 0) { out.push(p); return }
    for (let j = 0; j <= n; j++) {
      const t = j / n, u = (1 - t) * (1 - t) * ta, v = t * t * tb
      out.push([p[0] + (a[0] - p[0]) * u + (b[0] - p[0]) * v, p[1] + (a[1] - p[1]) * u + (b[1] - p[1]) * v])
    }
  })
  return out
}

/** Shrink a counter-clockwise outline by `b` on every side. */
function inset(pts: Outline, b: number): P2[] {
  const n = pts.length, nrm = pts.map((p, i) => { const q = pts[(i + 1) % n], l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1; return [(q[1] - p[1]) / l, -(q[0] - p[0]) / l] })
  return pts.map((p, i) => { const a = nrm[(i + n - 1) % n], c = nrm[i], k = b / Math.max(0.3, 1 + a[0] * c[0] + a[1] * c[1]); return [p[0] - (a[0] + c[0]) * k, p[1] - (a[1] + c[1]) * k] })
}

/** A skin over counter-clockwise outlines stacked in z (all with the same number of points). Faces that meet
 * at a shallow angle share a normal, so pressed curves read as smooth and chamfers stay crisp. */
function loft(m: Mesher, layers: readonly (readonly [Outline, number])[], capLo = true, capHi = true) {
  const n = layers[0][0].length, bands = layers.length - 1
  const N = Array.from({ length: bands }, (_, j) => layers[j][0].map((a, i) => {
    const [A, za] = layers[j], [B, zb] = layers[j + 1], b = A[(i + 1) % n], e = B[(i + 1) % n], d = B[i]
    return new THREE.Vector3(e[0] - a[0], e[1] - a[1], zb - za).cross(new THREE.Vector3(d[0] - b[0], d[1] - b[1], zb - za)).normalize()
  }))
  const normal = (j: number, i: number, dj: number, di: number): V3 => {
    const own = N[j][i], s = own.clone(), i2 = (i + di + n) % n, j2 = j + dj
    for (const o of [N[j][i2], N[j2]?.[i], N[j2]?.[i2]]) if (o && o.dot(own) > 0.76) s.add(o)
    return [s.x, s.y, s.z]
  }
  for (let j = 0; j < bands; j++) for (let i = 0; i < n; i++) {
    const [A, za] = layers[j], [B, zb] = layers[j + 1], i1 = (i + 1) % n
    const a = m.vert([...A[i], za], normal(j, i, -1, -1)), b = m.vert([...A[i1], za], normal(j, i, -1, 1)), e = m.vert([...B[i1], zb], normal(j, i, 1, 1)), d = m.vert([...B[i], zb], normal(j, i, 1, -1))
    m.tri(a, b, e).tri(a, e, d)
  }
  for (const [on, layer, up] of [[capLo, layers[0], false], [capHi, layers[bands], true]] as const) {
    if (!on) continue
    const [pts, z] = layer, v = pts.map((p) => m.vert([...p, z], [0, 0, up ? 1 : -1]))
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(pts.map((p) => new THREE.Vector2(...p)), [])) if (up) m.tri(v[a], v[b], v[c]); else m.tri(v[a], v[c], v[b])
  }
}

/** A sheet or block with chamfered edges: `pts` extruded from z = 0 to `h`. */
function plate(m: Mesher, pts: Outline, h: number, bevel = 0.004) {
  const o = THREE.ShapeUtils.isClockWise(pts.map((p) => new THREE.Vector2(...p))) ? [...pts].reverse() : pts, b = Math.min(bevel, h / 2.01), i = inset(o, b)
  loft(m, [[i, 0], [o, b], [o, h - b], [i, h]])
}
/** A side profile (x, z) extruded `w` wide across the machine, centred on `y`. */
const across = (m: Mesher, pts: Outline, w: number, bevel?: number, y = 0) => m.at([0, y + w / 2, 0], () => plate(m, pts, w, bevel), RIGHT)

const curve = (pts: readonly V3[], n = 14): V3[] => new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p))).getPoints(n).map((p) => [p.x, p.y, p.z])
/** A flat round spot facing +z. */
const spot = (r: number, n: number): V3[] => hoop(r, n).slice(1)
const hoop = (r: number, n = 14): V3[] => Array.from({ length: n + 1 }, (_, i) => [r * Math.cos((i / n) * 2 * PI), r * Math.sin((i / n) * 2 * PI), 0])

/** A Kit with every surface present, so that `at` moves all of them. */
function kit(): K { const k: K = new Kit(); for (const s of ['paint', 'metal', 'rubber', 'glass', 'glow'] as const) k.on(s); return k }
/** Build something and its mirror image on the other side of the machine. */
const mirror = (k: K, fn: () => void) => { fn(); k.at([0, 0, 0], fn, [0, 0, 0], [1, -1, 1]) }

// ---- shared fittings -----------------------------------------------------------------------------------------

const bolt = (m: Mesher, p: V3, rot: V3 = [0, 0, 0], r = 0.008) => m.at(p, () => m.lathe([[r, 0], [r * 0.85, r * 0.9], [0, r * 0.9]], 6, { sharp: true }), rot)
const cable = (k: K, pts: readonly V3[], r = 0.007, c = RUBBER) => k.on('rubber').color(c).tube(curve(pts, 10), r, 5)

/** A louvred vent, `w` x `h`, facing local +z. */
function vent(k: K, w: number, h: number, n: number, c = DARK) {
  k.on('rubber').color(BLACK); plate(k.on('rubber'), rect(-w / 2, -h / 2, w / 2, h / 2), 0.004, 0.001)
  const m = k.on('paint').color(c)
  for (let i = 0; i < n; i++) m.at([0, ((i + 0.5) / n - 0.5) * h * 0.94, 0.007], () => m.box(w * 0.94, (h / n) * 0.72, 0.004, { mid: true }), [0.6, 0, 0])
}

/** LED work lamp facing +x. */
function lamp(k: K, w = 0.12) {
  const p = k.on('rubber').color(DARK)
  p.at([-0.022, 0, 0], () => p.box(0.045, w, 0.056, { bevel: 0.008, mid: true }))
  for (let i = -2; i <= 2; i++) p.at([-0.05, i * w * 0.18, 0], () => p.box(0.02, 0.005, 0.044, { mid: true }))
  const n = Math.round(w / 0.04), g = k.on('glow').color('#fff6df'), b = k.on('metal').color('#e6e8e8')
  b.at([0.001, 0, 0], () => b.box(0.003, w * 0.9, 0.042, { mid: true }))
  for (let i = 0; i < n; i++) g.at([0.002, ((i + 0.5) / n - 0.5) * w * 0.86, 0], () => g.cyl(0.0145, 0.013, 0.004, 9), [0, PI / 2, 0])
}

/** Stereo camera bar facing +x, `w` between its ends. */
function stereo(k: K, w = 0.2) {
  const h = k.on('paint').color(LIGHT)
  h.box(0.05, w, 0.05, { bevel: 0.012, mid: true })
  const f = k.on('rubber').color(BLACK)
  f.at([0.026, 0, 0], () => f.box(0.004, w * 0.92, 0.036, { mid: true }))
  f.at([0.036, 0, 0.027], () => f.box(0.05, w, 0.004, { mid: true }))           // sun hood
  for (const y of [-w * 0.33, w * 0.33]) k.at([0.028, y, 0], () => { k.on('metal').color(GRAPHITE).cyl(0.016, 0.0145, 0.012, 14); const g = k.on('glass').color('#1c2f52'); g.at([0, 0, 0.0105], () => g.ball(0.0115, 0.0115, 0.005, 12, 5)) }, [0, PI / 2, 0])
}

/** Emergency-stop mushroom button on its yellow collar, facing local +z. */
function estop(k: K) {
  k.on('paint').color(YELLOW).cyl(0.034, 0.032, 0.022, 16, { bevel: 0.003 }).color(RED).lathe([[0.014, 0.02], [0.014, 0.034], [0.027, 0.036], [0.029, 0.044], [0.022, 0.052], [0, 0.055]], 16)
}

/** Grab handle: a bent bar of length `l` along local x, standing `h` off local z = 0. */
function handle(k: K, l: number, h = 0.05, c = STEEL) {
  const m = k.on('metal').color(c), a = l / 2
  m.tube([[-a, 0, 0], [-a, 0, h * 0.6], [-a + h * 0.4, 0, h], [a - h * 0.4, 0, h], [a, 0, h * 0.6], [a, 0, 0]], 0.0085, 6)
  for (const x of [-a, a]) m.at([x, 0, 0], () => m.cyl(0.017, 0.017, 0.005, 10))
}

/** Forged towing eye on a base plate, facing +x. */
function towEye(k: K) {
  const m = k.on('paint').color(RED)
  m.box(0.016, 0.07, 0.07, { bevel: 0.004, mid: true }).at([0.042, 0, 0], () => m.tube(hoop(0.028), 0.0095, 8, { cap: false }), RIGHT)
}

/** The ARCADIA lettering as flat strokes, `h` high, centred, facing local +z. */
function wordmark(m: Mesher, h: number) {
  const A: P2[][] = [[[0, 0], [0.32, 1], [0.64, 0]], [[0.13, 0.34], [0.51, 0.34]]], I: P2[][] = [[[0.1, 0], [0.1, 1]]]
  const R: P2[][] = [[[0, 0], [0, 1], [0.42, 1], [0.58, 0.88], [0.58, 0.62], [0.42, 0.5], [0, 0.5]], [[0.3, 0.5], [0.6, 0]]]
  const C: P2[][] = [[[0.6, 0.84], [0.44, 1], [0.16, 1], [0, 0.84], [0, 0.16], [0.16, 0], [0.44, 0], [0.6, 0.16]]], D: P2[][] = [[[0, 0], [0, 1], [0.38, 1], [0.6, 0.8], [0.6, 0.2], [0.38, 0], [0, 0]]]
  let x = -2.72 * h
  for (const [glyph, adv] of [[A, 0.86], [R, 0.84], [C, 0.86], [A, 0.86], [D, 0.86], [I, 0.44], [A, 0.7]] as const) {
    for (const line of glyph) for (let i = 0; i + 1 < line.length; i++) {
      const [ax, ay] = line[i], [bx, by] = line[i + 1], l = Math.hypot(bx - ax, by - ay), ux = ((bx - ax) / l) * 0.085, uy = ((by - ay) / l) * 0.085
      const q = (px: number, py: number): V3 => [x + px * h, (py - 0.5) * h, 0]
      m.face([q(ax - ux + uy, ay - uy - ux), q(bx + ux + uy, by + uy - ux), q(bx + ux - uy, by + uy + ux), q(ax - ux - uy, ay - uy + ux)])
    }
    x += adv * h
  }
}

/** Lettering on both flanks at height z, centred on x, `y` from the centre line. */
const letterSides = (k: K, x: number, y: number, z: number, h: number, c: string) => {
  const m = k.on('paint').color(c)
  m.at([x, y, z], () => wordmark(m, h), LEFT).at([x, -y, z], () => wordmark(m, h), RIGHT)
}

/** Framed solar module, centred, lying on z = 0. */
function solar(k: K, w: number, d: number, nx: number, ny: number) {
  const f = k.on('metal').color('#d6dadb'), g = k.on('glass'), t = 0.018
  f.box(w, d, t, { bevel: 0.003 })
  g.color('#0a1222').at([0, 0, t], () => g.box(w - 0.03, d - 0.03, 0.002))
  const cw = (w - 0.04) / nx, cd = (d - 0.04) / ny
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    const x = (i + 0.5 - nx / 2) * cw, y = (j + 0.5 - ny / 2) * cd, a = cw / 2 - 0.003, b = cd / 2 - 0.003, c = 0.012, z = t + 0.004
    g.color((i + j) % 2 ? '#152c56' : '#122750').face([[x - a + c, y - b, z], [x + a - c, y - b, z], [x + a, y - b + c, z], [x + a, y + b - c, z], [x + a - c, y + b, z], [x - a + c, y + b, z], [x - a, y + b - c, z], [x - a, y - b + c, z]])
    f.at([x, y, z + 0.0005], () => f.face([[-a, -0.0015, 0], [a, -0.0015, 0], [a, 0.0015, 0], [-a, 0.0015, 0]]))
  }
}

/** LiDAR mast from the deck up to the sensor's fixed base; the turning head sits at the top (see `puck`). */
function mast(k: K, p: V3, h: number) {
  k.at(p, () => {
    const m = k.on('metal').color(GRAPHITE), d = k.on('rubber').color(DARK)
    m.cyl(0.05, 0.05, 0.01, 16).color(STEEL).tube([[0, 0, 0.005], [0, 0, h - 0.03]], 0.018, 12, { cap: false })
    for (let i = 0; i < 4; i++) bolt(m, [0.036 * Math.cos(i * PI / 2 + 0.8), 0.036 * Math.sin(i * PI / 2 + 0.8), 0.01], undefined, 0.006)
    d.at([0, 0, h - 0.035], () => d.cyl(0.046, 0.058, 0.035, 18, { bevel: 0.003 }))
    cable(k, [[0.02, 0.012, h - 0.03], [0.034, 0.02, h * 0.6], [0.024, 0.014, h * 0.25], [0.034, 0.03, 0]], 0.005)
  })
}
/** The turning LiDAR head: a dark drum with two flat windows, so that its spin can be seen. */
function puck(): THREE.BufferGeometry {
  const m = new Mesher()
  m.color('#22272b').lathe([[0, 0.002], [0.052, 0.002], [0.055, 0.008], [0.055, 0.062], [0.05, 0.072], [0, 0.074]], 18, { sharp: true })
  m.color('#c9cdcf').lathe([[0.0558, 0.066], [0.0508, 0.0735], [0.034, 0.0755]], 18)
  for (const s of [1, -1]) m.color(s > 0 ? '#7a2436' : '#3d4a86').at([s * 0.05, 0, 0.034], () => m.box(0.016, 0.062, 0.042, { bevel: 0.003, mid: true }))
  return m.build()
}
/** Amber beacon at `p`; the lit domes are separate meshes (see `domes`). */
function beacon(k: K, p: V3) {
  k.at(p, () => { k.on('rubber').color(BLACK).cyl(0.04, 0.036, 0.022, 16, { bevel: 0.003 }); k.on('glass').color('#b5560a'); dome(k.on('glass'), 0.03) })
}
const dome = (m: Mesher, r: number) => m.lathe([[r, 0.02], [r, 0.056], [r * 0.86, 0.068], [r * 0.5, 0.076], [0, 0.078]], 14)
function domes(at: readonly V3[], c: string, r = 0.032): THREE.BufferGeometry { const m = new Mesher().color(c); for (const p of at) m.at(p, () => dome(m, r)); return m.build() }

/** GNSS antenna: a flat white dome on a short stalk. */
function gnss(k: K, p: V3, h: number, r = 0.045) {
  k.at(p, () => { k.on('metal').color(STEEL).tube([[0, 0, 0], [0, 0, h]], 0.009, 8); const m = k.on('paint').color('#eceeea'); m.at([0, 0, h], () => m.lathe([[0, 0], [r * 0.8, 0], [r, 0.01], [r * 0.94, 0.022], [r * 0.6, 0.032], [0, 0.036]], 18)) })
}

// ---- wheels --------------------------------------------------------------------------------------------------

/** An agricultural drive tyre (axle along y) with interlocking chevron lugs whose tips lead at the top. */
function tyre(r: number, w: number, lugs: number, rimR: number): THREE.BufferGeometry {
  const m = new Mesher().color(RUBBER), H = r * 0.085, c = r - H, s = c - rimR
  m.at([0, 0, 0], () => m.lathe([[rimR, -0.38 * w], [rimR + s * 0.2, -0.47 * w], [rimR + s * 0.62, -0.5 * w], [c - s * 0.12, -0.45 * w], [c, -0.27 * w], [c, 0.27 * w], [c - s * 0.12, 0.45 * w], [rimR + s * 0.62, 0.5 * w], [rimR + s * 0.2, 0.47 * w], [rimR, 0.38 * w]], 24), RIGHT)
  m.color('#34373a')
  // stations along a lug, from the middle of the tread over the shoulder: [y, lag angle, foot radius, top radius]
  const st = [[-0.03, 0, c - 0.004, r], [0.24, 0.42, c - 0.006, r], [0.44, 0.7, c - s * 0.2, r - H * 0.35], [0.505, 0.78, c - s * 0.42, c - s * 0.3]] as const
  const pitch = (2 * PI) / lugs, th = pitch * 0.2
  const P = (a: number, y: number, q: number): V3 => [q * Math.sin(a), y, q * Math.cos(a)]
  for (const side of [1, -1]) for (let i = 0; i < lugs; i++) {
    const a0 = (i + (side > 0 ? 0 : 0.5)) * pitch
    const sec = st.map(([y, lag, lo, hi]) => { const a = a0 - lag * pitch * 1.25, Y = y * w * side; return [P(a - th * 1.25, Y, lo), P(a - th * 0.8, Y, hi), P(a + th * 0.8, Y, hi), P(a + th * 1.25, Y, lo)] })
    const quad = (q: V3[]) => m.face(side > 0 ? q : q.reverse())
    for (let j = 0; j + 1 < sec.length; j++) for (let e = 0; e < 3; e++) quad([sec[j][e], sec[j][e + 1], sec[j + 1][e + 1], sec[j + 1][e]].reverse())
    quad([sec[0][0], sec[0][1], sec[0][2], sec[0][3]])
  }
  return m.build()
}
/** A dished steel rim (its face towards +y) with hand holes, wheel nuts and a hub cap in the team colour. */
function rim(R: number, w: number, c: string, cap: string): THREE.BufferGeometry {
  const m = new Mesher().color(c), h = R * 0.36
  m.at([0, 0, 0], () => {
    m.lathe([[R + 0.008, 0.38 * w], [R - 0.004, 0.42 * w], [R - 0.012, 0.37 * w], [R * 0.86, 0.12 * w], [R * 0.7, 0.13 * w], [h * 1.35, 0.22 * w], [h, 0.23 * w]], 20)
    m.lathe([[0, -0.3 * w], [R * 0.6, -0.3 * w], [R + 0.006, -0.4 * w]], 16)
    m.color(GRAPHITE).lathe([[h, 0.22 * w], [h, 0.3 * w], [h * 0.72, 0.34 * w]], 14, { sharp: true })
    m.color(cap).lathe([[h * 0.72, 0.33 * w], [h * 0.7, 0.44 * w], [h * 0.5, 0.48 * w], [0, 0.49 * w]], 12)
    for (let i = 0; i < 6; i++) { const a = (i / 6) * 2 * PI; bolt(m.color(STEEL), [h * 1.17 * Math.cos(a), h * 1.17 * Math.sin(a), 0.225 * w], undefined, R * 0.055) }
    for (let i = 0; i < 6; i++) { const a = ((i + 0.5) / 6) * 2 * PI; m.color(BLACK).at([R * 0.62 * Math.cos(a), R * 0.62 * Math.sin(a), 0.162 * w], () => m.face(spot(R * 0.1, 9))) }
  }, [-PI / 2, 0, 0])
  return m.build()
}
/** Curved mudguard over a wheel at (x, y, z): a sheet from angle a0 to a1 (0 = up, positive = forward). */
function guard(m: Mesher, x: number, y: number, z: number, r: number, w: number, a0: number, a1: number, t = 0.012) {
  const n = 9, arc = (q: number) => Array.from({ length: n }, (_, i): P2 => { const a = a0 + ((a1 - a0) * i) / (n - 1); return [x + q * Math.sin(a), z + q * Math.cos(a)] })
  across(m, [...arc(r), ...arc(r + t).reverse()], w, 0.003, y)
}

// ---- templates -----------------------------------------------------------------------------------------------

/** One rolling wheel of an instanced set: hub position, radius (for the rolling angle), scale, and 1 if it faces -y. */
type Wheel = [x: number, y: number, z: number, r: number, scale: number, flip: 0 | 1]
interface Template { root: THREE.Group; camera: { offset: V3; pitch: number }; size: V3; centre: V3; halo: number }

/** Drop the zero-area triangles that surfaces of revolution leave where they meet their axis. */
function trim(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const p = g.attributes.position, idx = g.index!, keep: number[] = [], a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3()
  for (let i = 0; i < idx.count; i += 3) {
    const t = [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)]
    a.fromBufferAttribute(p, t[0]); b.fromBufferAttribute(p, t[1]).sub(a); d.fromBufferAttribute(p, t[2]).sub(a)
    if (b.cross(d).lengthSq() > 1e-16) keep.push(...t)
  }
  g.setIndex(keep)
  return g
}

class Assembly {
  readonly root = new THREE.Group()
  readonly hull = new THREE.Group()                   // everything on the suspension: may sway without moving the robot's pose
  constructor(k: K) {
    this.hull.name = 'hull'; this.root.add(this.hull)
    for (const o of [...k.build(SURFACES).children] as THREE.Mesh[]) {
      if (o.material === SURFACES.glow) o.name = 'glow'
      trim(o.geometry)
      o.castShadow = o.material !== SURFACES.glow && o.material !== SURFACES.glass
      this.hull.add(o)
    }
  }
  part(name: string, g: THREE.BufferGeometry, s: Surface, p: V3 = [0, 0, 0], shadow = false) {
    const m = new THREE.Mesh(trim(g), SURFACES[s]); m.name = name; m.position.set(...p); m.castShadow = shadow; m.receiveShadow = s !== 'glow'
    this.hull.add(m); return m
  }
  lights(at: readonly V3[], r?: number) { this.part('amber', domes(at, AMBER, r), 'glow').visible = false; this.part('red', domes(at, '#ff2a1f', r), 'glow').visible = false }
  set(name: string, g: THREE.BufferGeometry, mat: THREE.Material, count: number, shadow = false, parent: THREE.Object3D = this.root) {
    const m = new THREE.InstancedMesh(trim(g), mat, count); m.name = name; m.castShadow = shadow; m.receiveShadow = true
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); parent.add(m); return m
  }
  wheels(g: { g: THREE.BufferGeometry; s: Surface; shadow?: boolean }[], at: Wheel[]) {
    g.forEach((p, i) => { const m = this.set(`wheels${i}`, p.g, SURFACES[p.s], at.length, p.shadow); m.userData.wheels = at; roll(m, 0); m.computeBoundingSphere() })
  }
}

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _turn = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1)
/** Turn a wheel set to the travelled distance: angle = distance / radius, whatever the wheel's size. */
function roll(mesh: THREE.InstancedMesh, dist: number) {
  (mesh.userData.wheels as Wheel[]).forEach(([x, y, z, r, s, flip], i) => {
    _q.setFromAxisAngle(Y, (dist / r) % (2 * PI)); if (flip) _q.multiply(_turn.setFromAxisAngle(Z, PI))
    mesh.setMatrixAt(i, _m.compose(_p.set(x, y, z), _q, _s.setScalar(s)))
  })
  mesh.instanceMatrix.needsUpdate = true
}
const four = (xf: number, xr: number, y: number, r: number): Wheel[] => [[xf, y, r, r, 1, 0], [xf, -y, r, r, 1, 1], [xr, y, r, r, 1, 0], [xr, -y, r, r, 1, 1]]

// ---- Gaia: the seeder ----------------------------------------------------------------------------------------

function seeder(c: string): Template {
  const k = kit(), paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber')
  const X = 0.42, Yw = 0.45, R = 0.285, W = 0.19
  // ladder frame, portal legs and hub motors
  mirror(k, () => {
    paint.color(GRAPHITE).at([-0.03, 0.2, 0.46], () => paint.box(1.42, 0.06, 0.08, { bevel: 0.008 }))
    for (const x of [X, -X]) {
      paint.color(GRAPHITE); across(paint, fillet([[x - 0.075, 0.24], [x + 0.075, 0.24], [x + 0.06, 0.6], [x - 0.06, 0.6]], [0.06, 0.06, 0.01, 0.01]), 0.05, 0.006, 0.285)
      paint.at([x, 0.24, 0.5], () => paint.box(0.1, 0.1, 0.06, { bevel: 0.008, mid: true }))
      metal.color(STEEL).at([x, 0.31, R], () => metal.lathe([[0.07, 0], [0.07, 0.03], [0.05, 0.05], [0.05, 0.09]], 18, { sharp: true }), LEFT)
      for (let i = 0; i < 6; i++) bolt(metal, [x + 0.056 * Math.cos(i * PI / 3), 0.311, R + 0.056 * Math.sin(i * PI / 3)], LEFT, 0.007)
      cable(k, [[x - 0.03, 0.27, R + 0.02], [x - 0.09, 0.25, 0.36], [x - 0.07, 0.22, 0.46]])
    }
  })
  for (const x of [0.66, 0.12, -0.3, -0.7]) paint.color(GRAPHITE).at([x, 0, 0.46], () => paint.box(0.06, 0.42, 0.06, { bevel: 0.006 }))
  // lower hull: battery bay with louvred light-grey doors
  paint.color(DARK); across(paint, fillet([[-0.3, 0.36], [0.5, 0.36], [0.63, 0.47], [0.63, 0.68], [-0.36, 0.68], [-0.36, 0.42]], 0.03), 0.36, 0.01)
  mirror(k, () => {
    paint.color(LIGHT); across(paint, fillet(rect(-0.18, 0.415, 0.18, 0.635), 0.025), 0.05, 0.008, 0.2)
    k.at([0, 0.226, 0.525], () => vent(k, 0.22, 0.12, 6), LEFT)
    for (const x of [-0.155, 0.155]) for (const z of [0.44, 0.61]) bolt(metal.color(STEEL), [x, 0.225, z], LEFT, 0.007)
  })
  // the deck shell in the team colour, over the wheels
  const deck = fillet([[-0.38, -0.52], [0.72, -0.52], [0.72, 0.52], [-0.38, 0.52]], [0.05, 0.2, 0.2, 0.05], 6)
  paint.color(DARK); loft(paint, [[inset(deck, 0.05), 0.645], [inset(deck, 0.012), 0.66], [inset(deck, 0.012), 0.69]])
  paint.color(c); loft(paint, [[inset(deck, 0.004), 0.69], [deck, 0.698], [deck, 0.79], [inset(deck, 0.012), 0.812], [inset(deck, 0.04), 0.826]], true)
  paint.color(LIGHT); mirror(k, () => paint.at([0.17, 0.5205, 0.708], () => paint.box(0.72, 0.004, 0.012)))
  letterSides(k, 0.17, 0.524, 0.757, 0.045, '#22282c')
  k.at([0.1, 0, 0.826], () => solar(k, 0.72, 0.84, 6, 7))
  rub.color(DARK).at([0.6, 0, 0.8262], () => rub.box(0.1, 0.5, 0.004, { bevel: 0.002 }))            // non-slip pad
  // nose: dark mask with lamps, stereo camera, bumper and towing eye
  paint.color(DARK); across(paint, fillet([[0.6, 0.5], [0.7, 0.54], [0.725, 0.69], [0.6, 0.69]], 0.025), 0.62, 0.02)
  mirror(k, () => k.at([0.732, 0.22, 0.625], () => lamp(k, 0.14), [0, 0.12, 0]))
  k.at([0.74, 0, 0.625], () => stereo(k, 0.2), [0, 0.12, 0])
  rub.color(BLACK).at([0.7, 0, 0.44], () => rub.box(0.07, 0.72, 0.08, { bevel: 0.02, mid: true }))
  for (let i = -3; i <= 3; i += 2) paint.color(YELLOW).at([0.7355, i * 0.09, 0.44], () => paint.box(0.002, 0.05, 0.05, { mid: true }))
  k.at([0.74, 0, 0.44], () => towEye(k))
  // seed hopper: moulded box with a hinged lid, latches, a level window and four outlets
  const base = fillet(rect(-0.68, -0.33, -0.42, 0.33), 0.05), full = fillet(rect(-0.74, -0.46, -0.39, 0.46), 0.06)
  paint.color(LIGHT); loft(paint, [[base, 0.6], [full, 0.8], [full, 1.03]], true, false)
  paint.color(GRAPHITE); loft(paint, [[full, 1.02], [inset(full, -0.014), 1.025], [inset(full, -0.014), 1.045], [full, 1.05]])
  paint.color(c); loft(paint, [[inset(full, -0.012), 1.05], [inset(full, -0.012), 1.075], [inset(full, 0.02), 1.1], [fillet(rect(-0.67, -0.39, -0.46, 0.39), 0.02), 1.116]])
  for (const y of [-0.26, 0, 0.26]) paint.at([-0.565, y, 1.112], () => paint.box(0.2, 0.05, 0.01, { bevel: 0.004 }))
  for (const y of [-0.25, 0.25]) {
    metal.color(STEEL).at([-0.752, y, 1.035], () => metal.box(0.012, 0.035, 0.09, { bevel: 0.003, mid: true })).at([-0.376, y, 1.045], () => metal.cyl(0.011, 0.011, 0.09, 8, { mid: true }), RIGHT)
    paint.color(GRAPHITE).at([-0.56, y * 0.9, 0.52], () => paint.box(0.05, 0.05, 0.1))
  }
  k.at([-0.7535, 0, 1.088], () => handle(k, 0.16, 0.04), [PI / 2, 0, -PI / 2])
  k.on('glass').color('#6b5a33').at([-0.7415, -0.37, 0.92], () => k.on('glass').box(0.004, 0.03, 0.16, { mid: true }))
  paint.color(c).at([-0.741, 0, 0.835], () => paint.box(0.003, 0.8, 0.022, { mid: true })); paint.color('#22282c').at([-0.7415, 0, 0.925], () => wordmark(paint, 0.075), REAR)
  k.at([-0.565, 0.4745, 0.9], () => handle(k, 0.2, 0.045), LEFT); k.at([-0.565, -0.4745, 0.9], () => handle(k, 0.2, 0.045), RIGHT)
  // rear toolbar and four seeding units
  mirror(k, () => { paint.color(GRAPHITE); across(paint, [[-0.72, 0.36], [-0.78, 0.36], [-0.78, 0.44], [-0.68, 0.56], [-0.62, 0.52]], 0.03, 0.004, 0.24) })
  paint.color(c).at([-0.785, 0, 0.39], () => paint.box(0.06, 1.06, 0.06, { bevel: 0.006, mid: true }))
  for (const y of [-0.405, -0.135, 0.135, 0.405]) {
    k.at([-0.785, y, 0], () => seedUnit(k, c))
    cable(k, [[0.24 - 0.785, y * 0.7, 0.62], [0.2 - 0.785, y * 0.85, 0.56], [-0.84, y, 0.6], [-0.905, y, 0.46]], 0.014, '#2c3033')
  }
  mast(k, [0.56, 0, 0.826], 0.35)
  beacon(k, [-0.3, 0.42, 0.826]); gnss(k, [-0.3, -0.42, 0.826], 0.18)
  k.at([-0.3, 0.3, 0.826], () => estop(k)); k.at([0.64, -0.36, 0.822], () => estop(k))
  const a = new Assembly(k), rr = R * 0.56
  a.wheels([{ g: tyre(R, W, 14, rr), s: 'rubber', shadow: true }, { g: rim(rr, W, LIGHT, c), s: 'paint' }], four(X, -X, Yw, R))
  a.part('puck', puck(), 'glass', [0.56, 0, 1.176]); a.lights([[-0.3, 0.42, 0.826]])
  return { root: a.root, camera: { offset: [0.84, 0, 1.2], pitch: -0.22 }, size: [2.0, 1.27, 1.42], centre: [-0.14, 0, 0.71], halo: 1.12 }
}

/** One row unit on the toolbar (local origin under the bar): parallel arms, seed meter, double disc opener, press wheels. */
function seedUnit(k: K, c: string) {
  const paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber')
  metal.color(STEEL).at([0, 0, 0.39], () => metal.box(0.076, 0.07, 0.076, { bevel: 0.004, mid: true }))
  for (const y of [-0.03, 0.03]) for (const z of [0.36, 0.42]) metal.color(GRAPHITE).tube([[-0.03, y, z], [-0.11, y, z - 0.03]], 0.008, 6)
  paint.color(c); across(paint, fillet([[-0.1, 0.12], [-0.07, 0.4], [-0.15, 0.42], [-0.17, 0.2]], 0.012, 1), 0.044, 0.005)
  paint.color(LIGHT).at([-0.12, 0, 0.44], () => paint.cyl(0.045, 0.045, 0.05, 18, { mid: true, bevel: 0.006 }), RIGHT).color(DARK).at([-0.12, 0, 0.44], () => paint.cyl(0.018, 0.018, 0.06, 10, { mid: true }), RIGHT)
  rub.color('#2c3033').tube([[-0.13, 0, 0.4], [-0.135, 0, 0.2], [-0.125, 0, 0.05]], 0.011, 7)
  for (const s of [1, -1]) {
    metal.color('#cfd3d5').at([-0.1, s * 0.013, 0.106], () => metal.lathe([[0, -0.003], [0.092, -0.003], [0.102, 0], [0.092, 0.003], [0, 0.003]], 16, { sharp: true }), [PI / 2 + s * 0.05, 0, s * 0.06])
    metal.color(GRAPHITE).at([-0.1, s * 0.017, 0.106], () => metal.cyl(0.022, 0.018, 0.012, 10), s > 0 ? LEFT : RIGHT)
    rub.color(RUBBER).at([-0.245, s * 0.03, 0.062], () => rub.lathe([[0.034, -0.012], [0.058, -0.012], [0.062, 0], [0.058, 0.012], [0.034, 0.012]], 13), [PI / 2 + s * 0.25, 0, 0])
    paint.color(c).at([-0.245, s * 0.03, 0.062], () => paint.cyl(0.036, 0.036, 0.018, 14, { mid: true }), [PI / 2 + s * 0.25, 0, 0])
    metal.color(GRAPHITE).tube([[-0.14, s * 0.022, 0.2], [-0.245, s * 0.05, 0.064]], 0.008, 6)
  }
  metal.color(STEEL).tube([[-0.13, 0, 0.3], [-0.2, 0, 0.14]], 0.006, 6)
  metal.tube(Array.from({ length: 19 }, (_, i): V3 => { const t = i / 18, a = t * 6 * PI; return [-0.135 - 0.055 * t + 0.012 * Math.cos(a) * 0.9, 0.012 * Math.sin(a), 0.288 - 0.126 * t + 0.012 * Math.cos(a) * 0.4] }), 0.0022, 3)
}

// ---- Aegis: the crop-care sprayer ------------------------------------------------------------------------------

function sprayer(c: string): Template {
  const k = kit(), paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber'), glass = k.on('glass')
  const X = 0.5, Yw = 0.43, R = 0.3, W = 0.13
  // high-clearance frame on four slim legs
  mirror(k, () => {
    paint.color(c); across(paint, fillet([[-0.7, 0.74], [0.68, 0.74], [0.72, 0.78], [0.68, 0.83], [-0.7, 0.83]], 0.015), 0.06, 0.008, 0.31)
    for (const s of [1, -1]) {
      const x = s * X
      paint.color(c); across(paint, fillet([[x - 0.06, 0.24], [x + 0.06, 0.24], [x + 0.05 - s * 0.03, 0.76], [x - 0.05 - s * 0.03, 0.76]], [0.055, 0.055, 0.01, 0.01]), 0.045, 0.007, 0.325)
      metal.color(STEEL).at([x, 0.345, R], () => metal.lathe([[0.062, 0], [0.062, 0.02], [0.045, 0.035], [0.045, 0.08]], 18, { sharp: true }), LEFT)
      paint.color(DARK).at([x, 0.3, R], () => paint.cyl(0.055, 0.05, 0.06, 18, { bevel: 0.006 }), RIGHT)
      metal.color(STEEL).tube([[x - s * 0.02, 0.29, 0.42], [x - s * 0.16, 0.29, 0.74]], 0.012, 8).color(GRAPHITE).tube([[x - s * 0.07, 0.29, 0.535], [x - s * 0.16, 0.29, 0.74]], 0.019, 10)
      cable(k, [[x + 0.02, 0.27, R + 0.04], [x + 0.045, 0.285, 0.5], [x + 0.03 - s * 0.03, 0.29, 0.76]])
      guard(paint.color(c), x, Yw, R, R + 0.03, 0.15, -0.95, 0.95)
      metal.color(GRAPHITE).tube([[x, 0.34, R + 0.2], [x, 0.37, R + 0.32]], 0.009, 6)
    }
  })
  for (const x of [0.6, 0.12, -0.3, -0.66]) paint.color(GRAPHITE).at([x, 0, 0.75], () => paint.box(0.06, 0.6, 0.06, { bevel: 0.006 }))
  // the tank: a moulded barrel in saddles, held by steel straps, with a level window on both sides
  const sec = (w: number, h: number, r: number) => fillet(rect(-w / 2, -h / 2, w / 2, h / 2), r, 6), T = sec(0.62, 0.4, 0.15)
  paint.color('#e3e6e0').at([-0.52, 0, 1.03], () => loft(paint, [[inset(T, 0.1), 0], [inset(T, 0.03), 0.02], [T, 0.07], [T, 0.66], [inset(T, 0.03), 0.71], [inset(T, 0.1), 0.73]]), FRONT)
  for (const x of [-0.4, -0.14, 0.1]) {
    metal.color(STEEL).at([x, 0, 1.03], () => loft(metal, [[inset(T, -0.006), 0], [inset(T, -0.006), 0.03]]), FRONT)
    paint.color(GRAPHITE).at([x + 0.015, 0, 0.8], () => paint.box(0.06, 0.5, 0.09, { bevel: 0.008 }))
  }
  mirror(k, () => {
    paint.color(DARK).at([-0.27, 0.3105, 1.03], () => paint.box(0.05, 0.008, 0.24, { bevel: 0.003, mid: true }))
    glass.color('#dfe8e4').at([-0.27, 0.3155, 1.03], () => glass.box(0.026, 0.004, 0.21, { mid: true }))
    glass.color('#2f9e5b').at([-0.27, 0.318, 0.99], () => glass.box(0.022, 0.003, 0.13, { mid: true }))
    for (let i = 0; i < 6; i++) paint.color(LIGHT).at([-0.252, 0.3155, 0.94 + i * 0.035], () => paint.box(0.01, 0.002, 0.004, { mid: true }))
  })
  // spine cover in the team colour with the filler lid
  paint.color(c); loft(paint, [[fillet(rect(-0.5, -0.17, 0.2, 0.17), 0.05), 1.215], [fillet(rect(-0.5, -0.17, 0.2, 0.17), 0.05), 1.24], [fillet(rect(-0.47, -0.14, 0.17, 0.14), 0.05), 1.255]])
  paint.color(DARK).at([-0.22, 0, 1.25], () => paint.cyl(0.095, 0.09, 0.035, 26, { bevel: 0.006 })); for (let i = 0; i < 8; i++) paint.at([-0.22 + 0.094 * Math.cos(i * PI / 4), 0.094 * Math.sin(i * PI / 4), 1.254], () => paint.box(0.018, 0.018, 0.026, { bevel: 0.003 }))
  k.at([-0.22, 0, 1.283], () => handle(k, 0.1, 0.025, DARK))
  // bonnet: electronics and pump drive
  const B: P2[] = fillet([[0.24, 0.83], [0.66, 0.83], [0.73, 0.9], [0.7, 1.02], [0.52, 1.16], [0.24, 1.2]], [0.04, 0.04, 0.04, 0.05, 0.07, 0.04])
  paint.color(c).at([0, 0.29, 0], () => loft(paint, [[inset(B, 0.035), 0], [inset(B, 0.008), 0.025], [B, 0.06], [B, 0.52], [inset(B, 0.008), 0.555], [inset(B, 0.035), 0.58]]), RIGHT)
  mirror(k, () => { k.at([0.44, 0.284, 0.98], () => vent(k, 0.2, 0.13, 7), LEFT); paint.color(DARK).at([0.23, 0.2, 0.86], () => paint.box(0.012, 0.1, 0.3)) })
  paint.color(DARK).at([0.612, 0, 1.092], () => paint.box(0.2, 0.34, 0.006, { bevel: 0.002, mid: true }), [0, 0.66, 0])   // dark glare panel
  mirror(k, () => paint.color('#22282c').at([-0.02, 0.341, 0.785], () => paint.box(0.3, 0.002, 0.062, { mid: true })))
  letterSides(k, -0.02, 0.3425, 0.785, 0.036, '#f4f6f2')
  // camera bar ahead of the wheels: three plant cameras looking down, lamps, a stereo pair
  metal.color(STEEL).tube([[0.77, -0.46, 0.72], [0.77, 0.46, 0.72]], 0.016, 10)
  mirror(k, () => { metal.tube([[0.68, 0.31, 0.79], [0.77, 0.31, 0.72]], 0.013, 8); k.at([0.79, 0.23, 0.765], () => lamp(k, 0.12)); rub.color(BLACK).at([0.77, 0.47, 0.72], () => rub.ball(0.024, 0.024, 0.024, 10, 6)) })
  for (const y of [-0.36, 0, 0.36]) k.at([0.785, y, 0.68], () => { paint.color(DARK).box(0.06, 0.07, 0.05, { bevel: 0.01, mid: true }); metal.color(GRAPHITE).at([0, 0, -0.04], () => metal.cyl(0.026, 0.02, 0.02, 14)); glass.color('#1c2f52').at([0, 0, -0.04], () => glass.ball(0.02, 0.02, 0.008, 12, 5)) }, [0, 0.35, 0])
  k.at([0.745, 0, 0.935], () => stereo(k, 0.2)); k.at([0.72, 0, 0.86], () => towEye(k))
  for (const y of [-0.36, 0, 0.36]) cable(k, [[0.76, y, 0.7], [0.72, y * 0.9, 0.77], [0.64, y * 0.7, 0.82]], 0.005)
  // pump, filter bowl and plumbing under the tank
  metal.color(STEEL).at([-0.56, 0.12, 0.74], () => metal.cyl(0.055, 0.055, 0.12, 18, { bevel: 0.006 }), FRONT); paint.color(RED).at([-0.44, 0.12, 0.74], () => paint.cyl(0.035, 0.035, 0.04, 14, { bevel: 0.004 }), FRONT)
  paint.color(DARK).at([-0.6, -0.16, 0.76], () => paint.cyl(0.036, 0.036, 0.05, 16, { bevel: 0.004 })); glass.color('#9fc7bd').at([-0.6, -0.16, 0.66], () => glass.cyl(0.026, 0.031, 0.1, 16, { bevel: 0.008 }))
  cable(k, [[-0.5, 0.05, 0.86], [-0.6, 0.04, 0.84], [-0.62, 0.1, 0.78]], 0.016); cable(k, [[-0.56, 0.12, 0.69], [-0.6, 0, 0.64], [-0.6, -0.12, 0.7]], 0.013); cable(k, [[-0.6, -0.16, 0.81], [-0.66, -0.12, 0.92], [-0.735, -0.05, 0.9]], 0.012)
  // rear boom frame: lift mast and the fixed centre section
  mirror(k, () => { metal.color(STEEL).tube([[-0.7, 0.2, 0.6], [-0.7, 0.2, 1.24]], 0.016, 10); paint.color(GRAPHITE).at([-0.67, 0.2, 0.8], () => paint.box(0.09, 0.06, 0.1, { bevel: 0.006 })) })
  metal.color(STEEL).tube([[-0.7, -0.2, 1.24], [-0.7, 0.2, 1.24]], 0.016, 10); paint.color(GRAPHITE).at([-0.7, 0, 0.98], () => paint.cyl(0.024, 0.024, 0.46, 12, { mid: true }))
  k.at([-0.76, -0.44, 0.88], () => truss(k.on('paint'), k.on('paint'), 0.88, c, [0.12, 0.44, 0.76]))
  mirror(k, () => paint.color(GRAPHITE).at([-0.755, 0.455, 0.81], () => paint.cyl(0.022, 0.022, 0.2, 12)))
  mast(k, [0.42, 0, 1.165], 0.2); beacon(k, [-0.42, 0, 1.255]); gnss(k, [0.09, 0, 1.255], 0.08)
  k.at([0.32, 0.18, 1.178], () => estop(k)); k.at([-0.7, 0, 1.19], () => estop(k), REAR)
  k.at([-0.1, 0, 1.255], () => handle(k, 0.12, 0.05))
  const a = new Assembly(k), rr = R * 0.6
  a.wheels([{ g: tyre(R, W, 16, rr), s: 'rubber', shadow: true }, { g: rim(rr, W, LIGHT, c), s: 'paint' }], four(X, -X, Yw, R))
  const wing = new Mesher(); truss(wing, wing, 0.62, c, [0.08, 0.36, 0.58])
  const g = wing.build()
  a.part('boom-l', g, 'paint', [-0.76, 0.48, 0.88], true)
  a.part('boom-r', new THREE.BufferGeometry().copy(g).scale(1, -1, 1), 'paint', [-0.76, -0.48, 0.88], true)
  const right = a.hull.getObjectByName('boom-r') as THREE.Mesh, idx = right.geometry.index!
  for (let i = 0; i < idx.count; i += 3) { const t = idx.getX(i); idx.setX(i, idx.getX(i + 1)); idx.setX(i + 1, t) }   // mirrored: turn the faces round again
  a.part('puck', puck(), 'glass', [0.42, 0, 1.365]); a.lights([[-0.42, 0, 1.255]])
  return { root: a.root, camera: { offset: [0.92, 0, 1.32], pitch: -0.22 }, size: [1.86, 1.2, 1.55], centre: [0, 0, 0.775], halo: 1.05 }
}

/** A light lattice boom of length `l` along +y with its hose and spray nozzles (`at` metres along it). */
function truss(m: Mesher, n: Mesher, l: number, c: string, at: readonly number[]) {
  const h = 0.11, bays = Math.round(l / 0.15)
  m.color(c).tube([[0, 0, 0], [0, l, 0]], 0.011, 7).tube([[0, 0, h], [0, l * 0.96, h * 0.7]], 0.009, 7)
  const top = (t: number) => h * (1 - 0.3 * Math.min(1, t / 0.96))
  m.color(LIGHT)
  for (let i = 0; i < bays; i++) m.tube([[0, (l * i) / bays, i % 2 ? top(i / bays) : 0], [0, (l * (i + 1)) / bays * (i === bays - 1 ? 0.97 : 1), i % 2 ? 0 : top((i + 1) / bays)]], 0.005, 5)
  m.color(RUBBER).tube([[-0.022, 0, -0.004], [-0.022, l, -0.004]], 0.007, 5)
  for (const y of at) {
    n.color(DARK).at([-0.022, y, -0.03], () => n.cyl(0.012, 0.014, 0.03, 10)); n.color('#2a7de0').at([-0.022, y, -0.045], () => n.cyl(0.008, 0.013, 0.016, 10)); n.color(LIGHT).at([-0.022, y, -0.052], () => n.cyl(0.004, 0.006, 0.008, 8))
  }
}

// ---- Ceres: the harvester --------------------------------------------------------------------------------------

function harvester(c: string): Template {
  const k = kit(), paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber')
  const R = 0.38, W = 0.27, r2 = 0.26, xf = 0.28, xr = -0.7
  // threshing body between the wheels
  paint.color(DARK); across(paint, fillet([[-0.86, 0.42], [0.5, 0.42], [0.66, 0.62], [0.66, 1.02], [-0.9, 1.02], [-0.96, 0.7]], 0.03), 0.62, 0.01)
  paint.color(GRAPHITE).at([xf, 0, R], () => paint.cyl(0.07, 0.07, 0.78, 16, { mid: true, bevel: 0.01 }), RIGHT).at([xr, 0, r2], () => paint.box(0.09, 0.76, 0.08, { bevel: 0.01, mid: true })).at([xr, 0, 0.36], () => paint.box(0.14, 0.2, 0.18, { bevel: 0.01, mid: true }))
  mirror(k, () => {
    paint.color(GRAPHITE); across(paint, fillet([[xf - 0.12, 0.3], [xf + 0.12, 0.3], [xf + 0.16, 0.6], [xf - 0.16, 0.6]], 0.03), 0.05, 0.006, 0.33)
    // painted flank panels with real gaps between them, over a light-grey service door
    paint.color(c); across(paint, fillet([[-0.94, 0.62], [-0.3, 0.62], [-0.3, 1.01], [-0.98, 1.01]], [0.06, 0.012, 0.012, 0.04]), 0.05, 0.012, 0.335)
    across(paint, fillet([[-0.285, 0.8], [0.6, 0.8], [0.67, 0.86], [0.67, 1.01], [-0.285, 1.01]], 0.012), 0.05, 0.012, 0.335)
    paint.color(LIGHT); across(paint, fillet([[-0.86, 0.44], [-0.32, 0.44], [-0.32, 0.605], [-0.93, 0.605]], 0.015), 0.04, 0.008, 0.33)
    k.at([-0.72, 0.361, 0.83], () => vent(k, 0.3, 0.22, 9), LEFT)
    k.at([-0.42, 0.361, 0.86], () => handle(k, 0.1, 0.035), LEFT)
    for (const x of [-0.93, -0.33]) for (const z of [0.66, 0.97]) bolt(metal.color(STEEL), [x + (x < -0.5 ? 0.02 : 0), 0.361, z], LEFT)
  })
  // rear hood: radiator, straw chute, lamps
  paint.color(c); across(paint, fillet([[-0.97, 1.03], [-0.5, 1.03], [-0.5, 1.2], [-0.78, 1.2], [-0.99, 1.1]], [0.03, 0.03, 0.03, 0.08, 0.04]), 0.7, 0.022)
  k.at([-0.965, 0, 0.86], () => vent(k, 0.46, 0.26, 10), [PI / 2, -0.1, -PI / 2])
  k.at([-0.73, 0, 1.2], () => vent(k, 0.14, 0.4, 14))
  paint.color(GRAPHITE); across(paint, [[-0.94, 0.62], [-1.06, 0.36], [-1.02, 0.35], [-0.84, 0.44], [-0.84, 0.62]], 0.46, 0.006)
  rub.color(BLACK).at([-1.04, 0, 0.27], () => rub.box(0.008, 0.44, 0.1), [0, 0.15, 0])
  mirror(k, () => k.on('glow').color('#ff3b2e').at([-0.985, 0.27, 1.06], () => k.on('glow').box(0.006, 0.07, 0.025, { mid: true })))
  k.at([-1.0, 0, 0.66], () => towEye(k), [0, 0, PI])
  // grain tank: a flared hopper with folding extensions, full of grain, railed
  const T0 = fillet(rect(-0.46, -0.36, 0.5, 0.36), 0.03), T1 = fillet(rect(-0.52, -0.56, 0.54, 0.56), 0.05), T2 = fillet(rect(-0.56, -0.6, 0.58, 0.6), 0.05)
  paint.color(c); loft(paint, [[T0, 1.02], [T1, 1.14], [T1, 1.3]], false, false)
  paint.color(LIGHT); loft(paint, [[inset(T1, -0.008), 1.3], [inset(T1, -0.008), 1.315], [T2, 1.41], [inset(T2, 0.012), 1.41], [inset(T1, 0.012), 1.31], [inset(T1, 0.012), 1.2]], false, false)
  heap(rub, inset(T1, 0.012), 1.275, 0.11)
  metal.color(STEEL)
  for (const x of [-0.5, 0.01, 0.52]) for (const y of [-0.565, 0.565]) metal.tube([[x, y * 1.0, 1.28], [x, y * 1.045, 1.5]], 0.009, 7)
  metal.tube([[0.52, -0.59, 1.5], [-0.5, -0.59, 1.5], [-0.5, 0.59, 1.5], [0.52, 0.59, 1.5]], 0.01, 7)
  letterSides(k, 0.01, 0.5615, 1.225, 0.075, '#f6f3ee'); mirror(k, () => paint.color('#22282c').at([0.01, 0.5605, 1.158], () => paint.box(0.9, 0.003, 0.014, { mid: true })))
  // unloading spout folded back along the left side
  const sp: V3[] = [[0.36, 0.5, 1.1], [0.36, 0.62, 1.2], [0.36, 0.655, 1.34], [0.3, 0.655, 1.45], [0.18, 0.655, 1.485], [-0.2, 0.655, 1.5], [-0.82, 0.655, 1.53]]
  paint.color(c).tube(sp.slice(0, 5), 0.062, 14).color(LIGHT).tube(sp.slice(4), 0.056, 14); metal.color(STEEL)
  for (const x of [0.16, -0.3, -0.76]) metal.at([x, 0.655, 1.486 + (0.16 - x) * 0.046], () => metal.lathe([[0.058, -0.012], [0.066, -0.012], [0.066, 0.012], [0.058, 0.012]], 16, { sharp: true }), [0, PI / 2, 0])
  rub.color(RUBBER).tube([[-0.82, 0.655, 1.53], [-0.9, 0.655, 1.52], [-0.95, 0.655, 1.46]], 0.064, 14)
  paint.color(GRAPHITE).at([-0.45, 0.6, 1.33], () => paint.box(0.04, 0.05, 0.15))
  // front mask: visor, lamps, cameras
  paint.color(DARK); across(paint, fillet([[0.56, 1.02], [0.7, 1.02], [0.72, 1.1], [0.62, 1.29], [0.54, 1.29]], 0.025), 0.84, 0.02)
  k.on('glass').color('#101a24').at([0.678, 0, 1.196], () => k.on('glass').box(0.01, 0.66, 0.13, { bevel: 0.004, mid: true }), [0, -0.485, 0])
  mirror(k, () => { k.at([0.732, 0.3, 1.06], () => lamp(k, 0.16)); k.at([0.69, 0.52, 1.24], () => lamp(k, 0.08)); paint.color(DARK).at([0.61, 0.52, 1.24], () => paint.box(0.1, 0.04, 0.04, { mid: true })) })
  k.at([0.74, 0, 1.06], () => stereo(k, 0.22))
  // feeder house and header
  paint.color(c); across(paint, fillet([[0.6, 0.55], [0.83, 0.16], [0.85, 0.46], [0.74, 0.94], [0.6, 0.94]], 0.02), 0.46, 0.015)
  paint.color(DARK).at([0.802, 0, 0.69], () => paint.box(0.2, 0.32, 0.012, { bevel: 0.004, mid: true }), [0, 1.35, 0])
  for (const x of [-0.13, 0.13]) for (const z of [0.62, 0.76]) bolt(metal.color(STEEL), [0.8075 - (z - 0.69) * 0.225, x, z], [0, 1.35, 0], 0.009)
  rub.color(BLACK).at([0.862, 0, 0.27], () => rub.box(0.006, 0.42, 0.24, { mid: true }))                                      // the feeder's mouth in the back sheet
  mirror(k, () => { metal.color(STEEL).tube([[0.62, 0.27, 0.5], [0.87, 0.27, 0.26]], 0.013, 8).color(GRAPHITE).tube([[0.56, 0.27, 0.56], [0.74, 0.27, 0.385]], 0.022, 10) })
  const trough: P2[] = [[0.86, 0.5], [0.86, 0.2], [0.89, 0.13], [0.95, 0.1], [1.16, 0.075], [1.16, 0.06], [0.93, 0.075], [0.86, 0.11], [0.835, 0.19], [0.835, 0.5]]
  rub.color('#8d9294'); across(rub, trough, 1.36, 0.003)
  paint.color(c).at([0.85, 0, 0.51], () => paint.box(0.06, 1.38, 0.05, { bevel: 0.01, mid: true }))
  mirror(k, () => {
    paint.color(c); across(paint, fillet([[0.82, 0.07], [1.16, 0.05], [1.24, 0.09], [1.06, 0.34], [0.9, 0.55], [0.82, 0.55]], [0.03, 0.01, 0.01, 0.05, 0.04, 0.02]), 0.03, 0.006, 0.685)
    paint.at([1.12, 0.685, 0.1], () => paint.lathe([[0.045, 0], [0.034, 0.08], [0.012, 0.19], [0, 0.2]], 12), [0, PI / 2 + 0.1, 0])                       // divider point
    metal.color(STEEL).tube([[1.1, 0.685, 0.27], [1.2, 0.685, 0.2], [1.3, 0.685, 0.1]], 0.008, 6)
    metal.color(GRAPHITE).tube([[0.86, 0.65, 0.54], [1.06, 0.65, 0.52]], 0.015, 8); paint.color(YELLOW).at([1.05, 0.655, 0.52], () => paint.cyl(0.03, 0.03, 0.02, 14, { mid: true }), RIGHT)
    rub.color(RUBBER).at([0.9, 0.55, 0.075], () => rub.cyl(0.045, 0.045, 0.05, 14, { mid: true, bevel: 0.01 }), RIGHT)
  })
  for (let i = 0; i < 18; i++) { const y = ((i + 0.5) / 18 - 0.5) * 1.32; metal.color('#cfd3d5').at([1.15, y, 0.066], () => metal.prism([[0, -0.022], [0.065, 0], [0, 0.022]], 0.006)) }
  for (const y of [-0.3, 0.3]) paint.color(DARK).at([0.61, y, 1.29], () => paint.box(0.2, 0.13, 0.016, { bevel: 0.004 }))                     // brackets off the tank's front wall
  mast(k, [0.655, -0.3, 1.306], 0.3); beacon(k, [-0.62, -0.26, 1.2]); beacon(k, [0.66, 0.3, 1.306])
  gnss(k, [-0.6, 0.26, 1.2], 0.16); k.at([-0.36, 0.383, 0.52], () => estop(k), LEFT); k.at([-0.36, -0.351, 0.52], () => estop(k), RIGHT)
  cable(k, [[0.68, 0.2, 0.9], [0.86, 0.3, 0.7], [0.86, 0.36, 0.52]], 0.009); cable(k, [[0.68, 0.17, 0.88], [0.84, 0.25, 0.72], [0.85, 0.3, 0.52]], 0.009)
  const a = new Assembly(k), rr = R * 0.58
  const s = r2 / R
  a.wheels([{ g: tyre(R, W, 15, rr), s: 'rubber', shadow: true }, { g: rim(rr, W, LIGHT, c), s: 'paint' }],
    [[xf, 0.52, R, R, 1, 0], [xf, -0.52, R, R, 1, 1], [xr, 0.47, r2, r2, s, 0], [xr, -0.47, r2, r2, s, 1]])
  a.part('reel', reel(1.26, 0.185), 'paint', [1.05, 0, 0.52], true); a.part('auger', auger(1.3), 'metal', [0.95, 0, 0.22])
  a.part('puck', puck(), 'glass', [0.655, -0.3, 1.606]); a.lights([[-0.62, -0.26, 1.2], [0.66, 0.3, 1.306]])
  return { root: a.root, camera: { offset: [1.36, 0, 1.4], pitch: -0.22 }, size: [2.6, 1.6, 1.95], centre: [0.12, 0, 0.975], halo: 1.32 }
}

/** Loose grain filling a tank to height `z`, piled up by `h` in the middle: a heightfield clipped to the walls. */
function heap(m: Mesher, wall: Outline, z: number, h: number) {
  const xs = wall.map((p) => p[0]), ys = wall.map((p) => p[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), n = 22
  const at = (i: number, j: number) => { const u = i / n, v = j / n; return z + h * Math.sin(u * PI) * Math.sin(v * PI) + 0.006 * hash2(i, j) + 0.012 * Math.sin(u * 11 + v * 5) }
  const base = new THREE.Color()
  const id = Array.from({ length: (n + 1) ** 2 }, (_, q) => {
    const i = q % (n + 1), j = Math.floor(q / (n + 1)); base.set('#c98f35').multiplyScalar(1 + 0.22 * hash2(i + 31, j + 7))
    return m.vert([x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * j) / n, at(i, j)], [(at(i, j) - at(i + 1, j)) * 20, (at(i, j) - at(i, j + 1)) * 20, 1], [base.r, base.g, base.b])
  })
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = id[j * (n + 1) + i], b = id[j * (n + 1) + i + 1], d = id[(j + 1) * (n + 1) + i], e = id[(j + 1) * (n + 1) + i + 1]; m.tri(a, b, e).tri(a, e, d) }
}

/** Header reel (axis y): five bats with spring tines on three spiders. */
function reel(w: number, r: number): THREE.BufferGeometry {
  const m = new Mesher(), n = 5
  m.color(GRAPHITE).tube([[0, -w / 2, 0], [0, w / 2, 0]], 0.02, 10)
  for (let i = 0; i < n; i++) m.at([0, 0, 0], () => {
    for (const y of [-w * 0.48, 0, w * 0.48]) m.color(YELLOW).at([0, y, r / 2], () => m.box(0.022, 0.008, r, { mid: true }))
    m.color(YELLOW).at([0, 0, r], () => m.box(0.034, w, 0.012, { bevel: 0.003, mid: true }))
    m.color('#8a9094'); for (let t = 0; t < 16; t++) { const y = ((t + 0.5) / 16 - 0.5) * w * 0.97; m.tube([[0.008, y, r], [-0.012, y, r + 0.035], [-0.03, y, r + 0.075]], 0.003, 3, { cap: false }) }
  }, [0, (i / n) * 2 * PI, 0])
  return m.build()
}
/** Cross auger (axis y) that gathers from both ends to the middle. */
function auger(w: number): THREE.BufferGeometry {
  const m = new Mesher().color('#9aa0a4').tube([[0, -w / 2, 0], [0, w / 2, 0]], 0.045, 14).color('#c6cbce')
  for (const s of [1, -1]) {
    const N = 48, turns = 3.5, y0 = 0.16
    for (let i = 0; i < N; i++) {
      const q = (j: number, rad: number, o: number): V3 => { const t = j / N, a = s * t * turns * 2 * PI; return [rad * Math.cos(a), s * (y0 + t * (w / 2 - y0)) + o, rad * Math.sin(a)] }
      for (const o of [0.003, -0.003]) { const f = [q(i, 0.04, o), q(i, 0.09, o), q(i + 1, 0.09, o), q(i + 1, 0.04, o)]; m.face(o > 0 ? f : f.reverse()) }
    }
  }
  for (let i = 0; i < 8; i++) m.at([0, (i - 3.5) * 0.035, 0], () => m.cyl(0.006, 0.006, 0.09, 6), [0, i * 1.9, 0])   // retracting fingers
  return m.build()
}

// ---- Atlas: the tracked carrier ----------------------------------------------------------------------------------

/** The belt's path round its wheels [x, z, radius], as points with outward normals and the running length. */
function beltPath(wheels: readonly (readonly [number, number, number])[]) {
  const n = wheels.length, tangent = wheels.map(([x, z, r], i) => { const [X, Z_, R] = wheels[(i + 1) % n], D = Math.hypot(X - x, Z_ - z), dx = (X - x) / D, dz = (Z_ - z) / D, a = (r - R) / D, b = Math.sqrt(1 - a * a); return Math.atan2(dz * a - dx * b, dx * a + dz * b) })
  const pts: { x: number; z: number; a: number; s: number }[] = []
  wheels.forEach(([x, z, r], i) => {
    const a0 = tangent[(i + n - 1) % n]; let a1 = tangent[i]; while (a1 < a0) a1 += 2 * PI
    const m = Math.max(1, Math.ceil((a1 - a0) / 0.22))
    for (let j = 0; j <= m; j++) { const a = a0 + ((a1 - a0) * j) / m; pts.push({ x: x + r * Math.cos(a), z: z + r * Math.sin(a), a, s: 0 }) }
  })
  pts.push({ ...pts[0], a: pts[0].a + 2 * PI })
  for (let i = 1; i < pts.length; i++) pts[i].s = pts[i - 1].s + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z)
  return { pts, length: pts[pts.length - 1].s }
}
const TRACK = { y: 0.5, w: 0.25, t: 0.022, lug: 0.028, wheels: [[-0.78, 0.29, 0.175], [-0.54, 0.16, 0.11], [0.56, 0.16, 0.11], [0.82, 0.29, 0.175]] as const }
const BELT = beltPath(TRACK.wheels.map(([x, z, r]) => [x, z, r] as const)), LUGS = Math.round(BELT.length / 0.092)

/** Move the lugs along both belts: on the ground they stand still while the machine passes over them. */
function runTracks(mesh: THREE.InstancedMesh, dist: number) {
  const pitch = BELT.length / LUGS, off = (((-dist) % pitch) + pitch) % pitch
  let j = 0
  for (let i = 0; i < LUGS; i++) {
    const s = i * pitch + off
    while (j + 2 < BELT.pts.length && BELT.pts[j + 1].s < s) j++
    const p = BELT.pts[j], q = BELT.pts[j + 1], f = Math.min(1, (s - p.s) / Math.max(1e-6, q.s - p.s)), a = p.a + (q.a - p.a) * f
    _q.setFromAxisAngle(Y, PI / 2 - a)                 // local +z points out of the belt
    for (const side of [0, 1]) mesh.setMatrixAt(i * 2 + side, _m.compose(_p.set(p.x + (q.x - p.x) * f + TRACK.t * Math.cos(a), side ? -TRACK.y : TRACK.y, p.z + (q.z - p.z) * f + TRACK.t * Math.sin(a)), _q, _s.setScalar(1)))
  }
  mesh.instanceMatrix.needsUpdate = true
}

function carrier(c: string): Template {
  const k = kit(), paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber')
  // belts: a smooth band inside and out, the lugs are instanced on top
  rub.color(RUBBER)
  for (const y of [TRACK.y, -TRACK.y]) for (let i = 0; i + 1 < BELT.pts.length; i++) {
    const p = BELT.pts[i], q = BELT.pts[i + 1], h = TRACK.w / 2, P = (e: typeof p, o: number, s: number): V3 => [e.x + o * Math.cos(e.a), y + s * h, e.z + o * Math.sin(e.a)], N = (e: typeof p, s: number): V3 => [s * Math.cos(e.a), 0, s * Math.sin(e.a)]
    if (q.s - p.s < 1e-5) continue
    const strip = (o: number, s: number) => { const v = [rub.vert(P(p, o, s), N(p, s)), rub.vert(P(p, o, -s), N(p, s)), rub.vert(P(q, o, -s), N(q, s)), rub.vert(P(q, o, s), N(q, s))]; rub.tri(v[0], v[1], v[2]).tri(v[0], v[2], v[3]) }
    strip(TRACK.t, 1); strip(0, -1)
    rub.face([P(p, 0, 1), P(p, TRACK.t, 1), P(q, TRACK.t, 1), P(q, 0, 1)]).face([P(p, 0, -1), P(q, 0, -1), P(q, TRACK.t, -1), P(p, TRACK.t, -1)])
  }
  // track frames, hull and running boards
  mirror(k, () => {
    paint.color(GRAPHITE); across(paint, fillet([[-0.66, 0.2], [0.68, 0.2], [0.76, 0.3], [0.6, 0.36], [-0.56, 0.36], [-0.7, 0.3]], 0.03), 0.07, 0.008, 0.45)
    for (const x of [-0.36, -0.12, 0.12, 0.36]) { metal.color(STEEL).at([x, 0.5, 0.21], () => metal.box(0.05, 0.13, 0.05, { bevel: 0.006, mid: true })) }
    paint.color(GRAPHITE).at([0, 0.38, 0.34], () => paint.box(0.9, 0.16, 0.08, { bevel: 0.01, mid: true }))
    paint.color(c); across(paint, fillet([[-1.0, 0.5], [-0.94, 0.535], [0.98, 0.535], [1.07, 0.47], [1.08, 0.485], [0.99, 0.553], [-0.95, 0.553], [-1.01, 0.515]], 0), 0.28, 0.003, 0.49)
    paint.color(c); across(paint, fillet([[-0.62, 0.43], [0.66, 0.43], [0.74, 0.545], [-0.7, 0.545]], 0.02), 0.014, 0.004, 0.632)                       // skirt
    for (const x of [-0.6, 0.63]) bolt(metal.color(STEEL), [x, 0.639, 0.51], LEFT)
  })
  letterSides(k, 0.02, 0.6405, 0.488, 0.055, '#f7f4fb')
  paint.color(DARK); across(paint, fillet([[-0.86, 0.2], [0.8, 0.2], [0.98, 0.34], [0.98, 0.54], [-0.98, 0.54], [-0.98, 0.32]], 0.04), 0.64, 0.015)
  // the flat bed: ribbed plate in a painted frame, lashing rings
  paint.color(c).at([0.17, 0, 0.555], () => paint.box(1.2, 1.24, 0.06, { bevel: 0.008 }))
  rub.color('#8b9094').at([0.17, 0, 0.615], () => rub.box(1.12, 1.14, 0.006)); metal.color('#a9afb2')
  for (let i = 0; i < 15; i++) metal.at([-0.35 + i * 0.0743, 0, 0.62], () => metal.box(0.018, 1.12, 0.007, { bevel: 0.002 }))
  mirror(k, () => { for (const x of [-0.24, 0.17, 0.58]) metal.color(STEEL).at([x, 0.5, 0.63], () => metal.tube(hoop(0.024, 10), 0.005, 5, { cap: false }), [0.5, 0, 0]) })
  // stake sides: posts in pockets, three slats with a gap
  mirror(k, () => {
    for (const x of [-0.38, -0.01, 0.35, 0.72]) { metal.color(GRAPHITE).at([x, 0.6, 0.56], () => metal.box(0.04, 0.022, 0.36, { bevel: 0.003 })); paint.color(DARK).at([x, 0.628, 0.57], () => paint.box(0.065, 0.022, 0.05, { bevel: 0.004 })) }
    for (const z of [0.665, 0.755, 0.845]) paint.color(z > 0.8 ? LIGHT : c).at([0.17, 0.581, z], () => paint.box(1.16, 0.016, 0.062, { bevel: 0.004 }))
    for (const x of [-0.38, -0.01, 0.35, 0.72]) for (const z of [0.696, 0.786, 0.876]) bolt(metal.color(STEEL), [x, 0.611, z], LEFT, 0.006)
  })
  for (const y of [-0.45, 0, 0.45]) metal.color(GRAPHITE).at([0.74, y, 0.6], () => metal.box(0.022, 0.04, 0.3, { bevel: 0.003 }))
  for (const z of [0.665, 0.755, 0.845]) paint.color(z > 0.8 ? LIGHT : c).at([0.72, 0, z], () => paint.box(0.016, 1.12, 0.05, { bevel: 0.004 }))
  // front console
  const F = fillet([[0.8, 0.5], [1.1, 0.5], [1.15, 0.58], [1.13, 0.74], [1.0, 0.95], [0.8, 0.97]], [0.045, 0.045, 0.045, 0.05, 0.05, 0.045])
  paint.color(c).at([0, 0.47, 0], () => loft(paint, [[inset(F, 0.04), 0], [inset(F, 0.01), 0.025], [F, 0.06], [F, 0.88], [inset(F, 0.01), 0.915], [inset(F, 0.04), 0.94]]), RIGHT)
  paint.color(DARK).at([1.069, 0, 0.85], () => paint.box(0.2, 0.66, 0.012, { bevel: 0.004, mid: true }), [0, 1.02, 0])
  k.on('glass').color('#101a24').at([1.075, 0, 0.854], () => k.on('glass').box(0.13, 0.56, 0.008, { bevel: 0.003, mid: true }), [0, 1.02, 0])
  mirror(k, () => { k.at([1.148, 0.33, 0.65], () => lamp(k, 0.16)); k.at([0.93, 0.4645, 0.73], () => vent(k, 0.16, 0.2, 8), LEFT) })
  k.at([1.155, 0, 0.66], () => stereo(k, 0.24)); rub.color(BLACK).at([1.14, 0, 0.43], () => rub.box(0.08, 0.9, 0.1, { bevel: 0.025, mid: true }))
  for (let i = -3; i <= 3; i++) paint.color(YELLOW).at([1.181, i * 0.12, 0.43], () => paint.box(0.002, 0.05, 0.05, { mid: true }))
  mirror(k, () => k.at([1.0, 0.27, 0.34], () => towEye(k)))
  // recovery gear: winch, column, telescopic boom with ram, cable and hook
  paint.color(DARK).at([-0.7, 0, 0.54], () => paint.box(0.52, 0.7, 0.03, { bevel: 0.006 }))
  paint.color(GRAPHITE).at([-0.62, 0, 0.57], () => paint.cyl(0.13, 0.12, 0.05, 26, { bevel: 0.006 })); for (let i = 0; i < 10; i++) bolt(metal.color(STEEL), [-0.62 + 0.112 * Math.cos(i * PI / 5), 0.112 * Math.sin(i * PI / 5), 0.62], undefined, 0.009)
  paint.color(c); across(paint, fillet([[-0.71, 0.62], [-0.52, 0.62], [-0.55, 1.12], [-0.6, 1.24], [-0.68, 1.24], [-0.7, 1.12]], 0.015), 0.13, 0.01)
  const tilt = 0.32, root: V3 = [-0.6, 0, 1.18]
  k.at(root, () => {                                   // local +x runs out along the boom, over the tail
    paint.color(c).at([0.2, 0, 0], () => paint.box(0.5, 0.1, 0.11, { bevel: 0.01, mid: true })).color(LIGHT).at([0.46, 0, 0], () => paint.box(0.16, 0.07, 0.075, { bevel: 0.006, mid: true }))
    paint.color('#22282c'); for (const x of [0.32, 0.38, 0.44]) for (const y of [-0.051, 0.051]) paint.at([x - 0.02, y, 0], () => paint.box(0.025, 0.002, 0.09, { mid: true }), [0, 0.5, 0])
    metal.color(GRAPHITE).at([0.56, 0, 0], () => metal.cyl(0.045, 0.045, 0.035, 18, { mid: true, bevel: 0.006 }), RIGHT); for (const y of [-0.028, 0.028]) paint.color(DARK).at([0.54, y, 0], () => paint.box(0.1, 0.008, 0.09, { bevel: 0.002, mid: true }))
  }, [0, -tilt, PI])
  const tip: V3 = [root[0] - 0.56 * Math.cos(tilt) - 0.045, 0, root[2] + 0.56 * Math.sin(tilt)]
  metal.color(GRAPHITE).tube([[-0.71, 0, 0.72], [-0.83, 0, 1.0]], 0.026, 12).color('#e2e5e6').tube([[-0.8, 0, 0.93], [-0.93, 0, 1.235]], 0.014, 10)
  metal.color('#6d7377').tube([tip, [tip[0], 0, 0.86]], 0.004, 5).tube([[-0.86, 0, 0.67], [-0.76, 0.045, 1.0], [-0.66, 0.0, 1.25], [tip[0] + 0.05, 0, tip[2] + 0.047]], 0.004, 5)
  k.at([tip[0], 0, 0.86], () => {
    paint.color(YELLOW).at([0, 0, -0.03], () => paint.box(0.04, 0.05, 0.07, { bevel: 0.008, mid: true }))
    metal.color(STEEL).tube(curve([[0, 0, -0.06], [0, 0, -0.1], [0.03, 0, -0.13], [0.025, 0, -0.17], [-0.015, 0, -0.18], [-0.04, 0, -0.15]], 16), (t) => 0.012 * (1 - 0.45 * t), 8)
  })
  mirror(k, () => { paint.color(GRAPHITE); across(paint, fillet([[-0.95, 0.57], [-0.78, 0.57], [-0.8, 0.72], [-0.93, 0.72]], 0.02), 0.014, 0.003, 0.15) })
  metal.color('#7d8387').at([-0.865, 0, 0.65], () => metal.lathe([[0.055, -0.14], [0.055, 0.14]], 18), RIGHT)
  metal.color('#8f9699'); for (let i = 0; i < 9; i++) metal.at([-0.865, (i - 4) * 0.027, 0.65], () => metal.tube(hoop(0.056, 10), 0.0125, 4, { cap: false }), RIGHT)
  paint.color(RED).at([-0.865, 0.2, 0.65], () => paint.cyl(0.05, 0.05, 0.1, 16, { mid: true, bevel: 0.008 }), RIGHT)
  // tail: pintle hook, lamps, cabinet
  k.at([-1.0, 0, 0.4], () => { paint.color(DARK).box(0.03, 0.2, 0.14, { bevel: 0.006, mid: true }); metal.color(STEEL).tube(curve([[0.01, 0, 0], [0.08, 0, 0], [0.12, 0, 0.03], [0.11, 0, 0.075], [0.07, 0, 0.08]], 14), 0.015, 8) }, [0, 0, PI])
  mirror(k, () => { k.at([-1.0, 0.24, 0.43], () => towEye(k), [0, 0, PI]); k.on('glow').color('#ff3b2e').at([-1.012, 0.45, 0.52], () => k.on('glow').box(0.006, 0.1, 0.022, { mid: true })) })
  mast(k, [0.9, 0, 0.962], 0.24); beacon(k, [-0.62, 0.27, 0.57]); beacon(k, [0.9, -0.36, 0.955]); gnss(k, [0.9, 0.36, 0.955], 0.08)
  k.at([0.9, -0.2, 0.96], () => estop(k)); k.at([-0.62, -0.27, 0.57], () => { paint.color(LIGHT).box(0.14, 0.12, 0.16, { bevel: 0.01 }); k.at([0, 0, 0.16], () => estop(k)) })
  cable(k, [[-0.6, -0.2, 0.62], [-0.52, -0.1, 0.66], [-0.52, -0.05, 0.9], [-0.56, -0.07, 1.12]], 0.008); cable(k, [[-0.72, 0.06, 0.6], [-0.78, 0.07, 0.7], [-0.75, 0.045, 0.8]], 0.008)
  const a = new Assembly(k)
  // road wheels and idlers (painted discs with a rubber rim) and toothed drive sprockets
  const disc = new Mesher(), r0 = 0.11
  disc.at([0, 0, 0], () => {
    disc.color(BLACK).lathe([[r0 * 0.8, -0.05], [r0, -0.05], [r0, 0.05], [r0 * 0.8, 0.05]], 18, { sharp: true }).color(LIGHT).lathe([[0, -0.04], [r0 * 0.81, -0.047]], 14)
    disc.lathe([[r0 * 0.81, 0.047], [r0 * 0.6, 0.034], [r0 * 0.38, 0.05], [r0 * 0.34, 0.066]], 15).color(c).lathe([[r0 * 0.34, 0.064], [r0 * 0.28, 0.075], [0, 0.077]], 12)
    for (let i = 0; i < 5; i++) disc.color(DARK).at([r0 * 0.6 * Math.cos(i * 1.2566), r0 * 0.6 * Math.sin(i * 1.2566), 0.041], () => disc.face(spot(0.011, 7)))
  }, LEFT)
  const [sx, sz, sr] = TRACK.wheels[0], gear: P2[] = [], teeth = 15
  for (let i = 0; i < teeth; i++) for (const [f, q] of [[0, 0.86], [0.28, 0.86], [0.42, 1], [0.86, 1]] as const) { const an = ((i + f) / teeth) * 2 * PI; gear.push([sr * q * Math.cos(an), sr * q * Math.sin(an)]) }
  const sprocket = new Mesher()
  sprocket.color(STEEL).at([0, 0.03, 0], () => plate(sprocket, gear, 0.06, 0.003), RIGHT)
  sprocket.at([0, 0, 0], () => { sprocket.color(c).lathe([[sr * 0.78, 0.031], [sr * 0.7, 0.045], [sr * 0.4, 0.05], [sr * 0.36, 0.085], [0, 0.088]], 22); for (let i = 0; i < 8; i++) bolt(sprocket.color(DARK), [sr * 0.56 * Math.cos(i * PI / 4), sr * 0.56 * Math.sin(i * PI / 4), 0.046], undefined, 0.012) }, LEFT)
  const at = (x: number, z: number, r: number): Wheel[] => [[x, TRACK.y, z, r, r / r0, 0], [x, -TRACK.y, z, r, r / r0, 1]]
  a.wheels([{ g: disc.build(), s: 'paint' }], [...[-0.54, -0.265, 0.01, 0.285, 0.56].flatMap((x) => at(x, 0.16, 0.11)), ...at(0.82, 0.29, 0.175)])
  const drive = a.set('wheels1', sprocket.build(), SURFACES.metal, 2); drive.userData.wheels = [[sx, TRACK.y, sz, sr, 1, 0], [sx, -TRACK.y, sz, sr, 1, 1]] satisfies Wheel[]; roll(drive, 0)
  const lug = new Mesher().color('#34373a'), hw = TRACK.w / 2
  for (const s of [1, -1]) lug.at([s * 0.012, s * hw * 0.5, -0.002], () => loft(lug, [[rect(-0.02, -hw * 0.52, 0.02, hw * 0.52), 0], [rect(-0.013, -hw * 0.5, 0.013, hw * 0.5), TRACK.lug + 0.002]], false), [0, 0, s * 0.12])
  const lugs = a.set('lugs', lug.build(), SURFACES.rubber, LUGS * 2); runTracks(lugs, 0)
  a.part('puck', puck(), 'glass', [0.9, 0, 1.202]); a.lights([[-0.62, 0.27, 0.57], [0.9, -0.36, 0.955]])
  return { root: a.root, camera: { offset: [1.3, 0, 1.3], pitch: -0.22 }, size: [2.76, 1.5, 1.65], centre: [0, 0, 0.82], halo: 1.38 }
}

// ---- Helios: the scout drone ---------------------------------------------------------------------------------------

const ROTOR = { arm: 0.335, r: 0.148, z: 0.357 }
/** A propeller at speed: the only see-through surface here, so it is not one of the shared SURFACES. */
const BLUR = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide })
BLUR.userData.shared = true

/** A two-blade propeller, blades twisted from root to tip; `hand` -1 is the counter-rotating one. */
function propeller(hand: number): THREE.BufferGeometry {
  const m = new Mesher(), n = 9, R = ROTOR.r
  m.color(DARK).cyl(0.012, 0.01, 0.012, 12, { mid: true, bevel: 0.002 })
  for (const turn of [0, PI]) m.at([0, 0, 0], () => {
    const sec = Array.from({ length: n }, (_, i) => {
      const t = i / (n - 1), r = 0.008 + t * (R - 0.008), chord = 0.012 + 0.022 * Math.sin(Math.min(1, t * 1.9 + 0.12) * PI * 0.62) * (1 - 0.72 * t ** 4), a = 0.62 - 0.42 * t, th = 0.0032 * (1 - 0.6 * t), ca = Math.cos(a), sa = Math.sin(a), sweep = -0.012 * t * t
      return ([[0.5, 0], [0.1, th], [-0.5, 0], [0.1, -th * 0.5]] as const).map(([u, v]): V3 => [u * chord * ca - v * sa + sweep, r, u * chord * sa + v * ca + 0.004 * t * t])
    })
    for (let i = 0; i + 1 < n; i++) { m.color(i >= n - 2 ? '#ff8a2a' : '#30353a'); for (let e = 0; e < 4; e++) { const f = (e + 1) % 4; m.face([sec[i][e], sec[i][f], sec[i + 1][f], sec[i + 1][e]].reverse()) } }
  }, [0, 0, turn], [hand, 1, 1])
  return m.build()
}
/** The disc a spinning propeller blurs into: faint, with two brighter blade ghosts and a bright tip ring. */
function blurDisc(): THREE.BufferGeometry {
  const pos: number[] = [], col: number[] = [], idx: number[] = [], seg = 40, radii = [0.1, 0.55, 0.9, 1]
  for (let j = 0; j < radii.length; j++) for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * 2 * PI, ghost = Math.max(0, Math.cos(a * 2)) ** 3
    pos.push(ROTOR.r * radii[j] * Math.cos(a), ROTOR.r * radii[j] * Math.sin(a), 0)
    const tip = j >= 2; col.push(tip ? 0.95 : 0.55, tip ? 0.62 : 0.58, tip ? 0.4 : 0.62, [0.42, 0.24, 0.26, 0.3][j] + ghost * 0.16)
    if (j && i) { const b = j * (seg + 1) + i, p = b - seg - 1; idx.push(p - 1, b - 1, b, p - 1, b, p) }
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4)); g.setIndex(idx)
  return g
}

const ARMS = Array.from({ length: 6 }, (_, i) => PI / 6 + (i * PI) / 3)
/** Spin the six rotors (neighbours counter-rotate): the blades below blur speed, the discs above it. */
function spinRotors(hull: THREE.Object3D, angle: number) {
  for (const [name, hand] of [['prop-a', 1], ['prop-b', -1], ['blur', 1]] as const) {
    const mesh = hull.getObjectByName(name) as THREE.InstancedMesh
    if (!mesh.visible) continue
    let n = 0
    ARMS.forEach((a, i) => {
      if (name !== 'blur' && (i % 2 ? -1 : 1) !== hand) return
      _q.setFromAxisAngle(Z, (i % 2 ? -1 : 1) * angle + i)
      mesh.setMatrixAt(n++, _m.compose(_p.set(ROTOR.arm * Math.cos(a), ROTOR.arm * Math.sin(a), ROTOR.z), _q, _s.setScalar(1)))
    })
    mesh.instanceMatrix.needsUpdate = true
  }
}

function drone(c: string): Template {
  const k = kit(), paint = k.on('paint'), metal = k.on('metal'), rub = k.on('rubber'), glass = k.on('glass'), CARBON = '#24282b'
  const hex = (r: number) => fillet(Array.from({ length: 6 }, (_, i): P2 => [r * Math.cos((i * PI) / 3), r * Math.sin((i * PI) / 3)]), 0.03, 3)
  // carbon centre plates on standoffs
  for (const z of [0.236, 0.292]) paint.color(CARBON).at([0, 0, z], () => plate(paint, hex(0.135), 0.004, 0.001))
  for (const a of ARMS) metal.color(c).at([0.105 * Math.cos(a + 0.35), 0.105 * Math.sin(a + 0.35), 0.24], () => metal.cyl(0.0045, 0.0045, 0.052, 8))
  // arms, motors, speed controllers, navigation lights
  ARMS.forEach((a, i) => k.at([0, 0, 0], () => {
    const L = ROTOR.arm
    paint.color(CARBON).tube([[0.07, 0, 0.268], [L, 0, 0.29]], 0.0115, 10)
    paint.color(c).tube([[0.15, 0, 0.2755], [0.265, 0, 0.2845]], 0.0165, 12)
    metal.color(STEEL).at([0.122, 0, 0.268], () => metal.box(0.026, 0.036, 0.034, { bevel: 0.004, mid: true }))
    for (const y of [-0.012, 0.012]) bolt(metal, [0.122, y, 0.285], undefined, 0.004)
    paint.color(DARK).at([L, 0, 0.276], () => paint.cyl(0.025, 0.027, 0.03, 18, { bevel: 0.003 }))
    metal.color('#cdd2d5').at([L, 0, 0.31], () => metal.lathe([[0.0275, 0], [0.0285, 0.004], [0.0285, 0.022], [0.021, 0.03], [0.006, 0.031], [0.006, 0.05], [0, 0.051]], 20))
    paint.color(c).at([L, 0, 0.316], () => paint.lathe([[0.029, 0], [0.029, 0.008]], 20))
    for (let j = 0; j < 9; j++) rub.color('#8a4a22').at([L + 0.025 * Math.cos(j * 0.698), 0.025 * Math.sin(j * 0.698), 0.303], () => rub.box(0.005, 0.005, 0.011, { mid: true }))
    k.on('glow').color(i === 0 || i === 5 ? '#ffffff' : a < PI ? '#ff4438' : '#3dff7a').at([L + 0.027, 0, 0.283], () => k.on('glow').ball(0.006, 0.009, 0.006, 8, 5))
    cable(k, [[0.1, 0.012, 0.262], [0.16, 0.015, 0.262], [0.29, 0.013, 0.275]], 0.003)
  }, [0, 0, a]))
  // canopy over the electronics
  const shell = (sx: number, sy: number): P2[] => Array.from({ length: 28 }, (_, i) => { const a = (i / 28) * 2 * PI, x = Math.cos(a), y = Math.sin(a); return [0.012 + sx * Math.sign(x) * Math.abs(x) ** 0.75, sy * Math.sign(y) * Math.abs(y) ** 0.8 * (1 - 0.2 * x)] })
  paint.color(c); loft(paint, [[shell(0.142, 0.092), 0.296], [shell(0.146, 0.096), 0.306], [shell(0.138, 0.09), 0.328], [shell(0.114, 0.074), 0.347], [shell(0.074, 0.05), 0.358], [shell(0.03, 0.022), 0.362]])
  paint.color(DARK); loft(paint, [[shell(0.148, 0.098), 0.29], [shell(0.153, 0.102), 0.297], [shell(0.153, 0.102), 0.304], [shell(0.146, 0.096), 0.308]])
  k.at([0.158, 0, 0.317], () => { rub.color(BLACK).box(0.018, 0.076, 0.022, { bevel: 0.005, mid: true }); for (const y of [-0.024, 0.024]) glass.color('#1c2f52').at([0.0095, y, 0], () => glass.ball(0.004, 0.0075, 0.0075, 10, 5)) })
  // battery pack slung at the back, with its grip and charge lamps
  paint.color(DARK).at([-0.075, 0, 0.358], () => paint.box(0.125, 0.082, 0.05, { bevel: 0.009, mid: true })).color(YELLOW).at([-0.075, 0, 0.3835], () => paint.box(0.05, 0.05, 0.002, { mid: true })); rub.color(BLACK)
  for (const x of [-0.115, -0.035]) rub.at([x, 0, 0.359], () => rub.box(0.014, 0.087, 0.054, { bevel: 0.009, mid: true }))
  for (let i = 0; i < 4; i++) k.on('glow').color('#5dff8d').at([-0.1385, -0.02 + i * 0.013, 0.366], () => k.on('glow').box(0.002, 0.008, 0.004, { mid: true }))
  // GNSS mast and telemetry aerials
  metal.color(CARBON).tube([[-0.0, 0.072, 0.3], [-0.0, 0.072, 0.452]], 0.0045, 8); paint.color('#eceeea').at([0, 0.072, 0.45], () => paint.lathe([[0, 0], [0.026, 0], [0.031, 0.006], [0.029, 0.014], [0.018, 0.02], [0, 0.022]], 20))
  for (const y of [-0.05, 0.05]) rub.color(BLACK).tube([[-0.13, y * 0.8, 0.29], [-0.165, y * 1.3, 0.35], [-0.175, y * 1.5, 0.41]], 0.0036, 6)
  // landing skids
  mirror(k, () => {
    rub.color(BLACK).tube(curve([[-0.185, 0.172, 0.024], [-0.16, 0.172, 0.011], [0, 0.172, 0.0095], [0.15, 0.172, 0.011], [0.175, 0.172, 0.024]], 12), 0.0095, 8)
    for (const x of [-0.085, 0.085]) paint.color(CARBON).tube([[x, 0.172, 0.01], [x * 0.8, 0.095, 0.24]], 0.0068, 8).color(c).tube([[x * 0.945, 0.151, 0.073], [x * 0.88, 0.126, 0.148]], 0.0095, 10)
  })
  // gimbal camera under the nose: yoke, ball, big lens and a thermal imager; a belly multispectral block behind it
  k.at([0.115, 0, 0.165], () => {
    rub.color(BLACK).at([-0.01, 0, 0.062], () => rub.cyl(0.022, 0.026, 0.012, 16)); paint.color(LIGHT).at([-0.01, 0, 0.045], () => paint.cyl(0.02, 0.02, 0.018, 16, { bevel: 0.003 }))
    mirror(k, () => paint.color(LIGHT).tube([[-0.01, 0, 0.044], [-0.01, 0.036, 0.04], [-0.006, 0.042, 0.02], [0, 0.042, 0]], 0.0065, 8))
    k.at([0, 0, 0], () => {
      paint.color(DARK).box(0.06, 0.07, 0.056, { bevel: 0.013, mid: true })
      metal.color(GRAPHITE).at([0.028, 0.01, 0], () => metal.cyl(0.021, 0.019, 0.014, 18), FRONT); glass.color('#22437a').at([0.041, 0.01, 0], () => glass.ball(0.006, 0.016, 0.016, 14, 7))
      metal.color(STEEL).at([0.028, -0.022, 0.008], () => metal.cyl(0.0085, 0.0085, 0.01, 12), FRONT); glass.color('#7a2436').at([0.037, -0.022, 0.008], () => glass.ball(0.003, 0.007, 0.007, 10, 5))
    }, [0, 0.5, 0])
  })
  paint.color(GRAPHITE).at([-0.05, 0, 0.215], () => paint.box(0.09, 0.07, 0.04, { bevel: 0.006, mid: true })); for (const x of [-0.07, -0.03]) for (const y of [-0.016, 0.016]) glass.color('#1c2f52').at([x, y, 0.195], () => glass.cyl(0.009, 0.009, 0.004, 10, { mid: true }))
  const a = new Assembly(k)
  a.set('prop-a', propeller(1), SURFACES.paint, 3, true, a.hull); a.set('prop-b', propeller(-1), SURFACES.paint, 3, true, a.hull)
  const blur = a.set('blur', blurDisc(), BLUR, 6, false, a.hull)
  spinRotors(a.hull, 0); for (const n of ['prop-a', 'prop-b', 'blur']) (a.hull.getObjectByName(n) as THREE.InstancedMesh).computeBoundingSphere()
  blur.visible = false; blur.receiveShadow = false
  a.lights([[-0.005, -0.072, 0.29]], 0.013)
  return { root: a.root, camera: { offset: [0.3, 0, 0.12], pitch: -0.75 }, size: [1.1, 1.1, 0.56], centre: [0, 0, 0.26], halo: 0.72 }
}

// ---- the machine a robot body carries ----------------------------------------------------------------------------------

const BUILD: Record<string, (c: string) => Template> = { seeder_ugv: seeder, cropcare_ugv: sprayer, harvester_ugv: harvester, logistics_agv: carrier, scout_uav: drone }
const templates = new Map<string, Template>()
const ALERT = new Set(['fault', 'stranded', 'estop']), WORKING = new Set(['active', 'returning', 'towing', 'towed'])

export interface Machine {
  root: THREE.Group
  /** Parts that turn on their own axis: LiDAR head, header reel and auger. */
  spinners: THREE.Object3D[]
  camera: { offset: V3; pitch: number }
  /** The pick and LiDAR stand-in: about 15% larger than the body. */
  size: V3; centre: V3
  /** Radius that encloses the footprint, for the status ring. */
  halo: number
  animate: (dt: number, speed: number, airborne: boolean, status: string, now: number) => void
}

/** A robot of the given type (an unknown ground type gets the seeder's body). Geometry and materials are shared. */
export function createMachine(type: string): Machine {
  const kind = BUILD[type] ? type : 'seeder_ugv'
  let t = templates.get(kind)
  if (!t) {
    t = BUILD[kind](livery(type)); templates.set(kind, t)
    t.root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.geometry.userData.shared = true })
  }
  const root = t.root.clone(true)
  root.traverse((o) => { o.raycast = noHit })
  const find = <T extends THREE.Object3D = THREE.Mesh>(n: string) => root.getObjectByName(n) as T | undefined
  const hull = find('hull')!, head = find('puck'), reelPart = find('reel'), augerPart = find('auger'), amber = find('amber')!, red = find('red')!, glow = find('glow')!
  const sets = [find<THREE.InstancedMesh>('wheels0'), find<THREE.InstancedMesh>('wheels1')].filter((x) => !!x), lugs = find<THREE.InstancedMesh>('lugs')
  const boomL = find('boom-l'), boomR = find('boom-r'), blur = find('blur'), props = [find('prop-a'), find('prop-b')]
  let dist = 0, drawn = 0, turn = 0, rate = 0, fold = 1, sway = 0
  const setBoom = () => { if (boomL && boomR) { boomL.rotation.z = (-fold * PI) / 2; boomR.rotation.z = (fold * PI) / 2 } }
  setBoom()
  const animate: Machine['animate'] = (dt, speed, airborne, status, now) => {
    const alert = ALERT.has(status), off = status === 'offline', working = WORKING.has(status)
    // lights: the amber beacon double-flashes once a second while the unit works, a fault burns red
    const flash = now % 1000 < 130 || (now % 1000 > 260 && now % 1000 < 390)
    amber.visible = working && flash; red.visible = alert && now % 900 < 560; glow.visible = !off
    if (head && !off) head.rotation.z += dt * 14
    const cut = status === 'active' && speed > 0.02 ? 1 : 0
    if (reelPart && augerPart) { reelPart.rotation.y += dt * cut * (1.4 + speed * 2.4); augerPart.rotation.y += dt * cut * 7 }
    if (blur) {                                          // the drone: rotors spool up and down, the airframe leans into its motion
      const want = airborne ? 46 : 0
      rate += (want - rate) * Math.min(1, dt * (want ? 2.6 : 1.1)); if (!want && rate < 0.4) rate = 0
      const fast = rate > 24
      if (blur.visible !== fast) { blur.visible = fast; for (const p of props) p!.visible = !fast }
      if (rate) { turn = (turn + dt * (fast ? 5 : rate)) % (2 * PI); spinRotors(hull, turn) }
      sway += dt
      const lift = Math.min(1, rate / 40)
      hull.rotation.set(lift * 0.022 * Math.sin(sway * 1.7), lift * (Math.min(0.2, speed * 0.03) + 0.018 * Math.sin(sway * 1.3 + 1)), 0)
      hull.position.z = lift * 0.012 * Math.sin(sway * 2.1)
      return
    }
    if (boomL) { const want = status === 'active' ? 0 : 1; if (fold !== want) { fold += Math.sign(want - fold) * Math.min(Math.abs(want - fold), dt * 0.45); setBoom() } }
    dist += speed * dt
    if (Math.abs(dist - drawn) > 1e-4) {
      drawn = dist
      for (const m of sets) roll(m, dist)
      if (lugs) runTracks(lugs, dist)
      hull.position.z = 0.004 * Math.sin(dist * 5.1) * Math.min(1, speed); hull.rotation.y = 0.004 * Math.sin(dist * 3.3) * Math.min(1, speed)
    }
  }
  return { root, spinners: [head, reelPart, augerPart].filter((x) => !!x), camera: t.camera, size: t.size, centre: t.centre, halo: t.halo, animate }
}
