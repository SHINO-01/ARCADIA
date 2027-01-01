/** Simulated LiDAR for the POV viewport: a sweep of rays from the robot (ground rings for rovers, a
 * downward scan for the drone), rendered as distance-coloured points in the 3D scene, detection
 * boxes around what the beam hits, and a bird's-eye panel drawn on a 2D canvas. The sweep is spread
 * over several frames, and the rays are tested against plain arrays of boxes (the invisible stand-ins of
 * beds, trees, buildings and robots), so a frame's share costs well under a millisecond. */
import * as THREE from 'three'
import { noHit } from './gen/mesh'

export interface LidarSpec { range: number; rings: number[]; azimuths: number; raysPerFrame: number; aerial: boolean }
export const LIDAR_UGV: LidarSpec = { range: 40, rings: [-0.21, -0.1, -0.03, 0.04], azimuths: 96, raysPerFrame: 64, aerial: false }   // 4 channels, 360 deg
export const LIDAR_UAV: LidarSpec = { range: 90, rings: [], azimuths: 0, raysPerFrame: 72, aerial: true }                          // 24 x 18 downward grid
const UAV_GRID = { cols: 20, rows: 14, fovX: 1.25, fovY: 0.95 }

export interface Detection { kind: string; label: string; box: THREE.Box3; dist: number }
export interface LidarHit { x: number; y: number; z: number; d: number; kind: string; object: THREE.Object3D | null; instance?: number }
/** What a bed section is, for the labels: id, crop and stage. */
export type SectionInfo = (instance: number) => { id: string; label: string; box: THREE.Box3 } | null

const KIND_COLOUR: Record<string, string> = { building: '#f0a05a', tree: '#7ce38b', robot: '#5cc8ff', bed: '#e2b44a', yard: '#c7a4ff' }
/** One mesh of boxes: a 'proxy' box or an instanced set. Its boxes are slots `first` .. `first + count - 1`. */
interface Solid { mesh: THREE.Mesh; kind: string; first: number; count: number; version: number /* of the instance matrices read; -1 = moves, read it every step */ }
const BOX = 8                                          // numbers per box: centre xyz, cos and sin of the yaw, half size xyz
const MAX_BOXES = 8, MAX_LABELS = 3, MAX_BEV_LABELS = 4

export class Lidar {
  readonly points: THREE.Points
  readonly boxes = new THREE.Group()
  private positions: Float32Array
  private colours: Float32Array
  private count = 0
  private cursor = 0
  private hits: LidarHit[] = []                        // the finished scan: the first `count` entries (both lists are reused, sweep after sweep)
  private sweep: LidarHit[] = []                       // the scan being made: the first `found` entries
  private found = 0
  private seen: THREE.Object3D[] = []                  // the targets the solids were collected from
  private solids: Solid[] = []
  private all = new Float64Array(0)                    // every box, in the world
  private near = new Float64Array(0)                   // the boxes in range: like `all`, but with the sensor's position in the box's frame for the centre
  private nearSlot = new Int32Array(0)
  private nearCount = 0
  private detections: Detection[] = []
  private readonly total: number
  private readonly dirs: THREE.Vector3[] = []
  private boxPool: THREE.LineSegments[] = []
  private labelPool: THREE.Sprite[] = []
  readonly labels = new THREE.Group()
  private m4 = new THREE.Matrix4()
  private col = new THREE.Color()

  readonly spec: LidarSpec
  private targets: () => THREE.Object3D[]
  private groundAt: (x: number, y: number) => number
  private sectionInfo: SectionInfo

