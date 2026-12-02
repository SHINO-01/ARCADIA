/** Simulated LiDAR for the POV viewport: a sweep of rays from the robot (ground rings for rovers, a
 * downward scan for the drone), rendered as distance-coloured points in the 3D scene, detection
 * boxes around what the beam hits, and a bird's-eye panel drawn on a 2D canvas. The sweep is spread
 * over several frames so a full scan costs a few milliseconds per frame. */
import * as THREE from 'three'

export interface LidarSpec { range: number; rings: number[]; azimuths: number; raysPerFrame: number; aerial: boolean }
export const LIDAR_UGV: LidarSpec = { range: 40, rings: [-0.21, -0.1, -0.03, 0.04], azimuths: 96, raysPerFrame: 64, aerial: false }   // 4 channels, 360 deg
export const LIDAR_UAV: LidarSpec = { range: 90, rings: [], azimuths: 0, raysPerFrame: 72, aerial: true }                          // 24 x 18 downward grid
const UAV_GRID = { cols: 20, rows: 14, fovX: 1.25, fovY: 0.95 }

export interface Detection { kind: string; label: string; box: THREE.Box3; dist: number }
export interface LidarHit { x: number; y: number; z: number; d: number; kind: string; object: THREE.Object3D | null; instance?: number }
/** What a bed section is, for the labels: id, crop and stage. */
export type SectionInfo = (instance: number) => { id: string; label: string; box: THREE.Box3 } | null

const KIND_COLOUR: Record<string, string> = { building: '#f0a05a', tree: '#7ce38b', robot: '#5cc8ff', bed: '#e2b44a', yard: '#c7a4ff' }
const MAX_BOXES = 8, MAX_LABELS = 3, MAX_BEV_LABELS = 4

export class Lidar {
  readonly points: THREE.Points
  readonly boxes = new THREE.Group()
  private positions: Float32Array
  private colours: Float32Array
  private count = 0
  private cursor = 0
  private raycaster = new THREE.Raycaster()
  private hits: LidarHit[] = []
  private sweep: LidarHit[] = []
  private detections: Detection[] = []
  private readonly total: number
  private readonly dirs: THREE.Vector3[] = []
  private boxPool: THREE.LineSegments[] = []
  private labelPool: THREE.Sprite[] = []
  readonly labels = new THREE.Group()
  private tmp = new THREE.Vector3()
  private origin = new THREE.Vector3()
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
    this.raycaster.far = spec.range
  }

  /** Advance the sweep from the robot pose; returns true when a full scan completed this frame. */
  step(pose: { x: number; y: number; z: number; heading: number }): boolean {
    const ch = Math.cos(pose.heading), sh = Math.sin(pose.heading)
    this.origin.set(pose.x, pose.y, pose.z + (this.spec.aerial ? 0 : 0.6))
    const targets = this.targets()
    let completed = false
    for (let n = 0; n < this.spec.raysPerFrame; n++) {
      const d = this.dirs[this.cursor]
      this.tmp.set(d.x * ch - d.y * sh, d.x * sh + d.y * ch, d.z)
      this.raycaster.set(this.origin, this.tmp)
      let hit: LidarHit | null = null
      const its = this.raycaster.intersectObjects(targets, true)
      if (its.length) {
        const it = its[0]
        hit = { x: it.point.x, y: it.point.y, z: it.point.z, d: it.distance, kind: kindOf(it.object), object: it.object, instance: it.instanceId }
      }
      // the ground: analytic (the terrain mesh is too heavy to raycast per ray)
      if (this.tmp.z < -1e-4) {
        let t = (this.groundAt(this.origin.x, this.origin.y) - this.origin.z) / this.tmp.z
        for (let k = 0; k < 2 && t > 0; k++) t = (this.groundAt(this.origin.x + this.tmp.x * t, this.origin.y + this.tmp.y * t) - this.origin.z) / this.tmp.z
        if (t > 0 && t <= this.spec.range && (!hit || t < hit.d)) hit = { x: this.origin.x + this.tmp.x * t, y: this.origin.y + this.tmp.y * t, z: this.origin.z + this.tmp.z * t, d: t, kind: 'ground', object: null }
      }
      if (hit) this.sweep.push(hit)
      this.cursor++
      if (this.cursor >= this.total) { this.cursor = 0; this.hits = this.sweep; this.sweep = []; completed = true; this.commit() }
    }
    return completed
  }

  private commit() {
    this.boxes.visible = this.labels.visible = true
    this.count = 0
    for (const h of this.hits) {
      const i = this.count++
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
    // detections: one box per thing the beam touched - each bed section, each tree, each building, each robot
    const seen = new Map<string, Detection>()
    for (const h of this.hits) {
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
        make = () => ({ kind: h.kind, label, box: inst !== undefined && root.userData.instanceBox ? (root.userData.instanceBox as (i: number) => THREE.Box3)(inst) : new THREE.Box3().setFromObject(root), dist: h.d })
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
    for (const h of this.hits) {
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
    this.cursor = 0; this.sweep = []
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
