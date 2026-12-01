/** Terrain for the 3D twin: the world model's elevation grid as a mesh, draped with the same
 * satellite tiles the 2D map uses (Esri World Imagery), stitched into one texture. */
import * as THREE from 'three'
import { Origin, mercatorPx } from './geo'
import type { TerrainGrid, WorldConfig } from '../lib/world'

const TILE_URL = (z: number, x: number, y: number) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
const MAX_TILES = 64

/** Bilinear height sampler over the grid (row 0 = south), clamped at the edges. */
export function heightSampler(g: TerrainGrid | null): (x: number, y: number) => number {
  if (!g || g.nx < 2 || g.ny < 2) return () => 0
  const { nx, ny, cell, z } = g
  const [ox, oy] = g.origin
  return (x, y) => {
    const fx = Math.min(nx - 1.001, Math.max(0, (x - ox) / cell))
    const fy = Math.min(ny - 1.001, Math.max(0, (y - oy) / cell))
    const i = Math.floor(fx), j = Math.floor(fy), tx = fx - i, ty = fy - j
    const z00 = z[j * nx + i], z10 = z[j * nx + i + 1], z01 = z[(j + 1) * nx + i], z11 = z[(j + 1) * nx + i + 1]
    return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty
  }
}

function loadTile(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = url
  })
}

/** Satellite texture covering the terrain bounds; returns the texture and a uv mapper for ENU points. */
async function satelliteTexture(bounds: WorldConfig['terrain'], origin: Origin) {
  const corners = [[bounds.min_x, bounds.min_y], [bounds.max_x, bounds.min_y], [bounds.min_x, bounds.max_y], [bounds.max_x, bounds.max_y]]
    .map(([x, y]) => origin.toLatLng(x, y))
  let zoom = 18
  let tx0 = 0, tx1 = 0, ty0 = 0, ty1 = 0
  for (; zoom >= 14; zoom--) {
    const px = corners.map(([lat, lng]) => mercatorPx(lat, lng, zoom))
    tx0 = Math.floor(Math.min(...px.map((p) => p[0])) / 256); tx1 = Math.floor(Math.max(...px.map((p) => p[0])) / 256)
    ty0 = Math.floor(Math.min(...px.map((p) => p[1])) / 256); ty1 = Math.floor(Math.max(...px.map((p) => p[1])) / 256)
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) <= MAX_TILES) break
  }
  const w = (tx1 - tx0 + 1) * 256, h = (ty1 - ty0 + 1) * 256
  const canvas = document.createElement('canvas')
  canvas.width = w; canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#2a3b2f'; ctx.fillRect(0, 0, w, h)
  const jobs: Promise<void>[] = []
  for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++) {
    jobs.push(loadTile(TILE_URL(zoom, x, y)).then((img) => { if (img) ctx.drawImage(img, (x - tx0) * 256, (y - ty0) * 256) }))
  }
  await Promise.all(jobs)
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 4
  const uv = (x: number, y: number): [number, number] => {
    const [lat, lng] = origin.toLatLng(x, y)
    const [px, py] = mercatorPx(lat, lng, zoom)
    return [(px - tx0 * 256) / w, 1 - (py - ty0 * 256) / h]
  }
  return { texture, uv }
}

export async function buildTerrain(bounds: WorldConfig['terrain'], grid: TerrainGrid | null, origin: Origin): Promise<THREE.Mesh> {
  const width = bounds.max_x - bounds.min_x, height = bounds.max_y - bounds.min_y
  const segX = Math.min(120, Math.max(16, Math.round(width / 6))), segY = Math.min(120, Math.max(16, Math.round(height / 6)))  // ~15k triangles
  const geom = new THREE.PlaneGeometry(width, height, segX, segY)
  geom.translate((bounds.min_x + bounds.max_x) / 2, (bounds.min_y + bounds.max_y) / 2, 0)
  const sample = heightSampler(grid)
  const pos = geom.attributes.position as THREE.BufferAttribute
  const { texture, uv } = await satelliteTexture(bounds, origin)
  const uvs = geom.attributes.uv as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i)
    pos.setZ(i, sample(x, y))
    const [u, v] = uv(x, y)
    uvs.setXY(i, u, v)
  }
  pos.needsUpdate = true; uvs.needsUpdate = true
  geom.computeVertexNormals()
  const mat = new THREE.MeshLambertMaterial({ map: texture })
  const mesh = new THREE.Mesh(geom, mat)
  mesh.name = 'terrain'
  return mesh
}
