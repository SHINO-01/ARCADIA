/** The generator toolkit of the 3D twin: every model (crops, trees, buildings, robots) is built in code
 * from these primitives. No model files, no image files.
 *
 * Conventions: metres, z up, robots and buildings face +x, models rest on z = 0. A `Mesher` collects
 * triangles with smooth or flat normals, a colour and a wind flexibility (`sway`, 0 = rigid, 1 = a leaf
 * tip) per vertex, under a transform stack. A `Kit` is a set of Meshers, one per material, so a detailed
 * object still costs only a handful of draw calls. */
import * as THREE from 'three'

export type RGB = THREE.ColorRepresentation
export type V3 = readonly [number, number, number]
type Num = number | ((t: number) => number)
const at = (n: Num, t: number) => (typeof n === 'function' ? n(t) : n)

/** Deterministic noise in [-1, 1] from two numbers: for per-instance jitter. */
export function hash2(x: number, y: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return (s - Math.floor(s)) * 2 - 1
}

/** A seeded random generator (mulberry32): the same seed always grows the same plant. */
export function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return { next, range: (lo: number, hi: number) => lo + (hi - lo) * next(), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] }
}
export type Rng = ReturnType<typeof rng>

const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _n = new THREE.Vector3(), _m = new THREE.Matrix4(), _c = new THREE.Color()

export class Mesher {
  private pos: number[] = []
  private nor: number[] = []
  private col: number[] = []
  private swy: number[] = []
  private idx: number[] = []
  private stack: THREE.Matrix4[] = []
  private m = new THREE.Matrix4()
  private nm = new THREE.Matrix3()
  private flip = false
  private rgb: [number, number, number] = [1, 1, 1]
  private flex = 0

  get tris() { return this.idx.length / 3 }