  constructor(spec: LidarSpec, targets: () => THREE.Object3D[], groundAt: (x: number, y: number) => number, sectionInfo: SectionInfo) {
    this.spec = spec; this.targets = targets; this.groundAt = groundAt; this.sectionInfo = sectionInfo
    // ray directions in the robot frame (x forward, y left, z up)
    if (spec.aerial) {
      for (let r = 0; r < UAV_GRID.rows; r++) for (let c = 0; c < UAV_GRID.cols; c++) {
        const jx = (Math.sin(r * 12.9898 + c * 78.233) * 43758.5453) % 1, jy = (Math.sin(c * 39.346 + r * 11.135) * 24634.6345) % 1   // fixed jitter per cell
        const ax = ((c + 0.4 * jx) / (UAV_GRID.cols - 1) - 0.5) * UAV_GRID.fovX, ay = ((r + 0.4 * jy) / (UAV_GRID.rows - 1) - 0.5) * UAV_GRID.fovY
        this.dirs.push(new THREE.Vector3(Math.sin(ax) * 0.7 + 0.25, Math.sin(ay), -Math.cos(ax) * Math.cos(ay)).normalize())
      }
    } else {
      for (const el of spec.rings) for (let i = 0; i < spec.azimuths; i++) {
        const az = (i / spec.azimuths) * Math.PI * 2
        this.dirs.push(new THREE.Vector3(Math.cos(az) * Math.cos(el), Math.sin(az) * Math.cos(el), Math.sin(el)))
      }
    }
    this.total = this.dirs.length
    this.positions = new Float32Array(this.total * 3)
    this.colours = new Float32Array(this.total * 3)
    const geom = new THREE.BufferGeometry()
    geom.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))
    geom.setAttribute('color', new THREE.BufferAttribute(this.colours, 3))
    geom.setDrawRange(0, 0)
    this.points = new THREE.Points(geom, new THREE.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.8, depthWrite: false }))   // 3 px dots at any range
    this.points.frustumCulled = false
    this.points.renderOrder = 5
  }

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

  /** Bring the boxes up to date (robots move, beds grow) and keep those within range of the sensor. */
  private cull(x: number, y: number, z: number) {
    const targets = this.targets()
    if (targets.length !== this.seen.length || targets.some((t, i) => t !== this.seen[i])) this.collect(targets)
    else for (const s of this.solids) if (s.version < 0 || ((s.mesh as THREE.InstancedMesh).isInstancedMesh && s.version !== (s.mesh as THREE.InstancedMesh).instanceMatrix.version)) this.read(s)
    const { all, near } = this
    let n = 0
    for (let k = 0; k < all.length; k += BOX) {
      const dx = x - all[k], dy = y - all[k + 1], dz = z - all[k + 2], c = all[k + 3], s = all[k + 4], hx = all[k + 5], hy = all[k + 6], hz = all[k + 7]
      const reach = this.spec.range + Math.sqrt(hx * hx + hy * hy + hz * hz)
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue
      const j = n * BOX
      near[j] = dx * c + dy * s; near[j + 1] = dy * c - dx * s; near[j + 2] = dz; near[j + 3] = c; near[j + 4] = s; near[j + 5] = hx; near[j + 6] = hy; near[j + 7] = hz
      this.nearSlot[n++] = k / BOX
    }
    this.nearCount = n
  }

  /** Advance the sweep from the robot pose; returns true when a full scan completed this frame. */
  step(pose: { x: number; y: number; z: number; heading: number }): boolean {
    const ch = Math.cos(pose.heading), sh = Math.sin(pose.heading), range = this.spec.range
    const ox = pose.x, oy = pose.y, oz = pose.z + (this.spec.aerial ? 0 : 0.6), drop = this.groundAt(ox, oy) - oz
    this.cull(ox, oy, oz)
    const near = this.near, end = this.nearCount * BOX
    let completed = false
    for (let n = 0; n < this.spec.raysPerFrame; n++) {
      const d = this.dirs[this.cursor], dx = d.x * ch - d.y * sh, dy = d.x * sh + d.y * ch, dz = d.z, iz = 1 / (dz || 1e-12)   // never 1 / 0: a beam along a face would give Infinity - Infinity
      let best = range, slot = -1, ground = false
      for (let k = 0; k < end; k += BOX) {             // slab test in the frame of each box; a beam that starts inside one passes out of it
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
      // the ground: analytic (the terrain mesh is too heavy to raycast per ray)
      if (dz < -1e-4) {
        let t = drop / dz
        for (let k = 0; k < 2 && t > 0; k++) t = (this.groundAt(ox + dx * t, oy + dy * t) - oz) / dz
        if (t > 0 && (slot < 0 ? t <= range : t < best)) { best = t; ground = true }
      }
      if (ground || slot >= 0) {
        const h = this.sweep[this.found++] ??= { x: 0, y: 0, z: 0, d: 0, kind: 'ground', object: null }
        h.x = ox + dx * best; h.y = oy + dy * best; h.z = oz + dz * best; h.d = best
        const s = ground ? null : this.solidAt(slot)
        h.kind = s ? s.kind : 'ground'; h.object = s ? s.mesh : null
        h.instance = s && (s.mesh as THREE.InstancedMesh).isInstancedMesh ? slot - s.first : undefined
      }
      this.cursor++
      if (this.cursor >= this.total) {
        const done = this.sweep; this.sweep = this.hits; this.hits = done
        this.count = this.found; this.found = this.cursor = 0; completed = true; this.commit()
      }
    }
    return completed
  }

  private solidAt(slot: number): Solid {
    let i = this.solids.length - 1
    while (this.solids[i].first > slot) i--
    return this.solids[i]
  }

  private commit() {
    this.boxes.visible = this.labels.visible = true
    for (let i = 0; i < this.count; i++) {
      const h = this.hits[i]
      this.positions[i * 3] = h.x; this.positions[i * 3 + 1] = h.y; this.positions[i * 3 + 2] = h.z + 0.04
      const t = Math.min(1, h.d / this.spec.range)
      // one calm ramp by distance (near: cyan, far: deep blue); only things that are not ground or crop keep a kind colour
      if (h.kind === 'ground' || h.kind === 'bed') this.col.setHSL(0.52 + 0.1 * t, 0.75, 0.62 - 0.3 * t)
      else this.col.set(KIND_COLOUR[h.kind] ?? '#ffffff')
      this.colours[i * 3] = this.col.r; this.colours[i * 3 + 1] = this.col.g; this.colours[i * 3 + 2] = this.col.b
    }
    const g = this.points.geometry
    g.attributes.position.needsUpdate = true
    g.attributes.color.needsUpdate = true
    g.setDrawRange(0, this.count)
    // detections: one box per thing the beam touched - each bed section, each tree, each building or yard site, each robot
    const seen = new Map<string, Detection>()
    for (let i = 0; i < this.count; i++) {
      const h = this.hits[i]
      if (!h.object || h.kind === 'ground') continue
      let key: string, make: () => Detection | null
      if (h.kind === 'bed') {
        const sectionOf = h.object.userData.sectionOf as ((i: number) => number | undefined) | undefined
        const idx = h.instance === undefined ? undefined : sectionOf ? sectionOf(h.instance) : h.instance
        const info = idx === undefined ? null : this.sectionInfo(idx)
        if (!info) continue
        key = `bed:${info.id}`; make = () => ({ kind: 'bed', label: info.label, box: info.box, dist: h.d })
      } else {
        const root = h.kind === 'robot' ? robotRoot(h.object) : labelledRoot(h.object)
        const inst = (root as THREE.InstancedMesh).isInstancedMesh && h.instance !== undefined ? h.instance : undefined
        key = `${h.kind}:${root.id}${inst !== undefined ? `:${inst}` : ''}`
        const label = inst !== undefined && root.userData.instanceLabel ? (root.userData.instanceLabel as (i: number) => string)(inst)
          : (root.userData.label as string) ?? (root.userData.robotId ? `robot ${root.userData.robotId}` : h.kind)
        make = () => ({ kind: h.kind, label, box: inst !== undefined && root.userData.instanceBox ? (root.userData.instanceBox as (i: number) => THREE.Box3)(inst) : proxyBounds(root), dist: h.d })
      }
      const det = seen.get(key)
      if (det) det.dist = Math.min(det.dist, h.d)
      else { const d = make(); if (d) seen.set(key, d) }
    }
    this.detections = [...seen.values()].sort((a, b) => a.dist - b.dist).slice(0, 40)
    const boxed = this.detections.slice(0, MAX_BOXES)
    while (this.boxPool.length < boxed.length) {
      const seg = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55 }))
      seg.frustumCulled = false
      this.boxPool.push(seg); this.boxes.add(seg)
    }
    this.boxPool.forEach((seg, i) => {
      const det = boxed[i]
      seg.visible = !!det
      if (!det) return
      seg.geometry.dispose()
      seg.geometry = boxEdges(det.box)
      ;(seg.material as THREE.LineBasicMaterial).color.set(KIND_COLOUR[det.kind] ?? '#ffffff')
    })
    // labels on the nearest detections
    const labelled = this.detections.slice(0, MAX_LABELS)
    while (this.labelPool.length < labelled.length) { const s = makeLabel(); this.labelPool.push(s); this.labels.add(s) }
    this.labelPool.forEach((sprite, i) => {
      const det = labelled[i]
      sprite.visible = !!det
      if (!det) return
      setLabel(sprite, det.label, KIND_COLOUR[det.kind] ?? '#ffffff')
      const c = det.box.getCenter(new THREE.Vector3())
      sprite.position.set(c.x, c.y, det.box.max.z + 0.9)
      sprite.scale.set(0.034 * det.label.length + 0.3, 0.34, 1)
      ;(sprite.material as THREE.SpriteMaterial).opacity = det.dist > 18 ? 0.35 : 0.9
    })
  }

  /** Bird's-eye panel: the scan around the robot, heading up, with detection boxes and range rings. */
  drawBev(ctx: CanvasRenderingContext2D, pose: { x: number; y: number; z: number; heading: number }, size: number) {
    const r = this.spec.aerial ? Math.max(12, 2.2 * Math.max(3, pose.z - this.groundAt(pose.x, pose.y)) * Math.tan(UAV_GRID.fovX / 2)) : this.spec.range
    const s = (size / 2 - 6) / r
    ctx.clearRect(0, 0, size, size)
    ctx.fillStyle = 'rgba(8,14,11,0.85)'; ctx.fillRect(0, 0, size, size)
    ctx.strokeStyle = 'rgba(114,133,122,0.45)'; ctx.lineWidth = 1
    for (const f of [0.5, 1]) { ctx.beginPath(); ctx.arc(size / 2, size / 2, r * f * s, 0, Math.PI * 2); ctx.stroke() }
    ctx.beginPath(); ctx.moveTo(size / 2, 0); ctx.lineTo(size / 2, size); ctx.moveTo(0, size / 2); ctx.lineTo(size, size / 2); ctx.stroke()
    const ch = Math.cos(-pose.heading + Math.PI / 2), sh = Math.sin(-pose.heading + Math.PI / 2)
    const toPx = (x: number, y: number): [number, number] => { const dx = x - pose.x, dy = y - pose.y; return [size / 2 + (dx * ch - dy * sh) * s, size / 2 - (dx * sh + dy * ch) * s] }
    for (let i = 0; i < this.count; i++) {
      const h = this.hits[i]
      const [px, py] = toPx(h.x, h.y)
      const t = Math.min(1, h.d / this.spec.range)
      ctx.fillStyle = h.kind === 'ground' || h.kind === 'bed' ? `hsl(${187 + 36 * t} 75% ${62 - 30 * t}%)` : KIND_COLOUR[h.kind] ?? '#fff'
      ctx.fillRect(px - 1, py - 1, 2, 2)
    }
    ctx.lineWidth = 1.2
    for (const det of this.detections.slice(0, MAX_BOXES)) {
      const b = det.box
      const corners: [number, number][] = [toPx(b.min.x, b.min.y), toPx(b.max.x, b.min.y), toPx(b.max.x, b.max.y), toPx(b.min.x, b.max.y)]
      ctx.strokeStyle = KIND_COLOUR[det.kind] ?? '#fff'
      ctx.beginPath(); ctx.moveTo(...corners[0]); for (const c of corners.slice(1)) ctx.lineTo(...c); ctx.closePath(); ctx.stroke()
    }
    // the robot
    ctx.fillStyle = '#e8efe9'
    ctx.beginPath(); ctx.moveTo(size / 2, size / 2 - 7); ctx.lineTo(size / 2 - 5, size / 2 + 5); ctx.lineTo(size / 2 + 5, size / 2 + 5); ctx.closePath(); ctx.fill()
    ctx.fillStyle = 'rgba(232,239,233,0.95)'; ctx.font = '9px ui-monospace, monospace'
    const placed: [number, number][] = []
    for (const det of this.detections) {   // a few labels, never on top of each other
      if (placed.length >= MAX_BEV_LABELS) break
      const c = det.box.getCenter(new THREE.Vector3()); const [px, py] = toPx(c.x, c.y)
      if (px < 2 || px > size - 2 || py < 2 || py > size - 14) continue
      if (placed.some(([qx, qy]) => Math.abs(qx - px) < 60 && Math.abs(qy - py) < 14)) continue
      placed.push([px, py])
      ctx.fillText(det.label.split(' ')[0] + (det.kind === 'bed' ? ' ' + det.label.split(' ')[1] : ''), px + 3, py - 3)
    }
    ctx.fillStyle = 'rgba(170,185,175,0.9)'; ctx.font = '10px ui-monospace, monospace'
    ctx.fillText(`${r.toFixed(0)} m`, size / 2 + 4, 11)
  }

  /** A real scan from the robot (robot frame xyz triples): drawn in place of the simulated sweep. */
  showExternal(xyz: number[], pose: { x: number; y: number; z: number; heading: number }) {
    const n = Math.min(Math.floor(xyz.length / 3), this.total)
    const ch = Math.cos(pose.heading), sh = Math.sin(pose.heading)
    this.hits = []
    let rmax = 1
    for (let i = 0; i < n; i++) rmax = Math.max(rmax, Math.hypot(xyz[i * 3], xyz[i * 3 + 1]))
    for (let i = 0; i < n; i++) {
      const x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2]
      const wx = pose.x + x * ch - y * sh, wy = pose.y + x * sh + y * ch, wz = pose.z + z
      const d = Math.hypot(x, y, z)
      this.hits.push({ x: wx, y: wy, z: wz, d, kind: 'ground', object: null })
      this.positions[i * 3] = wx; this.positions[i * 3 + 1] = wy; this.positions[i * 3 + 2] = wz
      this.col.setHSL(0.55 - 0.45 * Math.min(1, d / rmax), 0.9, 0.5)
      this.colours[i * 3] = this.col.r; this.colours[i * 3 + 1] = this.col.g; this.colours[i * 3 + 2] = this.col.b
    }
    this.count = n
    const g = this.points.geometry
    g.attributes.position.needsUpdate = true
    g.attributes.color.needsUpdate = true
    g.setDrawRange(0, n)
    this.detections = []
    this.boxes.visible = this.labels.visible = false
    this.cursor = this.found = 0
  }

  get objects(): Detection[] { return this.detections }
  get pointCount(): number { return this.count }

  dispose() {
    this.points.geometry.dispose(); (this.points.material as THREE.Material).dispose()
    this.boxPool.forEach((s) => { s.geometry.dispose(); (s.material as THREE.Material).dispose() })
    this.labelPool.forEach((s) => { const m = s.material as THREE.SpriteMaterial; m.map?.dispose(); m.dispose() })
  }
}

