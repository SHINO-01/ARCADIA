/** What a beam can hit: the invisible stand-in boxes of beds, trees, buildings and robots, kept as plain arrays
 * (the drawn models are far too fine to raycast), and the ground height function. Used by every simulated
 * ranging sensor: `cull` for the sensor's position first, then `cast` as many beams as it sends. */
import * as THREE from 'three'
import { noHit } from './gen/mesh'

/** One mesh of boxes: a 'proxy' box or an instanced set. Its boxes are slots `first` .. `first + count - 1`. */
export interface Solid { mesh: THREE.Mesh; kind: string; first: number; count: number; version: number /* of the instance matrices read; -1 = moves, read it every step */ }
const BOX = 8                                          // numbers per box: centre xyz, cos and sin of the yaw, half size xyz
export const GROUND = -2, NOTHING = -1                 // `slot` after a cast that met the ground, or nothing

export class Solids {
  /** What the last `cast` met: a box slot, GROUND or NOTHING. */
  slot = NOTHING
  private seen: THREE.Object3D[] = []                  // the targets the solids were collected from
  private solids: Solid[] = []
  private all = new Float64Array(0)                    // every box, in the world
  private near = new Float64Array(0)                   // the boxes in range: like `all`, but with the sensor's position in the box's frame for the centre
  private nearSlot = new Int32Array(0)
  private nearCount = 0
  private ox = 0
  private oy = 0
  private oz = 0
  private m4 = new THREE.Matrix4()
  private targets: () => THREE.Object3D[]
  private groundAt: (x: number, y: number) => number

  constructor(targets: () => THREE.Object3D[], groundAt: (x: number, y: number) => number) { this.targets = targets; this.groundAt = groundAt }

  /** List the boxes of the targets: what a raycaster would hit, all of them boxes that only turn about z. */
  private collect(targets: THREE.Object3D[]) {
    this.seen = targets; this.solids = []
    let first = 0
    for (const root of targets) root.traverse((o) => {
      const mesh = o as THREE.InstancedMesh
      if (!mesh.isMesh || mesh.raycast === noHit || !(mesh.geometry instanceof THREE.BoxGeometry)) return
      const kind = kindOf(mesh), count = mesh.isInstancedMesh ? mesh.count : 1
      this.solids.push({ mesh, kind, first, count, version: -1 }); first += count
    })
    this.all = new Float64Array(first * BOX); this.near = new Float64Array(first * BOX); this.nearSlot = new Int32Array(first)
    for (const s of this.solids) this.read(s)
  }

  /** Read the boxes of a mesh from its matrices. */
  private read(s: Solid) {
    const mesh = s.mesh as THREE.InstancedMesh, { width, height, depth } = (mesh.geometry as THREE.BoxGeometry).parameters
    mesh.updateWorldMatrix(true, false)
    for (let i = 0, k = s.first * BOX; i < s.count; i++, k += BOX) {
      if (mesh.isInstancedMesh) { mesh.getMatrixAt(i, this.m4); this.m4.premultiply(mesh.matrixWorld) } else this.m4.copy(mesh.matrixWorld)
      const e = this.m4.elements, sx = Math.hypot(e[0], e[1]), sy = Math.hypot(e[4], e[5]), a = this.all
      a[k] = e[12]; a[k + 1] = e[13]; a[k + 2] = e[14]; a[k + 3] = e[0] / sx; a[k + 4] = e[1] / sx
      a[k + 5] = (width * sx) / 2; a[k + 6] = (height * sy) / 2; a[k + 7] = (depth * e[10]) / 2
    }
    if (s.kind !== 'robot') s.version = mesh.isInstancedMesh ? mesh.instanceMatrix.version : 0
  }

  /** Bring the boxes up to date (robots move, beds grow) and keep those within range of the sensor; `skip` leaves one kind out. */
  cull(x: number, y: number, z: number, range: number, skip?: string) {
    this.ox = x; this.oy = y; this.oz = z
    const targets = this.targets()
    if (targets.length !== this.seen.length || targets.some((t, i) => t !== this.seen[i])) this.collect(targets)
    else for (const s of this.solids) if (s.version < 0 || ((s.mesh as THREE.InstancedMesh).isInstancedMesh && s.version !== (s.mesh as THREE.InstancedMesh).instanceMatrix.version)) this.read(s)
    const { all, near } = this
    let n = 0
    for (const solid of this.solids) {
      if (solid.kind === skip) continue
      for (let slot = solid.first, k = slot * BOX; slot < solid.first + solid.count; slot++, k += BOX) {
        const dx = x - all[k], dy = y - all[k + 1], dz = z - all[k + 2], c = all[k + 3], s = all[k + 4], hx = all[k + 5], hy = all[k + 6], hz = all[k + 7]
        const reach = range + Math.sqrt(hx * hx + hy * hy + hz * hz)
        if (dx * dx + dy * dy + dz * dz > reach * reach) continue
        const j = n * BOX
        near[j] = dx * c + dy * s; near[j + 1] = dy * c - dx * s; near[j + 2] = dz; near[j + 3] = c; near[j + 4] = s; near[j + 5] = hx; near[j + 6] = hy; near[j + 7] = hz
        this.nearSlot[n++] = slot
      }
    }
    this.nearCount = n
  }

