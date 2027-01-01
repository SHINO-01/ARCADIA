/** The two point displays of the sensor view: the LiDAR map that builds up as the robots drive, and the radar echoes. */
import * as THREE from 'three'

/** Everything a sensor draws is on this layer. The world stays on layer 0, so a camera set to this one cannot show it. */
export const SENSOR_LAYER = 1

const VOXEL = 0.25, LIFE = 90                          // m: one point per cube of this size; s: a point not seen again is gone after this
const key = (x: number, y: number, z: number) => ((Math.floor(x / VOXEL) + 32768) * 65536 + Math.floor(y / VOXEL) + 32768) * 4096 + Math.floor(z / VOXEL) + 2048

const CLOUD_VERT = `
attribute float aSeen; attribute float aHeight;
uniform float uNow, uPixel;
varying float vFade, vHeight;
void main() {
  float age = uNow - aSeen;
  vHeight = aHeight;
  vFade = mix(1.0, 0.38, clamp(age / 6.0, 0.0, 1.0)) * (1.0 - smoothstep(${(LIFE * 0.7).toFixed(1)}, ${LIFE.toFixed(1)}, age));
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  gl_Position = vFade <= 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * p;
  gl_PointSize = clamp(60.0 / -p.z, 1.5, 4.0) * uPixel;
}`
// height above the ground: ground is dim, and crops, people, machines, trees and roofs stand out by how tall they are
const CLOUD_FRAG = `
varying float vFade, vHeight;
void main() {
  vec3 c = mix(vec3(0.15, 0.40, 0.50), vec3(0.30, 0.80, 0.90), smoothstep(0.12, 0.5, vHeight));
  c = mix(c, vec3(0.45, 0.88, 0.52), smoothstep(0.6, 1.6, vHeight));
  c = mix(c, vec3(0.95, 0.78, 0.34), smoothstep(1.8, 4.5, vHeight));
  c = mix(c, vec3(0.96, 0.52, 0.32), smoothstep(5.0, 10.0, vHeight));
  gl_FragColor = vec4(c, vFade);
}`

/** A rolling point map: returns in the same small cube are one point, refreshed whenever a beam meets it again. */
export class VoxelCloud {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private slots = new Map<number, number>()
  private keys: Float64Array
  private next = 0
  private lo = Infinity
  private hi = -1
  private changed = false
  private readonly capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
    this.keys = new Float64Array(capacity).fill(-1)
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3))
    g.setAttribute('aHeight', new THREE.BufferAttribute(new Float32Array(capacity), 1))
    g.setAttribute('aSeen', new THREE.BufferAttribute(new Float32Array(capacity).fill(-1e6), 1))
    g.setDrawRange(0, 0)
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({ vertexShader: CLOUD_VERT, fragmentShader: CLOUD_FRAG, uniforms: { uNow: { value: 0 }, uPixel: { value: 1 } }, transparent: true, depthWrite: false }))
    this.points.frustumCulled = false
    this.points.layers.set(SENSOR_LAYER)
  }

  /** Points kept (drawn or faded out). */
  get size() { return this.slots.size }

  /** `height`: above the ground; `now` in seconds. */
  add(x: number, y: number, z: number, height: number, now: number) {
    const id = key(x, y, z), a = this.points.geometry.attributes
    this.changed = true
    const known = this.slots.get(id)
    if (known !== undefined) { (a.aSeen.array as Float32Array)[known] = now; return }
    const i = this.next
    this.next = (i + 1) % this.capacity
    if (this.keys[i] >= 0) this.slots.delete(this.keys[i])       // full: the oldest point makes room
    this.keys[i] = id; this.slots.set(id, i)
    const p = a.position.array as Float32Array
    p[i * 3] = x; p[i * 3 + 1] = y; p[i * 3 + 2] = z
    ;(a.aHeight.array as Float32Array)[i] = height
    ;(a.aSeen.array as Float32Array)[i] = now
    this.lo = Math.min(this.lo, i); this.hi = Math.max(this.hi, i)
  }

  /** Send what changed to the graphics chip; once a frame. */
  update(now: number, pixel: number) {
    const u = this.points.material.uniforms
    u.uNow.value = now; u.uPixel.value = pixel
    if (!this.changed || !this.points.visible) return            // hidden: nothing is uploaded, so what is new waits until the cloud shows again
    this.changed = false
    const g = this.points.geometry, a = g.attributes as Record<string, THREE.BufferAttribute>
    a.aSeen.needsUpdate = true
    if (this.hi >= 0) {
      a.position.addUpdateRange(this.lo * 3, (this.hi - this.lo + 1) * 3); a.position.needsUpdate = true
      a.aHeight.addUpdateRange(this.lo, this.hi - this.lo + 1); a.aHeight.needsUpdate = true
      this.lo = Infinity; this.hi = -1
      g.setDrawRange(0, this.slots.size)
    }
  }

  clear() {
    this.slots.clear(); this.keys.fill(-1); this.next = 0; this.lo = Infinity; this.hi = -1
    this.points.geometry.setDrawRange(0, 0)
  }
}

const ECHO_VERT = `
attribute vec3 aColour; attribute float aSize;
uniform float uPixel;
varying vec3 vColour;
void main() { vColour = aColour; vec4 p = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * p; gl_PointSize = aSize * clamp(40.0 / -p.z, 0.75, 1.6) * uPixel; }`
const ECHO_FRAG = `
varying vec3 vColour;
void main() {
  vec2 q = abs(gl_PointCoord - 0.5) * 2.0; float d = q.x + q.y;
  if (d > 1.0) discard;
  gl_FragColor = vec4(vColour, d > 0.66 ? 0.95 : 0.28);
  #include <colorspace_fragment>
}`

/** Radar echoes: diamonds, larger for a stronger echo, coloured by the speed along the beam. */
export class EchoMarks {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private n = 0
  private readonly capacity: number
  constructor(capacity: number) {
    this.capacity = capacity
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3))
    g.setAttribute('aColour', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3))
    g.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(capacity), 1))
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({ vertexShader: ECHO_VERT, fragmentShader: ECHO_FRAG, uniforms: { uPixel: { value: 1 } }, transparent: true, depthWrite: false, depthTest: false }))
    this.points.frustumCulled = false; this.points.renderOrder = 6
    this.points.layers.set(SENSOR_LAYER)
  }
  begin() { this.n = 0 }
  push(x: number, y: number, z: number, colour: THREE.Color, size: number) {
    if (this.n >= this.capacity) return
    const a = this.points.geometry.attributes, i = this.n++
    ;(a.position as THREE.BufferAttribute).setXYZ(i, x, y, z); (a.aColour as THREE.BufferAttribute).setXYZ(i, colour.r, colour.g, colour.b); (a.aSize as THREE.BufferAttribute).setX(i, size)
  }
  end() {
    const g = this.points.geometry
    for (const a of Object.values(g.attributes)) (a as THREE.BufferAttribute).needsUpdate = true
    g.setDrawRange(0, this.n)
  }
}
