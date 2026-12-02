/** Sun position and sky from the farm clock (the formulas the world engine uses for Webots). */
import * as THREE from 'three'

export function sunPosition(lat: number, doy: number, hour: number): { el: number; az: number } {
  const phi = (lat * Math.PI) / 180
  const decl = 0.409 * Math.sin((2 * Math.PI * doy) / 365 - 1.39)
  const ha = (15 * (hour - 12) * Math.PI) / 180
  const el = Math.asin(Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha))
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) + Math.PI
  return { el, az }
}

const NIGHT = new THREE.Color(0x141c2e), DAY = new THREE.Color(0x9ec9ee), OVERCAST = new THREE.Color(0x9aa0a6)

export interface Sky { sun: THREE.DirectionalLight; hemi: THREE.HemisphereLight; ambient: THREE.AmbientLight }

export function makeSky(scene: THREE.Scene): Sky {
  const sun = new THREE.DirectionalLight(0xfff2dc, 2.0)
  const hemi = new THREE.HemisphereLight(0xbfd8ef, 0x4b3b24, 0.8)
  const ambient = new THREE.AmbientLight(0xffffff, 0.25)
  scene.add(sun, hemi, ambient)
  scene.background = DAY.clone()
  return { sun, hemi, ambient }
}

/** Light direction and sky colour for a sun at (el, az) with `cloud` cover 0..1. */
export function applySun(sky: Sky, scene: THREE.Scene, el: number, az: number, cloud: number, centre: THREE.Vector3) {
  const e = Math.max(el, 0.03)
  const dir = new THREE.Vector3(Math.cos(e) * Math.sin(az), Math.cos(e) * Math.cos(az), Math.sin(e))
  sky.sun.position.copy(centre).addScaledVector(dir, 600)
  sky.sun.target.position.copy(centre)
  sky.sun.target.updateMatrixWorld()
  const day = THREE.MathUtils.clamp(Math.sin(Math.max(el, 0)) * 2.2, 0, 1)
  // a readable night: the twin is a work tool, so the floor is a moonlit scene rather than black
  sky.sun.intensity = 0.25 + 1.8 * day * (1 - 0.6 * cloud)
  sky.hemi.intensity = 0.45 + 0.5 * day
  sky.ambient.intensity = 0.3 + 0.12 * day
  const clear = DAY.clone().lerp(OVERCAST, cloud)
  ;(scene.background as THREE.Color).copy(NIGHT).lerp(clear, day)
  if (scene.fog instanceof THREE.Fog) scene.fog.color.copy(scene.background as THREE.Color)
}
