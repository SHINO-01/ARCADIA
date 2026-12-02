/** Low-poly style for the 3D twin: flat-shaded terrain coloured by land use instead of the satellite
 * photo, with the site analysis's buildings and tree stands as Poly Pizza models and water as flat blue. */
import * as THREE from 'three'
import type { Origin } from './geo'
import { instancedMaterial, loadModel, modelGeometry } from './models'
import type { Analysis, TerrainGrid, WorldConfig } from '../lib/world'
import { heightSampler } from './terrain'

type Ring = [number, number][]

function inside(ring: Ring, x: number, y: number): boolean {
  let hit = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

/** Deterministic noise in [-1, 1] from a seed pair. */
const noise = (a: number, b: number) => { const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453; return (s - Math.floor(s)) * 2 - 1 }

const GRASS = new THREE.Color(0x6b8a3c), GRASS2 = new THREE.Color(0x7d9a4a), SOIL = new THREE.Color(0xa39272), SOIL2 = new THREE.Color(0x978668)   // the field floor is the compacted tan between the dark tilled beds

export function buildLowPolyTerrain(bounds: WorldConfig['terrain'], grid: TerrainGrid | null, field: Ring | null): THREE.Mesh {
  const width = bounds.max_x - bounds.min_x, height = bounds.max_y - bounds.min_y
  const segX = Math.min(110, Math.max(16, Math.round(width / 7))), segY = Math.min(110, Math.max(16, Math.round(height / 7)))
  let geom: THREE.BufferGeometry = new THREE.PlaneGeometry(width, height, segX, segY)
  geom.translate((bounds.min_x + bounds.max_x) / 2, (bounds.min_y + bounds.max_y) / 2, 0)
  const sample = heightSampler(grid)
  const pos = geom.attributes.position as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) pos.setZ(i, sample(pos.getX(i), pos.getY(i)))
  geom = geom.toNonIndexed()  // one colour per face
  const p = geom.attributes.position as THREE.BufferAttribute
  const colours = new Float32Array(p.count * 3)
  const c = new THREE.Color()
  for (let f = 0; f < p.count; f += 3) {
    const cx = (p.getX(f) + p.getX(f + 1) + p.getX(f + 2)) / 3, cy = (p.getY(f) + p.getY(f + 1) + p.getY(f + 2)) / 3
    const t = (noise(cx, cy) + 1) / 2
    const onField = field ? inside(field, cx, cy) : false
    c.copy(onField ? SOIL : GRASS).lerp(onField ? SOIL2 : GRASS2, onField ? t * 0.12 : t * 0.9)
    for (let k = 0; k < 3; k++) colours.set([c.r, c.g, c.b], (f + k) * 3)
  }
  geom.setAttribute('color', new THREE.BufferAttribute(colours, 3))
  geom.computeVertexNormals()
  const mesh = new THREE.Mesh(geom, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }))
  mesh.name = 'terrain'
  return mesh
}

const WALLS = [0xd9cfbf, 0xcdbfae, 0xe3dccf, 0xbfb4a6], ROOFS = [0x9c4f3b, 0x6f6f74, 0x8a5a44, 0x5b6770]