  // ---- state: colour, wind flexibility and the transform stack
  color(c: RGB, shade = 1) { _c.set(c).multiplyScalar(shade); this.rgb = [_c.r, _c.g, _c.b]; return this }
  sway(v: number) { this.flex = v; return this }
  /** Run `fn` in a local frame: translated, then rotated about z, y, x (radians), then scaled. */
  at(p: V3, fn: () => void, rot: V3 = [0, 0, 0], scale: number | V3 = 1) {
    this.stack.push(this.m.clone())
    const s = typeof scale === 'number' ? [scale, scale, scale] as const : scale
    _m.compose(new THREE.Vector3(...p), new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'ZYX')), new THREE.Vector3(...s))
    this.m.multiply(_m); this.refresh()
    fn()
    this.m = this.stack.pop()!; this.refresh()
    return this
  }
  private refresh() { this.nm.getNormalMatrix(this.m); this.flip = this.m.determinant() < 0 }

  // ---- raw geometry
  vert(p: V3, n: V3, c: readonly [number, number, number] = this.rgb, sway = this.flex): number {
    _a.set(p[0], p[1], p[2]).applyMatrix4(this.m); _n.set(n[0], n[1], n[2]).applyMatrix3(this.nm).normalize()
    this.pos.push(_a.x, _a.y, _a.z); this.nor.push(_n.x, _n.y, _n.z); this.col.push(c[0], c[1], c[2]); this.swy.push(sway)
    return this.pos.length / 3 - 1
  }
  tri(a: number, b: number, c: number) { if (this.flip) this.idx.push(a, c, b); else this.idx.push(a, b, c); return this }
  /** A flat polygon (convex, counter-clockwise seen from outside). */
  face(pts: readonly V3[]) {
    _a.set(...pts[0]); const u = new THREE.Vector3(...pts[1]).sub(_a), v = new THREE.Vector3(...pts[2]).sub(_a)
    const n = u.cross(v).normalize(), nv: V3 = [n.x, n.y, n.z]
    const i = pts.map((p) => this.vert(p, nv))
    for (let k = 1; k + 1 < i.length; k++) this.tri(i[0], i[k], i[k + 1])
    return this
  }

  // ---- solids
  /** A box centred on x and y, standing on z = 0 (or centred with `mid`), with chamfered edges of `bevel` metres. */
  box(w: number, d: number, h: number, o: { bevel?: number; mid?: boolean } = {}) {
    const b = Math.min(o.bevel ?? 0, w / 2.01, d / 2.01, h / 2.01), z0 = o.mid ? -h / 2 : 0, x = w / 2, y = d / 2, z1 = z0 + h
    if (b <= 0) {
      this.face([[-x, -y, z1], [x, -y, z1], [x, y, z1], [-x, y, z1]]).face([[-x, y, z0], [x, y, z0], [x, -y, z0], [-x, -y, z0]])
      this.face([[x, -y, z0], [x, y, z0], [x, y, z1], [x, -y, z1]]).face([[-x, y, z0], [-x, -y, z0], [-x, -y, z1], [-x, y, z1]])
      return this.face([[x, y, z0], [-x, y, z0], [-x, y, z1], [x, y, z1]]).face([[-x, -y, z0], [x, -y, z0], [x, -y, z1], [-x, -y, z1]])
    }
    // six faces, twelve chamfers, eight corners: the chamfers catch the light and make edges read as machined
    const X = x - b, Y = y - b, A = z0 + b, B = z1 - b
    this.face([[-X, -Y, z1], [X, -Y, z1], [X, Y, z1], [-X, Y, z1]]).face([[-X, Y, z0], [X, Y, z0], [X, -Y, z0], [-X, -Y, z0]])
    this.face([[x, -Y, A], [x, Y, A], [x, Y, B], [x, -Y, B]]).face([[-x, Y, A], [-x, -Y, A], [-x, -Y, B], [-x, Y, B]])
    this.face([[X, y, A], [-X, y, A], [-X, y, B], [X, y, B]]).face([[-X, -y, A], [X, -y, A], [X, -y, B], [-X, -y, B]])
    this.face([[X, -Y, z1], [x, -Y, B], [x, Y, B], [X, Y, z1]]).face([[-X, Y, z1], [-x, Y, B], [-x, -Y, B], [-X, -Y, z1]])
    this.face([[X, Y, z1], [X, y, B], [-X, y, B], [-X, Y, z1]]).face([[-X, -Y, z1], [-X, -y, B], [X, -y, B], [X, -Y, z1]])
    this.face([[x, -Y, A], [X, -Y, z0], [X, Y, z0], [x, Y, A]]).face([[-x, Y, A], [-X, Y, z0], [-X, -Y, z0], [-x, -Y, A]])
    this.face([[X, y, A], [X, Y, z0], [-X, Y, z0], [-X, y, A]]).face([[-X, -y, A], [-X, -Y, z0], [X, -Y, z0], [X, -y, A]])
    this.face([[X, -y, A], [x, -Y, A], [x, -Y, B], [X, -y, B]]).face([[x, Y, A], [X, y, A], [X, y, B], [x, Y, B]])
    this.face([[-X, y, A], [-x, Y, A], [-x, Y, B], [-X, y, B]]).face([[-x, -Y, A], [-X, -y, A], [-X, -y, B], [-x, -Y, B]])
    for (const sx of [1, -1]) for (const sy of [1, -1]) for (const top of [1, 0]) {
      const p: V3[] = [[sx * x, sy * Y, top ? B : A], [sx * X, sy * y, top ? B : A], [sx * X, sy * Y, top ? z1 : z0]]
      this.face(sx * sy * (top ? 1 : -1) > 0 ? p : [p[0], p[2], p[1]])
    }
    return this
  }
  /** A surface of revolution about z from [radius, z] points, bottom to top; smooth, or split at `sharp` points. */
  lathe(profile: readonly (readonly [number, number])[], seg = 16, o: { sharp?: boolean; arc?: number } = {}) {
    const arc = o.arc ?? Math.PI * 2
    const slope = (i: number): [number, number] => { const [r0, z0] = profile[i], [r1, z1] = profile[i + 1]; const l = Math.hypot(r1 - r0, z1 - z0) || 1; return [(z1 - z0) / l, -(r1 - r0) / l] }
    const ring = (i: number, n: [number, number]) => { const out: number[] = []; const [r, z] = profile[i]; for (let k = 0; k <= seg; k++) { const a = (k / seg) * arc, c = Math.cos(a), s = Math.sin(a); out.push(this.vert([r * c, r * s, z], [n[0] * c, n[0] * s, n[1]])) } return out }
    let prev: number[] | null = null
    for (let i = 0; i + 1 < profile.length; i++) {
      const here = slope(i), before = i > 0 ? slope(i - 1) : here, after = i + 2 < profile.length ? slope(i + 1) : here
      const lo = o.sharp || !prev ? ring(i, o.sharp ? here : [(here[0] + before[0]) / 2, (here[1] + before[1]) / 2]) : prev
      const hi = ring(i + 1, o.sharp ? here : [(here[0] + after[0]) / 2, (here[1] + after[1]) / 2])
      for (let k = 0; k < seg; k++) { this.tri(lo[k], lo[k + 1], hi[k + 1]); this.tri(lo[k], hi[k + 1], hi[k]) }
      prev = hi
    }
    return this
  }
  /** A cylinder or cone standing on z = 0 (or centred with `mid`), capped, with an optional chamfer. */
  cyl(r0: number, r1: number, h: number, seg = 16, o: { mid?: boolean; bevel?: number } = {}) {
    const z = o.mid ? -h / 2 : 0, b = Math.min(o.bevel ?? 0, h / 2.1, Math.max(r0, r1) / 2)
    const p: [number, number][] = b > 0 ? [[0, z], [r0 - b, z], [r0, z + b], [r1, z + h - b], [r1 - b, z + h], [0, z + h]] : [[0, z], [r0, z], [r1, z + h], [0, z + h]]
    return this.lathe(p.filter((q, i) => i === 0 || q[0] !== p[i - 1][0] || q[1] !== p[i - 1][1]), seg, { sharp: true })
  }
  /** An ellipsoid centred on the origin. `bump(direction)` displaces the radius (foliage, rocks, sacks). */
  ball(rx: number, ry = rx, rz = rx, seg = 12, rings = 8, bump?: (x: number, y: number, z: number) => number) {
    const id: number[][] = []
    for (let j = 0; j <= rings; j++) {
      const row: number[] = [], t = (j / rings) * Math.PI
      for (let k = 0; k <= seg; k++) {
        const a = ((k % seg) / seg) * Math.PI * 2, x = Math.sin(t) * Math.cos(a), y = Math.sin(t) * Math.sin(a), z = -Math.cos(t), r = 1 + (bump ? bump(x, y, z) : 0)
        row.push(this.vert([x * rx * r, y * ry * r, z * rz * r], [x / rx, y / ry, z / rz]))
      }
      id.push(row)
    }
    for (let j = 0; j < rings; j++) for (let k = 0; k < seg; k++) { if (j > 0) this.tri(id[j][k], id[j][k + 1], id[j + 1][k + 1]); if (j < rings - 1) this.tri(id[j][k], id[j + 1][k + 1], id[j + 1][k]) }
    return this
  }
  /** A round tube along a polyline: stems, branches, pipes, cables, frames. `radius` and `sway` may vary with t in 0..1. */
  tube(path: readonly V3[], radius: Num, seg = 6, o: { cap?: boolean; sway?: Num } = {}) {
    const P = path.map((p) => new THREE.Vector3(...p)), n = P.length, u = new THREE.Vector3(), v = new THREE.Vector3(), t = new THREE.Vector3(), prevT = new THREE.Vector3()
    let last: number[] | null = null
    for (let i = 0; i < n; i++) {
      t.copy(P[Math.min(n - 1, i + 1)]).sub(P[Math.max(0, i - 1)]).normalize()
      if (i === 0) { u.set(0, 0, 1); if (Math.abs(t.z) > 0.9) u.set(1, 0, 0); u.addScaledVector(t, -u.dot(t)).normalize() }
      else { _b.crossVectors(prevT, t); const s = _b.length(); if (s > 1e-6) u.applyAxisAngle(_b.divideScalar(s), Math.asin(Math.min(1, s))); u.addScaledVector(t, -u.dot(t)).normalize() }
      prevT.copy(t); v.crossVectors(t, u)
      const f = i / (n - 1), r = at(radius, f), sw = o.sway === undefined ? this.flex : at(o.sway, f), ring: number[] = []
      for (let k = 0; k <= seg; k++) { const a = (k / seg) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a), nx = u.x * c + v.x * s, ny = u.y * c + v.y * s, nz = u.z * c + v.z * s; ring.push(this.vert([P[i].x + nx * r, P[i].y + ny * r, P[i].z + nz * r], [nx, ny, nz], this.rgb, sw)) }
      if (last) for (let k = 0; k < seg; k++) { this.tri(last[k], last[k + 1], ring[k + 1]); this.tri(last[k], ring[k + 1], ring[k]) }
      if ((o.cap ?? true) && (i === 0 || i === n - 1) && r > 1e-4) {
        const e: V3 = i === 0 ? [-t.x, -t.y, -t.z] : [t.x, t.y, t.z], c0 = this.vert([P[i].x, P[i].y, P[i].z], e, this.rgb, sw)
        const cap = ring.map((_, k) => { const a = (k / seg) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a); return this.vert([P[i].x + (u.x * c + v.x * s) * r, P[i].y + (u.y * c + v.y * s) * r, P[i].z + (u.z * c + v.z * s) * r], e, this.rgb, sw) })
        for (let k = 0; k < seg; k++) if (i === 0) this.tri(c0, cap[k + 1], cap[k]); else this.tri(c0, cap[k], cap[k + 1])
      }
      last = ring
    }
    return this
  }
  /** A leaf: a strip along a midrib path, `width(t)` wide across `side`, folded along the midrib by `fold`
   * (0 flat, 1 a steep V). One-sided triangles: draw it with a double-sided plant material. The normals lean
   * upwards (`lift`), which lights foliage softly instead of as paper. `tip` tints towards the end. */
  leaf(path: readonly V3[], width: (t: number) => number, side: V3, o: { fold?: number; lift?: number; tip?: RGB; sway?: Num; flat?: boolean } = {}) {
    const n = path.length, S = new THREE.Vector3(...side).normalize(), T = new THREE.Vector3(), N = new THREE.Vector3(), base = this.rgb
    const tip: [number, number, number] = o.tip === undefined ? base : (_c.set(o.tip), [_c.r, _c.g, _c.b])
    const lift = o.lift ?? 0.6, fold = o.fold ?? 0.25
    let last: number[] | null = null
    for (let i = 0; i < n; i++) {
      const p = path[i], q0 = path[Math.max(0, i - 1)], q1 = path[Math.min(n - 1, i + 1)], t = i / (n - 1), w = width(t) / 2
      T.set(q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]).normalize(); N.crossVectors(T, S).normalize(); if (N.z < 0) N.negate()
      const c: [number, number, number] = [base[0] + (tip[0] - base[0]) * t, base[1] + (tip[1] - base[1]) * t, base[2] + (tip[2] - base[2]) * t]
      const sw = o.sway === undefined ? this.flex : at(o.sway, t), up = fold * w
      const nm = (k: number): V3 => [N.x + S.x * k * fold, N.y + S.y * k * fold, N.z + S.z * k * fold + lift]
      const L: V3 = [p[0] + S.x * w + N.x * up, p[1] + S.y * w + N.y * up, p[2] + S.z * w + N.z * up], R: V3 = [p[0] - S.x * w + N.x * up, p[1] - S.y * w + N.y * up, p[2] - S.z * w + N.z * up]
      let row: number[]
      if (w < 1e-4) row = [this.vert(p, nm(0), c, sw)]
      else if (o.flat) row = [this.vert(L, nm(0), c, sw), this.vert(R, nm(0), c, sw)]
      else row = [this.vert(L, nm(-1), c, sw), this.vert(p, nm(0), [c[0] * 1.08, c[1] * 1.08, c[2] * 1.02], sw), this.vert(R, nm(1), c, sw)]
      if (last) {
        const a = last, b = row
        if (a.length === b.length) for (let k = 0; k + 1 < a.length; k++) { this.tri(a[k], a[k + 1], b[k + 1]); this.tri(a[k], b[k + 1], b[k]) }
        else if (b.length === 1) for (let k = 0; k + 1 < a.length; k++) this.tri(a[k], a[k + 1], b[0])
        else if (a.length === 1) for (let k = 0; k + 1 < b.length; k++) this.tri(a[0], b[k + 1], b[k])
      }
      last = row
    }
    return this
  }
  /** Extrude a convex or concave outline (x, y; counter-clockwise) from z = 0 to `h`. */
  prism(outline: readonly (readonly [number, number])[], h: number) {
    const pts = outline.map((p) => new THREE.Vector2(p[0], p[1]))
    const o = THREE.ShapeUtils.isClockWise(pts) ? pts.reverse() : pts
    const top = o.map((p) => this.vert([p.x, p.y, h], [0, 0, 1])), bot = o.map((p) => this.vert([p.x, p.y, 0], [0, 0, -1]))
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(o, [])) { this.tri(top[a], top[b], top[c]); this.tri(bot[a], bot[c], bot[b]) }
    for (let i = 0; i < o.length; i++) { const a = o[i], b = o[(i + 1) % o.length]; this.face([[a.x, a.y, 0], [b.x, b.y, 0], [b.x, b.y, h], [a.x, a.y, h]]) }
    return this
  }
  /** Copy another mesher's triangles in under the current transform. */
  add(o: Mesher) {
    const base = this.pos.length / 3
    for (let i = 0; i < o.pos.length; i += 3) this.vert([o.pos[i], o.pos[i + 1], o.pos[i + 2]], [o.nor[i], o.nor[i + 1], o.nor[i + 2]], [o.col[i], o.col[i + 1], o.col[i + 2]], o.swy[i / 3])
    for (let i = 0; i < o.idx.length; i += 3) this.tri(base + o.idx[i], base + o.idx[i + 1], base + o.idx[i + 2])
    return this
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3))
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3))
    g.setAttribute('sway', new THREE.Float32BufferAttribute(this.swy, 1))
    g.setIndex(this.idx)
    g.computeBoundingBox(); g.computeBoundingSphere()
    return g
  }
}

