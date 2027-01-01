/** Sun position, sky dome, light and shadows from the farm clock (the formulas the world engine uses for Webots). */
import * as THREE from 'three'

export function sunPosition(lat: number, doy: number, hour: number): { el: number; az: number } {
  const phi = (lat * Math.PI) / 180
  const decl = 0.409 * Math.sin((2 * Math.PI * doy) / 365 - 1.39)
  const ha = (15 * (hour - 12) * Math.PI) / 180
  const el = Math.asin(Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha))
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) + Math.PI
  return { el, az }
}

/** Renderer settings shared by the twin and the model lab, so a model looks the same in both. */
export function setupRenderer(r: THREE.WebGLRenderer) {
  r.outputColorSpace = THREE.SRGBColorSpace
  r.toneMapping = THREE.ACESFilmicToneMapping
  r.toneMappingExposure = 1.0
  r.shadowMap.enabled = true
  r.shadowMap.type = THREE.PCFShadowMap
  r.shadowMap.autoUpdate = false             // the twin asks for a new shadow map when something moved
  r.shadowMap.needsUpdate = true
}

export interface Sky { sun: THREE.DirectionalLight; hemi: THREE.HemisphereLight; dome: THREE.Mesh; dir: THREE.Vector3; uniforms: Record<string, THREE.IUniform>; env: THREE.WebGLRenderTarget | null; mirror: Mirror | null }
/** The small scene the reflections are made from: this sky over a plain floor. Kept, because new materials would mean new shaders each time. */
interface Mirror { pmrem: THREE.PMREMGenerator; scene: THREE.Scene; dome: THREE.Mesh; floor: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>; at: THREE.Vector3; cloud: number }

const DOME_VERT = 'varying vec3 vDir;\nvoid main() { vDir = position; vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0); gl_Position = p.xyww; }'
const DOME_FRAG = `
uniform vec3 uSun, uZenith, uHorizon, uGlow; uniform float uCloud, uDay, uTime;
varying vec3 vDir;
float h(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * n(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
void main() {
  vec3 d = normalize(vDir);
  float up = max(d.z, 0.0), s = max(dot(d, uSun), 0.0);
  vec3 c = mix(uHorizon, uZenith, pow(up, 0.55));
  c += uGlow * (pow(s, 6.0) * 0.25 + pow(s, 60.0) * 0.35) * uDay;
  if (d.z > 0.01) {
    vec2 q = d.xy / (d.z + 0.18) * 1.6 + uTime * 0.004;
    float k = smoothstep(0.62 - 0.42 * uCloud, 0.95 - 0.3 * uCloud, fbm(q)) * smoothstep(0.01, 0.14, d.z);
    float lit = clamp(0.62 + 0.55 * (fbm(q + uSun.xy * 0.35) - 0.4), 0.0, 1.0);
    c = mix(c, mix(uHorizon * 0.62, vec3(1.0, 0.98, 0.95), lit) * (0.12 + 0.88 * uDay), k * 0.9);
  }
  c += vec3(1.0, 0.95, 0.85) * smoothstep(0.99955, 0.9998, dot(d, uSun)) * uDay * (1.0 - uCloud) * 3.0;
  if (uDay < 0.35 && d.z > 0.0) { vec2 g = floor(d.xy / (d.z + 0.6) * 260.0); c += step(0.9975, h(g)) * (0.35 - uDay) * 2.0 * (1.0 - uCloud); }
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`

export function makeSky(scene: THREE.Scene, renderer?: THREE.WebGLRenderer, shadowSize = 2048): Sky {
  const sun = new THREE.DirectionalLight(0xfff0d8, 3)
  sun.castShadow = shadowSize > 0
  sun.shadow.mapSize.set(shadowSize || 512, shadowSize || 512)
  sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03; sun.shadow.radius = 2
  const hemi = new THREE.HemisphereLight(0xc4dcf4, 0x6b5a3c, 1.1)
  const uniforms = { uSun: { value: new THREE.Vector3(0, 0, 1) }, uZenith: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() }, uGlow: { value: new THREE.Color() }, uCloud: { value: 0.2 }, uDay: { value: 1 }, uTime: { value: 0 } }
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), new THREE.ShaderMaterial({ uniforms, vertexShader: DOME_VERT, fragmentShader: DOME_FRAG, side: THREE.BackSide, depthWrite: false }))
  dome.name = 'sky'; dome.frustumCulled = false; dome.renderOrder = -10; dome.raycast = () => {}
  scene.add(sun, sun.target, hemi, dome)
  scene.fog = new THREE.Fog(0xb8cde0, 600, 3000)
  let mirror: Mirror | null = null
  if (renderer) {
    const inside = new THREE.Mesh(dome.geometry, new THREE.ShaderMaterial({ uniforms, vertexShader: 'varying vec3 vDir;\nvoid main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }', fragmentShader: DOME_FRAG, side: THREE.BackSide, depthWrite: false }))
    inside.scale.setScalar(50)
    const floor = new THREE.Mesh(new THREE.CircleGeometry(60, 24), new THREE.MeshBasicMaterial())
    floor.position.z = -4
    mirror = { pmrem: new THREE.PMREMGenerator(renderer), scene: new THREE.Scene().add(inside, floor), dome: inside, floor, at: new THREE.Vector3(), cloud: -1 }
  }
  return { sun, hemi, dome, dir: new THREE.Vector3(0, 0, 1), uniforms, env: null, mirror }
}