/** Buildings, tree stands and water from the imagery analysis, in ENU. */
export function buildObstacles(obstacles: Analysis['imagery'] extends infer I ? (I extends { obstacles: infer O } ? O : never) : never,
                               origin: Origin, groundAt: (x: number, y: number) => number): THREE.Group {
  const group = new THREE.Group()
  group.name = 'obstacles'
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x6b4a2e })
  const leafMats = [0x3f7a3a, 0x4f8f42, 0x356b33].map((col) => new THREE.MeshLambertMaterial({ color: col, flatShading: true }))
  const treeSpots: { x: number; y: number; z: number; h: number; yaw: number }[] = []
  const treeFallback: THREE.Object3D[] = []
  let k = 0
  for (const o of obstacles ?? []) {
    const ring: Ring = o.lnglat.map(([lng, lat]) => origin.toXY(lat, lng))
    if (ring.length < 3) continue
    const xs = ring.map((q) => q[0]), ys = ring.map((q) => q[1])
    const cx = xs.reduce((a, b) => a + b, 0) / ring.length, cy = ys.reduce((a, b) => a + b, 0) / ring.length
    const z = groundAt(cx, cy)
    k++
    if (o.kind === 'building') {
      const shape = new THREE.Shape(ring.map(([x, y]) => new THREE.Vector2(x, y)))
      const h = Math.min(7, 3.2 + Math.sqrt(o.area_m2) * 0.12)
      const holder = new THREE.Group()
      holder.userData.kind = 'building'; holder.userData.label = `building ${Math.round(o.area_m2)} m²`
      holder.position.set(cx, cy, z)
      group.add(holder)
      // the footprint's longest edge sets the orientation; the model is stretched to the footprint's box
      let best = 0, ang = 0
      for (let i = 0; i + 1 < ring.length; i++) { const d = Math.hypot(ring[i + 1][0] - ring[i][0], ring[i + 1][1] - ring[i][1]); if (d > best) { best = d; ang = Math.atan2(ring[i + 1][1] - ring[i][1], ring[i + 1][0] - ring[i][0]) } }
      const ca = Math.cos(-ang), sa = Math.sin(-ang)
      const rx = ring.map(([x, y]) => (x - cx) * ca - (y - cy) * sa), ry = ring.map(([x, y]) => (x - cx) * sa + (y - cy) * ca)
      const w = Math.max(2, Math.max(...rx) - Math.min(...rx)), d = Math.max(2, Math.max(...ry) - Math.min(...ry))
      if (o.area_m2 < 45) {   // a shed, a trailer, a parked machine: a plain block, not a stretched house
        const block = new THREE.Mesh(new THREE.BoxGeometry(w, d, Math.min(h, 2.6)), new THREE.MeshLambertMaterial({ color: WALLS[k % WALLS.length], flatShading: true }))
        block.position.z = Math.min(h, 2.6) / 2; block.rotation.z = ang
        holder.add(block)
        continue
      }
      const slot = o.area_m2 > 250 ? 'barn' : 'farmhouse'
      loadModel(slot).then((model) => {
        if (model) {
          const ext = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3())
          model.scale.multiply(new THREE.Vector3(w / Math.max(1e-3, ext.x), d / Math.max(1e-3, ext.y), h / Math.max(1e-3, ext.z)))
          model.rotation.z = ang
          holder.add(model)
          return
        }
        const walls = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false }), new THREE.MeshLambertMaterial({ color: WALLS[k % WALLS.length], flatShading: true }))
        walls.position.set(-cx, -cy, 0)
        const roof = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshLambertMaterial({ color: ROOFS[k % ROOFS.length] }))
        roof.position.set(-cx, -cy, h + 0.02)
        holder.add(walls, roof)
      })
    } else if (o.kind === 'water') {
      const shape = new THREE.Shape(ring.map(([x, y]) => new THREE.Vector2(x, y)))
      const water = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshLambertMaterial({ color: 0x3f7fb3 }))
      water.position.z = z + 0.05
      water.userData.kind = 'water'
      group.add(water)
    } else {  // trees: one every ~6 m inside the stand
      const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys)
      let n = 0
      for (let x = minx + 3; x < maxx && n < 120; x += 6) for (let y = miny + 3; y < maxy && n < 120; y += 6) {
        const jx = x + noise(x, y) * 1.5, jy = y + noise(y, x) * 1.5
        if (!inside(ring, jx, jy)) continue
        n++
        const hgt = 5 + (noise(jx * 3, jy * 3) + 1) * 1.5, r = 2 + (noise(jy, jx) + 1) * 0.6
        const gz = groundAt(jx, jy)
        treeSpots.push({ x: jx, y: jy, z: gz, h: hgt, yaw: noise(jy * 7, jx * 3) * Math.PI })
        const crown = new THREE.Mesh(new THREE.ConeGeometry(r, hgt, 6), leafMats[n % leafMats.length])
        crown.rotation.x = Math.PI / 2; crown.position.set(jx, jy, gz + hgt / 2 + 0.8)
        crown.userData.kind = 'tree'; crown.userData.label = `tree ${hgt.toFixed(0)} m`
        const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.3, 1.2, 5), trunkMat)
        trunk.rotation.x = Math.PI / 2; trunk.position.set(jx, jy, gz + 0.6)
        trunk.userData.kind = 'tree'; trunk.userData.label = crown.userData.label
        crown.visible = trunk.visible = false
        treeFallback.push(crown, trunk)
        group.add(crown, trunk)
      }
    }
  }
  if (treeSpots.length) {
    modelGeometry('tree').then((g) => {
      if (!g) { treeFallback.forEach((o) => { o.visible = true }); return }
      const mesh = new THREE.InstancedMesh(g.geometry, instancedMaterial(), treeSpots.length)
      mesh.name = 'trees'; mesh.userData.kind = 'tree'; mesh.frustumCulled = false
      mesh.userData.instanceLabel = (i: number) => `tree ${treeSpots[i].h.toFixed(0)} m`
      mesh.userData.instanceBox = (i: number) => { const t = treeSpots[i]; const r = t.h * 0.3; return new THREE.Box3(new THREE.Vector3(t.x - r, t.y - r, t.z), new THREE.Vector3(t.x + r, t.y + r, t.z + t.h)) }
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), up = new THREE.Vector3(0, 0, 1)
      treeSpots.forEach((t, i) => { const k = t.h / g.height; q.setFromAxisAngle(up, t.yaw); m.compose(p.set(t.x, t.y, t.z), q, s.set(k, k, k)); mesh.setMatrixAt(i, m) })
      mesh.instanceMatrix.needsUpdate = true
      group.add(mesh)
    })
  }
  return group
}