/** One Mesher per named material; `build` returns a group with one mesh per material that was used. */
export class Kit<K extends string> {
  private parts = new Map<K, Mesher>()
  on(k: K): Mesher { let m = this.parts.get(k); if (!m) { m = new Mesher(); this.parts.set(k, m) } return m }
  /** Run `fn` with every material's transform moved to the same local frame. */
  at(p: V3, fn: () => void, rot: V3 = [0, 0, 0], scale: number | V3 = 1, keys: readonly K[] = [...this.parts.keys()]) {
    const nest = (i: number): void => { if (i === keys.length) fn(); else this.on(keys[i]).at(p, () => nest(i + 1), rot, scale) }
    nest(0)
    return this
  }
  get tris() { let n = 0; for (const m of this.parts.values()) n += m.tris; return n }
  build(materials: Record<K, THREE.Material>, o: { shadow?: boolean } = {}): THREE.Group {
    const g = new THREE.Group()
    for (const [k, m] of this.parts) {
      if (!m.tris) continue
      const mesh = new THREE.Mesh(m.build(), materials[k])
      mesh.castShadow = mesh.receiveShadow = o.shadow ?? true
      mesh.raycast = noHit          // picking and the LiDAR use proxy boxes, never the detailed mesh
      g.add(mesh)
    }
    return g
  }
}

export const noHit = () => {}

/** An invisible box that stands in for a detailed model when something is picked or scanned by the LiDAR. */
export function proxyBox(size: V3, centre: V3, kind: string, label?: string): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshBasicMaterial())
  m.position.set(...centre); m.visible = false        // never drawn; a raycaster still hits it
  m.name = 'proxy'; m.userData.kind = kind
  if (label) m.userData.label = label
  return m
}
