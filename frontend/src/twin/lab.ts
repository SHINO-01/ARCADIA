/** The model lab: every generated model on its own, under the twin's light. Development only (not in the build):
 *   npx vite   ->   http://localhost:5173/lab.html?m=<module>/<name>
 * Options: el, az (view angles in degrees), d (distance, m; default fits the model), z (look-at height, m),
 * sun (elevation, degrees), wind (0-1), anim (seconds of animation to run first). `names` lists every model.
 * Each src/twin/gen/*.ts module may export `lab: Record<string, () => THREE.Object3D>`; an object may carry
 * `userData.tick(dt, t)` for its moving parts. */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { WIND } from './gen/materials'
import { applySun, fitShadow, makeSky, setupRenderer } from './sun'

THREE.Object3D.DEFAULT_UP.set(0, 0, 1)
const q = new URLSearchParams(location.search), num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d)
const info = document.getElementById('info')!
const modules = import.meta.glob<{ lab?: Record<string, () => THREE.Object3D> }>(['./gen/*.ts', './robots.ts'])
const [file, ...rest] = (q.get('m') ?? '').split('/'), name = rest.join('/')
const state = window as unknown as { __lab?: { ready: boolean; tris: number; calls: number; error?: string; names?: string[]; size?: number[] } }

async function main() {
  if (!file) { info.textContent = Object.keys(modules).map((k) => k.replace(/^.*\/|\.ts$/g, '')).join('\n'); return }
  const key = Object.keys(modules).find((k) => k.endsWith(`/${file}.ts`))
  if (!key) throw new Error(`no module ${file}`)
  const lab = (await modules[key]()).lab ?? {}
  if (!lab[name]) { info.innerHTML = Object.keys(lab).map((k) => `<a href="?m=${file}/${k}">${file}/${k}</a>`).join('\n'); state.__lab = { ready: true, tris: 0, calls: 0, names: Object.keys(lab), error: name ? `no model ${name}` : undefined }; return }
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
  renderer.setSize(innerWidth, innerHeight); setupRenderer(renderer); document.body.appendChild(renderer.domElement)
  const scene = new THREE.Scene(), sky = makeSky(scene, renderer)
  applySun(sky, scene, (num('sun', 48) * Math.PI) / 180, 3.9, 0.15)
  const t0 = performance.now(), obj = lab[name](), ms = performance.now() - t0
  scene.add(obj)
  const floor = new THREE.Mesh(new THREE.CircleGeometry(400, 48), new THREE.MeshStandardMaterial({ color: 0x8b7a5a, roughness: 1 })); floor.receiveShadow = true; floor.position.z = -0.002
  if (!obj.userData.ownGround) scene.add(floor)
  const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new THREE.Vector3()), mid = box.getCenter(new THREE.Vector3())
  if (q.has('z')) mid.z = num('z', 0)
  const fov = 32, d = num('d', (size.length() / 2 / Math.sin((fov * Math.PI) / 360)) * 1.02), el = (num('el', 22) * Math.PI) / 180, az = (num('az', -35) * Math.PI) / 180
  const cam = new THREE.PerspectiveCamera(fov, innerWidth / innerHeight, Math.max(0.01, d / 200), 4000)
  cam.position.set(mid.x + d * Math.cos(el) * Math.cos(az), mid.y + d * Math.cos(el) * Math.sin(az), mid.z + d * Math.sin(el))
  const ctl = new OrbitControls(cam, renderer.domElement); ctl.target.copy(mid); ctl.update()
  fitShadow(sky, mid, Math.max(3, Math.min(80, size.length() * 0.8)))
  WIND.strength.value = num('wind', 0.35)
  let t = 0
  const tick = (dt: number) => { t += dt; WIND.time.value = t; obj.traverse((o) => (o.userData.tick as ((dt: number, t: number) => void) | undefined)?.(dt, t)) }
  for (let i = 0; i < num('anim', 0) * 30; i++) tick(1 / 30)
  let last = performance.now()
  const loop = () => {
    const now = performance.now(); tick(Math.min(0.1, (now - last) / 1000)); last = now
    renderer.shadowMap.needsUpdate = true; ctl.update(); renderer.render(scene, cam)
    let tris = 0
    obj.traverse((o) => { const m = o as THREE.InstancedMesh; if (m.isMesh && m.visible) tris += ((m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3) * (m.isInstancedMesh ? m.count : 1) })
    info.textContent = `${file}/${name}\n${Math.round(tris).toLocaleString()} triangles\n${size.x.toFixed(2)} x ${size.y.toFixed(2)} x ${size.z.toFixed(2)} m (z ${box.min.z.toFixed(2)}..${box.max.z.toFixed(2)})\nbuilt in ${ms.toFixed(0)} ms`
    state.__lab = { ready: true, tris: Math.round(tris), calls: renderer.info.render.calls, size: size.toArray() }
    requestAnimationFrame(loop)
  }
  loop()
}
main().catch((e: Error) => { info.textContent = String(e.stack ?? e); state.__lab = { ready: true, tris: 0, calls: 0, error: String(e) } })