function makeLabel(): THREE.Sprite {
  const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 48
  const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }))
  sprite.renderOrder = 10
  return sprite
}

function setLabel(sprite: THREE.Sprite, text: string, colour: string) {
  const tex = (sprite.material as THREE.SpriteMaterial).map as THREE.CanvasTexture
  const canvas = tex.image as HTMLCanvasElement
  if (sprite.userData.text === text) return
  sprite.userData.text = text
  const ctx = canvas.getContext('2d')!
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.font = 'bold 22px ui-monospace, monospace'
  const w = Math.min(canvas.width, ctx.measureText(text).width + 18)
  ctx.fillStyle = 'rgba(8,14,11,0.82)'; ctx.fillRect((canvas.width - w) / 2, 4, w, 40)
  ctx.strokeStyle = colour; ctx.lineWidth = 2; ctx.strokeRect((canvas.width - w) / 2, 4, w, 40)
  ctx.fillStyle = colour; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  ctx.fillText(text, canvas.width / 2, 25, canvas.width - 20)
  tex.needsUpdate = true
}

/** The object that carries the label (a building's holder group rather than the model's sub-meshes). */
function labelledRoot(o: THREE.Object3D): THREE.Object3D {
  let cur: THREE.Object3D | null = o
  while (cur) { if (cur.userData.label || cur.userData.instanceLabel) return cur; cur = cur.parent }
  return o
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

/** The box round the stand-ins of an object: without the drawn model, and without a yard site's flat pad. */
function proxyBounds(root: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3()
  root.traverse((o) => { if (o.name === 'proxy') box.expandByObject(o) })
  return box
}

function robotRoot(o: THREE.Object3D): THREE.Object3D {
  let cur: THREE.Object3D | null = o
  while (cur && !cur.userData.robotId) cur = cur.parent
  return cur ?? o
}

function boxEdges(b: THREE.Box3): THREE.BufferGeometry {
  const { min, max } = b
  const c = [[min.x, min.y, min.z], [max.x, min.y, min.z], [max.x, max.y, min.z], [min.x, max.y, min.z], [min.x, min.y, max.z], [max.x, min.y, max.z], [max.x, max.y, max.z], [min.x, max.y, max.z]]
  const e = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7]
  const arr = new Float32Array(e.length * 3)
  e.forEach((i, k) => arr.set(c[i], k * 3))
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(arr, 3)); return g
}