const Z_DAY = new THREE.Color(0x2f74c8), Z_DUSK = new THREE.Color(0x27406e), Z_NIGHT = new THREE.Color(0x0b1226), Z_GREY = new THREE.Color(0x7d8a98)
const H_DAY = new THREE.Color(0xbcd6ea), H_DUSK = new THREE.Color(0xe7a06a), H_NIGHT = new THREE.Color(0x1b2740), H_GREY = new THREE.Color(0xb4bcc4)
const S_HIGH = new THREE.Color(0xfff3e0), S_LOW = new THREE.Color(0xffb070), S_MOON = new THREE.Color(0x9db8e8)

/** Light, sky colours and reflections for a sun at (el, az) with `cloud` cover 0..1. Returns the exposure to draw with:
 *  like a camera, it opens up when the light is low, so the field stays readable in winter afternoons and at night. */
export function applySun(sky: Sky, scene: THREE.Scene, el: number, az: number, cloud: number): number {
  const e = Math.max(el, 0.09)                                             // the light never quite grazes the ground
  sky.dir.set(Math.cos(e) * Math.sin(az), Math.cos(e) * Math.cos(az), Math.sin(e))
  const day = THREE.MathUtils.smoothstep(Math.sin(el), -0.08, 0.3), low = 1 - THREE.MathUtils.smoothstep(Math.sin(Math.max(el, 0)), 0.08, 0.45)
  const u = sky.uniforms
  ;(u.uSun.value as THREE.Vector3).set(Math.cos(el) * Math.sin(az), Math.cos(el) * Math.cos(az), Math.sin(el))
  ;(u.uZenith.value as THREE.Color).copy(Z_NIGHT).lerp(new THREE.Color().copy(Z_DAY).lerp(Z_DUSK, low * 0.7).lerp(Z_GREY, cloud * 0.85), day)
  ;(u.uHorizon.value as THREE.Color).copy(H_NIGHT).lerp(new THREE.Color().copy(H_DAY).lerp(H_DUSK, low * 0.65 * (1 - cloud)).lerp(H_GREY, cloud * 0.8), day)
  ;(u.uGlow.value as THREE.Color).copy(S_HIGH).lerp(S_LOW, low).multiplyScalar(1 - 0.8 * cloud)
  u.uCloud.value = cloud; u.uDay.value = day
  // a readable night: the twin is a work tool, so the floor is a moonlit scene rather than black
  sky.sun.color.copy(S_MOON).lerp(new THREE.Color().copy(S_HIGH).lerp(S_LOW, low * 0.8), day)
  sky.sun.intensity = 0.7 + 2.7 * day * (1 - 0.65 * cloud)
  sky.hemi.color.copy(u.uHorizon.value as THREE.Color).lerp(new THREE.Color(0xffffff), 0.35)
  sky.hemi.intensity = 0.75 + (0.75 + 0.5 * cloud) * day
  if (scene.fog instanceof THREE.Fog) scene.fog.color.copy(u.uHorizon.value as THREE.Color)
  const m = sky.mirror, at = u.uSun.value as THREE.Vector3
  if (m && (m.at.distanceTo(at) > 0.017 || Math.abs(m.cloud - cloud) > 0.05)) {   // paint and glass reflect this sky; redone when the sun moved a degree
    m.at.copy(at); m.cloud = cloud
    m.floor.material.color.set(0x6d6142).multiplyScalar(0.15 + 0.85 * day)
    const next = m.pmrem.fromScene(m.scene, 0.02)
    sky.env?.dispose(); sky.env = next; scene.environment = next.texture; scene.environmentIntensity = 0.8
  }
  return 1.1 + 0.7 * low * day + 0.25 * cloud * day + 2.1 * (1 - day)
}

/** Fit the shadow map to the ground circle in view, snapped to whole texels so shadows do not crawl. */
export function fitShadow(sky: Sky, centre: THREE.Vector3, radius: number) {
  const cam = sky.sun.shadow.camera, r = Math.ceil(radius / 5) * 5, texel = (2 * r) / sky.sun.shadow.mapSize.x
  const x = Math.round(centre.x / texel) * texel, y = Math.round(centre.y / texel) * texel
  sky.sun.target.position.set(x, y, centre.z); sky.sun.target.updateMatrixWorld()
  sky.sun.position.set(x, y, centre.z).addScaledVector(sky.dir, 300); sky.sun.updateMatrixWorld()
  if (cam.right !== r) { cam.left = cam.bottom = -r; cam.right = cam.top = r; cam.near = 10; cam.far = 600; cam.updateProjectionMatrix() }
}

export function disposeSky(sky: Sky) {
  sky.env?.dispose(); sky.sun.shadow.dispose()
  const m = sky.mirror
  if (m) { m.pmrem.dispose(); (m.dome.material as THREE.Material).dispose(); m.floor.geometry.dispose(); m.floor.material.dispose() }
}
