/** Poly Pizza models for the 3D twin (public/models/manifest.json, credits in CREDITS.md).
 * `loadModel` gives a placed copy of one model; `modelGeometry` bakes a model into one geometry
 * with vertex colours so thousands of copies (plants, trees) can be drawn as a single InstancedMesh. */
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

/** Each manifest entry is normalised from glTF's Y-up to the scene's Z-up, scaled to `size` metres
 * (longest horizontal extent, or height when `vertical`), yawed to face +x and set on the ground. */
export interface ModelSpec { file: string; size: number; yaw: number; vertical?: boolean }
let manifest: Promise<Record<string, ModelSpec>> | null = null
const loader = new GLTFLoader()
const cache = new Map<string, Promise<THREE.Object3D | null>>()

export function manifestEntries(): Promise<Record<string, ModelSpec>> {
  manifest ??= fetch('/models/manifest.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
  return manifest
}

export function loadModel(slot: string): Promise<THREE.Object3D | null> {
  if (!cache.has(slot)) {
    cache.set(slot, manifestEntries().then((m) => {
      const spec = m[slot]
      if (!spec) return null
      return new Promise<THREE.Object3D | null>((resolve) => loader.load(`/models/${spec.file}`, (gltf) => {
        const model = gltf.scene
        model.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), (spec.yaw * Math.PI) / 180)   // yaw about the world vertical...
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2))  // ...after the Y-up -> Z-up tilt
        model.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(model)
        const ext = box.getSize(new THREE.Vector3())
        const longest = spec.vertical ? ext.z : Math.max(ext.x, ext.y)
        const k = spec.size / Math.max(1e-6, longest)
        const wrap = new THREE.Group()
        wrap.add(model)
        wrap.scale.setScalar(k)
        const c = box.getCenter(new THREE.Vector3())
        model.position.set(-c.x, -c.y, -box.min.z)                      // centred, resting on z = 0
        wrap.traverse((o) => { const mm = o as THREE.Mesh; if (mm.isMesh) { mm.castShadow = false; mm.receiveShadow = false } })
        resolve(wrap)
      }, undefined, () => resolve(null)))
    }))
  }
  return cache.get(slot)!.then((o) => (o ? o.clone() : null))
}

export interface InstanceGeometry { geometry: THREE.BufferGeometry; height: number; footprint: number; tris: number }
const geomCache = new Map<string, Promise<InstanceGeometry | null>>()

/** The model as one geometry (position, normal, colour) at its manifest size, resting on z = 0. */
export function modelGeometry(slot: string): Promise<InstanceGeometry | null> {
  if (!geomCache.has(slot)) {
    geomCache.set(slot, loadModel(slot).then((wrap) => {
      if (!wrap) return null
      wrap.updateMatrixWorld(true)
      const parts: THREE.BufferGeometry[] = []
      const col = new THREE.Color()
      wrap.traverse((o) => {
        const m = o as THREE.Mesh
        if (!m.isMesh || !m.geometry.attributes.position) return
        const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone()
        g.applyMatrix4(m.matrixWorld)
        const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshStandardMaterial | undefined
        col.set(mat?.color ?? 0xffffff)
        const n = g.attributes.position.count
        const prev = g.attributes.color
        const colors = new Float32Array(n * 3)
        for (let i = 0; i < n; i++) {
          colors[i * 3] = col.r * (prev ? prev.getX(i) : 1)
          colors[i * 3 + 1] = col.g * (prev ? prev.getY(i) : 1)
          colors[i * 3 + 2] = col.b * (prev ? prev.getZ(i) : 1)
        }
        for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal') g.deleteAttribute(name)
        g.morphAttributes = {}
        g.setAttribute('color', new THREE.BufferAttribute(colors, 3))
        if (!g.attributes.normal) g.computeVertexNormals()
        parts.push(g)
      })
      const merged = parts.length ? mergeGeometries(parts, false) : null
      parts.forEach((p) => p.dispose())
      if (!merged) return null
      merged.computeBoundingBox()
      const size = merged.boundingBox!.getSize(new THREE.Vector3())
      return { geometry: merged, height: Math.max(1e-3, size.z), footprint: Math.max(1e-3, size.x, size.y), tris: merged.attributes.position.count / 3 }
    }))
  }
  return geomCache.get(slot)!
}

export const instancedMaterial = () => new THREE.MeshLambertMaterial({ vertexColors: true })

/** Deterministic noise in [-1, 1] for jittering instances without Math.random. */
export function hash2(x: number, y: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return (s - Math.floor(s)) * 2 - 1
}