  /** Send a beam (a unit direction) from the culled position: the distance to what it meets first within `range`, or -1. */
  cast(dx: number, dy: number, dz: number, range: number, withGround = true): number {
    const near = this.near, end = this.nearCount * BOX, iz = 1 / (dz || 1e-12)   // never 1 / 0: a beam along a face would give Infinity - Infinity
    let best = range, slot = NOTHING
    for (let k = 0; k < end; k += BOX) {               // slab test in the frame of each box; a beam that starts inside one passes out of it
      const c = near[k + 3], s = near[k + 4]
      const ix = 1 / (dx * c + dy * s || 1e-12), px = -near[k] * ix, rx = Math.abs(near[k + 5] * ix)
      let t0 = px - rx, t1 = px + rx
      if (t0 > best || t1 < 0) continue
      const iy = 1 / (dy * c - dx * s || 1e-12), py = -near[k + 1] * iy, ry = Math.abs(near[k + 6] * iy)
      if (py - ry > t0) t0 = py - ry
      if (py + ry < t1) t1 = py + ry
      if (t0 > t1) continue
      const pz = -near[k + 2] * iz, rz = Math.abs(near[k + 7] * iz)
      if (pz - rz > t0) t0 = pz - rz
      if (pz + rz < t1) t1 = pz + rz
      if (t0 <= t1 && t0 >= 0 && t0 < best) { best = t0; slot = this.nearSlot[k / BOX] }
    }
    if (withGround && dz < -1e-4) {                    // the ground: analytic (the terrain mesh is too heavy to raycast per beam)
      const { ox, oy, oz } = this
      let a = 0, fa = oz - this.groundAt(ox, oy), t = -fa / dz, off = Infinity       // height over the ground along the beam, followed to zero (secant)
      for (let k = 0; k < 6 && t > 0 && t < 4 * range; k++) {
        off = oz + dz * t - this.groundAt(ox + dx * t, oy + dy * t)
        if (Math.abs(off) < 0.01 || off === fa) break
        const next = t - (off * (t - a)) / (off - fa)
        a = t; fa = off; t = next
      }
      if (t > 0 && Math.abs(off) < 0.05 && (slot < 0 ? t <= range : t < best)) { best = t; slot = GROUND }
    }
    this.slot = slot
    return slot === NOTHING ? -1 : best
  }

  /** The mesh a slot belongs to. */
  solidAt(slot: number): Solid {
    let i = this.solids.length - 1
    while (this.solids[i].first > slot) i--
    return this.solids[i]
  }

  /** Visit the boxes in range: slot, centre and half size. */
  eachNear(visit: (slot: number, x: number, y: number, z: number, hx: number, hy: number, hz: number) => void) {
    for (let i = 0; i < this.nearCount; i++) { const k = this.nearSlot[i] * BOX, a = this.all; visit(this.nearSlot[i], a[k], a[k + 1], a[k + 2], a[k + 5], a[k + 6], a[k + 7]) }
  }
}

/** A robot's own scan (robot frame): is it one flat ring, and how far to lift it. A flat ring looks level, over the ground, so all
 * it meets stands up; a driver that leaves the points in the sensor's own frame has it at height 0: it goes where a mast is. */
export function flatRing(xyz: number[]): { flat: boolean; lift: number } {
  let lo = Infinity, hi = -Infinity
  for (let i = 2; i < xyz.length; i += 3) { lo = Math.min(lo, xyz[i]); hi = Math.max(hi, xyz[i]) }
  const flat = hi - lo < 0.05
  return { flat, lift: flat && Math.abs(lo) < 0.05 ? 0.6 : 0 }
}

function kindOf(o: THREE.Object3D): string {
  let cur: THREE.Object3D | null = o
  while (cur) {
    if (cur.userData.robotId) return 'robot'
    if (cur.userData.kind) return cur.userData.kind as string
    if (cur.name === 'beds') return 'bed'
    if (cur.name.startsWith('tracks') || cur.name === 'terrain') return 'ground'
    cur = cur.parent
  }
  return 'yard'
}

/** The robot an object belongs to (the group that carries its id). */
export function robotRoot(o: THREE.Object3D): THREE.Object3D {
  let cur: THREE.Object3D | null = o
  while (cur && !cur.userData.robotId) cur = cur.parent
  return cur ?? o
}
