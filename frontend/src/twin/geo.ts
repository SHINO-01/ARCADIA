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
