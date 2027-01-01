/** ENU <-> lat/lng (the backend's services/geo.py Origin, ported exactly) and Web Mercator tile maths. */
export const M_PER_DEG_LAT = 111_320.0

export class Origin {
  readonly lat: number
  readonly lng: number
  readonly mPerDegLng: number
  constructor(lat: number, lng: number) {
    this.lat = lat
    this.lng = lng
    this.mPerDegLng = M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)
  }
  toXY(lat: number, lng: number): [number, number] {
    return [(lng - this.lng) * this.mPerDegLng, (lat - this.lat) * M_PER_DEG_LAT]
  }
  toLatLng(x: number, y: number): [number, number] {
    return [this.lat + y / M_PER_DEG_LAT, this.lng + x / this.mPerDegLng]
  }
}

/** Global pixel coordinates of a lat/lng at a zoom level (256 px tiles). */
export function mercatorPx(lat: number, lng: number, zoom: number): [number, number] {
  const n = 256 * 2 ** zoom
  const x = ((lng + 180) / 360) * n
  const r = (lat * Math.PI) / 180
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n
  return [x, y]
}

export const lerpAngle = (a: number, b: number, k: number) => {
  let d = b - a
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return a + d * k
}

/** The farm boundary ring in ENU from the farm's GeoJSON (Feature, Polygon or FeatureCollection). */
export function fieldRing(boundary: unknown, origin: Origin): [number, number][] | null {
  const b = boundary as { type?: string; geometry?: { coordinates?: number[][][] }; coordinates?: number[][][]; features?: { geometry?: { coordinates?: number[][][] } }[] }
  const coords = b?.type === 'FeatureCollection' ? b.features?.[0]?.geometry?.coordinates : b?.type === 'Feature' ? b.geometry?.coordinates : b?.coordinates
  const ring = coords?.[0]
  if (!ring || ring.length < 3) return null
  return ring.map(([lng, lat]) => origin.toXY(lat, lng))
}

/** Where a ray meets the ground, by walking down the height function (the terrain mesh is too fine to raycast). */
export function groundHit(o: { x: number; y: number; z: number }, d: { x: number; y: number; z: number }, groundAt: (x: number, y: number) => number, far = 1500): { x: number; y: number; z: number } | null {
  let t0 = 0, t1 = 0, step = Math.max(0.5, (o.z - groundAt(o.x, o.y)) * 0.05)
  for (; t1 < far; t0 = t1, step *= 1.05) {
    t1 = t0 + step
    if (o.z + d.z * t1 <= groundAt(o.x + d.x * t1, o.y + d.y * t1)) break
  }
  if (t1 >= far) return null
  for (let k = 0; k < 18; k++) { const m = (t0 + t1) / 2; if (o.z + d.z * m <= groundAt(o.x + d.x * m, o.y + d.y * m)) t1 = m; else t0 = m }
  const x = o.x + d.x * t1, y = o.y + d.y * t1
  return { x, y, z: groundAt(x, y) }
}