/** A hedgerow: instanced trees every ~9 m just outside the field boundary, so the field reads as a bounded farm. */
export function buildHedgerow(ring: Ring, groundAt: (x: number, y: number) => number, keepClear: (x: number, y: number) => boolean): THREE.Group {
  const group = new THREE.Group()
  group.name = 'hedgerow'
  const spots: { x: number; y: number; z: number; h: number; yaw: number }[] = []
  const cx = ring.reduce((a, p) => a + p[0], 0) / ring.length, cy = ring.reduce((a, p) => a + p[1], 0) / ring.length
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % ring.length]
    const len = Math.hypot(bx - ax, by - ay)
    for (let t = 4; t < len - 2; t += 9 + noise(i, t) * 2) {
      const x0 = ax + ((bx - ax) * t) / len, y0 = ay + ((by - ay) * t) / len
      const ox = x0 - cx, oy = y0 - cy, on = Math.hypot(ox, oy) || 1       // push 5 m outwards
      const x = x0 + (ox / on) * 5 + noise(t, i) * 1.2, y = y0 + (oy / on) * 5 + noise(i * 3, t) * 1.2
      if (keepClear(x, y)) continue
      spots.push({ x, y, z: groundAt(x, y), h: 5 + (noise(x, y) + 1) * 1.6, yaw: noise(y, x) * Math.PI })
    }
  }
  modelGeometry('tree').then((g) => {
    if (!g || !spots.length) return
    const mesh = new THREE.InstancedMesh(g.geometry, instancedMaterial(), spots.length)
    mesh.name = 'trees'; mesh.userData.kind = 'tree'; mesh.frustumCulled = false
    mesh.userData.instanceLabel = (i: number) => `tree ${spots[i].h.toFixed(0)} m`
    mesh.userData.instanceBox = (i: number) => { const t = spots[i]; const r = t.h * 0.3; return new THREE.Box3(new THREE.Vector3(t.x - r, t.y - r, t.z), new THREE.Vector3(t.x + r, t.y + r, t.z + t.h)) }
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), up = new THREE.Vector3(0, 0, 1)
    spots.forEach((t, i) => { const k = t.h / g.height; q.setFromAxisAngle(up, t.yaw); m.compose(p.set(t.x, t.y, t.z), q, s.set(k, k, k)); mesh.setMatrixAt(i, m) })
    mesh.instanceMatrix.needsUpdate = true
    group.add(mesh)
  })
  return group
}

/** The farm boundary ring in ENU from the farm's GeoJSON (Feature, Polygon or FeatureCollection). */
export function fieldRing(boundary: unknown, origin: Origin): Ring | null {
  const b = boundary as { type?: string; geometry?: { coordinates?: number[][][] }; coordinates?: number[][][]; features?: { geometry?: { coordinates?: number[][][] } }[] }
  const coords = b?.type === 'FeatureCollection' ? b.features?.[0]?.geometry?.coordinates : b?.type === 'Feature' ? b.geometry?.coordinates : b?.coordinates
  const ring = coords?.[0]
  if (!ring || ring.length < 3) return null
  return ring.map(([lng, lat]) => origin.toXY(lat, lng))
}
