/**
 * Films the README clips, every feature from sign-in to analytics, from a running ARCADIA stack with
 * the system Chrome (GPU, no window), then renders WebP + MP4 pairs into docs/media/ (leaves and grass
 * make a GIF ten times the size). Says how long each picture stood still. Needs a live farm,
 * puppeteer-core (frontend devDependency) and ffmpeg.
 *
 *   cd frontend && ARCADIA_URL=http://localhost:8081 node scripts/capture_media.mjs [clip ...]
 *
 * Signs in with ARCADIA_USER / ARCADIA_PASSWORD (default: the demo account Admin / @dm1n). Films in
 * the simulation sandbox, fast-forwarded until the crop stands in the beds, at midday; restores the
 * real-time timeline and the chaos engine afterwards. The farm-setup clip creates and deletes a
 * second farm next to the live one.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = process.env.ARCADIA_URL ?? 'http://localhost:8081'
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome'
const OUT = fileURLToPath(new URL('../../docs/media/', import.meta.url))
const W = 1280, H = 740
mkdirSync(OUT, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ API with the session cookie
let cookie = ''
const api = async (method, path, body) => {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined })
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
  return r.json()
}
const USER = process.env.ARCADIA_USER ?? 'Admin', PASS = process.env.ARCADIA_PASSWORD ?? '@dm1n'
{
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASS }) })
  if (r.ok) cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]
  else if (r.status !== 404) throw new Error(`login failed: ${r.status} ${await r.text()}`)
}

// ------------------------------------------------------------------ browser
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: !process.env.HEADFUL, protocolTimeout: 240000, defaultViewport: { width: W, height: H },
  userDataDir: `/tmp/arcadia-capture-${process.pid}`,
  args: [`--window-size=${W},${H + 80}`, '--window-position=40,40', '--no-first-run', '--disable-infobars', '--hide-scrollbars', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'],
})
let page
// a WebGL tab can crash under screencast + screenshot load: (re)open the dashboard in a fresh tab
const openPage = async () => {
  const olds = await browser.pages()
  page = await browser.newPage()                                   // open the new tab first: a browser with no tabs quits
  for (const old of olds) { try { if (!old.isClosed()) await old.close() } catch { /* gone */ } }
  await page.setViewport({ width: W, height: H })
  page.on('dialog', (d) => d.accept())
  if (cookie) { const [name, value] = cookie.split('='); await page.setCookie({ name, value, url: BASE }) }
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await sleep(2500)
  await page.addStyleTag({ content: '.capture-hide{display:none!important}' }).catch(() => {})
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === 'Later'); b?.click() }).catch(() => {})   // an incident modal left over from before
}
await openPage()
const alive = async () => { if (!page || page.isClosed()) { console.warn('  (tab gone: reopening)'); await openPage() } }
const still = async (name) => { try { await alive(); await page.screenshot({ path: `${OUT}${name}.jpg`, type: 'jpeg', quality: 88 }) } catch (e) { console.warn(`  (still ${name} failed: ${e.message})`); await openPage() } }

const view = async (k, ms = 1500) => { await page.evaluate((k) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })), k); await sleep(ms) }
const tidy = () => page.evaluate(() => { for (const el of document.querySelectorAll('span.mono')) if (/fps/.test(el.textContent ?? '')) el.parentElement?.classList.add('capture-hide') })
/** Camera mode and tracked robot through the twin's toolbar (buttons by exact text), verified on the breadcrumb; the key is the fallback. */
const cam = async (mode, ms = 1500) => {
  const label = { o: 'Map', t: 'Top', f: 'Follow', p: 'POV' }[mode]
  for (let i = 0; i < 3; i++) {
    await page.evaluate((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === l); b?.click() }, label)
    await sleep(400)
    const ok = await page.evaluate((l) => [...document.querySelectorAll('div')].some((d) => ['3D twin', 'Sensor view'].some((v) => (d.textContent ?? '').trim().startsWith(`${v} · ${l}`))), label)
    if (ok) break
    await page.evaluate((k) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })), mode); await sleep(400)
  }
  await sleep(ms)
}
const track = async (robotId, ms = 600) => {
  await page.evaluate((id) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === id); b?.click() }, robotId)
  await sleep(ms)
}
/** Inputs synthesised inside the page (DOM events), so they take effect at once even if CDP input dispatch stalls. */
const key = async (k, ms = 150, mods = {}) => { await page.evaluate((k, mods) => { window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...mods })) }, k, mods); await sleep(ms) }
const canvasEvt = async (type, x, y, init = {}) => page.evaluate((type, x, y, init) => {
  const c = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0]
  if (!c) return false
  const r = c.getBoundingClientRect()
  const common = { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, ...init }
  c.dispatchEvent(type === 'wheel' ? new WheelEvent('wheel', common) : type === 'contextmenu' || type === 'dblclick' ? new MouseEvent(type, common) : new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...common }))
  return true
}, type, x, y, init)
// x, y are relative to the 3D canvas
const lclick = async (x, y, ms = 400) => { await canvasEvt('pointerdown', x, y, { button: 0, buttons: 1 }); await canvasEvt('pointerup', x, y, { button: 0, buttons: 0 }); await sleep(ms) }
const rclick = async (x, y, ms = 400, shift = false) => { await canvasEvt('pointerdown', x, y, { button: 2, buttons: 2, shiftKey: shift }); await canvasEvt('pointerup', x, y, { button: 2, buttons: 0, shiftKey: shift }); await canvasEvt('contextmenu', x, y, { button: 2, shiftKey: shift }); await sleep(ms) }
const hover = async (x, y, ms = 300) => { await canvasEvt('pointermove', x, y, { buttons: 0 }); await sleep(ms) }
const zoom = async (x, y, dy, ticks = 1, ms = 80) => { for (let i = 0; i < ticks; i++) { await canvasEvt('wheel', x, y, { deltaY: dy, deltaMode: 0 }); await sleep(ms) } }
const typeInto = async (selector, text, perChar = 60) => {   // React-compatible typing: native value setter + input event, one character at a time
  for (let i = 1; i <= text.length; i++) {
    await page.evaluate((sel, v) => { const el = document.querySelector(sel); if (!el) return; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }, selector, text.slice(0, i))
    await sleep(perChar)
  }
}
const mapClick = async (x, y, ms = 700) => {   // a click on the satellite map, synthesised on MapLibre's canvas (page coordinates)
  await page.evaluate((x, y) => {
    const c = document.querySelector('.maplibregl-canvas'); if (!c) return
    for (const t of ['mousedown', 'mouseup', 'click']) c.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: t === 'mousedown' ? 1 : 0 }))
  }, x, y)
  await sleep(ms)
}
const scrollPanel = async (selector, to, ms = 1500) => { await page.evaluate((sel, to) => { const el = document.querySelector(sel); if (el) el.scrollTo({ top: to, behavior: 'smooth' }) }, selector, to); await sleep(ms) }
const clickText = async (text, tag = 'button') => {
  const ok = await page.evaluate((text, tag) => {
    const el = [...document.querySelectorAll(tag)].find((e) => e.textContent?.trim().startsWith(text))
    if (!el) return false
    el.click(); return true
  }, text, tag)
  if (!ok) console.warn(`  (no ${tag} "${text}")`)
  return ok
}
const waitText = async (text, tag = 'button', timeout = 300000) => {
  await page.waitForFunction((text, tag) => [...document.querySelectorAll(tag)].some((e) => e.textContent?.trim().startsWith(text)), { timeout, polling: 1000 }, text, tag)
}
const drag = async (x0, y0, x1, y1, ms = 2000, steps = 60) => {
  await page.mouse.move(x0, y0); await page.mouse.down()
  for (let i = 1; i <= steps; i++) { await page.mouse.move(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await sleep(ms / steps) }
  await page.mouse.up()
}
const wheel = async (x, y, dy, ticks = 1) => { await page.mouse.move(x, y); for (let i = 0; i < ticks; i++) { await page.mouse.wheel({ deltaY: dy }); await sleep(80) } }
/** Recorder: Chrome's own frame stream (30 frames a second of a moving picture, none while nothing
 * changes), each frame stamped with the time it was shown and assembled by ffmpeg with those exact
 * durations, so a clip always runs as long as what it films. `pace(n)` plays what follows n times
 * faster: a drawing at its own speed, then the long drive after it. */
let rate = 1
const pace = (n) => { rate = n }
const grab = async (pg, name, fn, { speed = 1, max = 12, width = 640, budget = 2.6e6 } = {}) => {
  console.log(`▶ ${name}`)
  const dir = `${tmpdir()}/arcadia-frames-${process.pid}-${name}`
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const frames = [], every = speed > 2 ? 6 : 2
  rate = speed
  let failed = null
  const cdp = await pg.createCDPSession()
  cdp.on('Page.screencastFrame', (e) => {
    const f = `f${String(frames.length).padStart(5, '0')}.jpg`
    writeFileSync(`${dir}/${f}`, Buffer.from(e.data, 'base64')); frames.push({ f, t: e.metadata.timestamp * 1000, rate })
    cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: W, maxHeight: H, everyNthFrame: every })
  try { await fn() } catch (e) { console.warn(`  (${name} failed: ${e.message})`) }
  await cdp.send('Page.stopScreencast').catch((e) => { failed = e })
  await cdp.detach().catch(() => {})
  const t0 = frames[0]?.t ?? 0
  for (const fr of frames) fr.t -= t0
  frames.push({ f: null, t: Math.max(Date.now() - t0, (frames.at(-1)?.t ?? 0) + 30) })
  if (failed || frames.length < 3) { console.warn(`  (${name}: no usable frames${failed ? `: ${failed.message}` : ''})`); rmSync(dir, { recursive: true, force: true }); if (pg === page) await openPage(); return }
  // ffmpeg concat demuxer: each frame shown for the real time until the next one, divided by `speed`
  // (a sped-up stretch has more frames than can be shown: those that would last under 1/40 s are left out)
  const shown = []
  let clock = 0
  frames.slice(0, -1).forEach((fr, i) => { if (!shown.length || clock - shown.at(-1).at >= 0.025) shown.push({ f: fr.f, at: clock }); clock += (frames[i + 1].t - fr.t) / 1000 / fr.rate })
  const list = shown.map((x, i) => `file '${dir}/${x.f}'\nduration ${((shown[i + 1]?.at ?? Math.max(clock, x.at + 0.03)) - x.at).toFixed(4)}`).join('\n') + `\nfile '${dir}/${shown.at(-1).f}'\n`
  writeFileSync(`${dir}/list.txt`, list)
  try {
    for (const [q, fps, k] of [[64, 15, 1], [54, 15, 1], [44, 15, 1], [34, 15, 1], [30, 12, 1], [28, 12, 0.88], [24, 10, 0.88]]) {                        // the README loads all of them: a few MB each at most
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-t', String(max), '-vf', `fps=${fps},scale=${Math.round(width * k)}:-1:flags=lanczos`, '-c:v', 'libwebp_anim', '-quality', String(q), '-compression_level', '5', '-loop', '0', `${OUT}${name}.webp`])
      if (statSync(`${OUT}${name}.webp`).size < budget) break
    }
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-vf', 'fps=30,scale=1280:-2', '-c:v', 'libx264', '-preset', 'slow', '-crf', '28', '-maxrate', '3500k', '-bufsize', '7M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${OUT}${name}.mp4`])
    // a clip that does not move is no clip: add up the stretches of over a second in which nothing changed
    const log = spawnSync('ffmpeg', ['-hide_banner', '-i', `${OUT}${name}.mp4`, '-vf', 'freezedetect=n=0.0005:d=1', '-f', 'null', '-']).stderr.toString()
    const still = [...log.matchAll(/freeze_duration: ([\d.]+)/g)].reduce((a, m) => a + Number(m[1]), 0), sec = frames[frames.length - 1].t / 1000
    console.log(`  ${frames.length - 1} frames in ${sec.toFixed(1)} s (${((frames.length - 1) / sec).toFixed(1)} fps) · still for ${still.toFixed(1)} s of ${clock.toFixed(1)} · webp ${(statSync(`${OUT}${name}.webp`).size / 1e6).toFixed(1)} MB, mp4 ${(statSync(`${OUT}${name}.mp4`).size / 1e6).toFixed(1)} MB`)
  } catch (e) { console.warn(`  (${name}: encode failed: ${String(e.message).split('\n')[0]})`) }
  rmSync(dir, { recursive: true, force: true })
}
const record = async (name, fn, opts) => { await alive(); await grab(page, name, fn, opts) }

// ------------------------------------------------------------------ scene preparation
const wanted = new Set(process.argv.slice(2))
const want = (n) => wanted.size === 0 || wanted.has(n)
const chaos = await api('GET', '/chaos/config')
await api('PUT', '/chaos/config', { ...chaos, enabled: false })
const fleet = await api('GET', '/fleet')
const gaia = fleet.find((r) => r.type === 'seeder_ugv')?.id ?? 'ugv-1'
const helios = fleet.find((r) => r.type === 'scout_uav')?.id ?? 'uav-1'
const atlas = fleet.find((r) => r.type === 'logistics_agv')?.id ?? 'agv-1'
const farms = await api('GET', '/farms')
const live = farms.find((f) => f.status === 'active')
if (!live) throw new Error('no live farm: run scripts/seed_demo.py first')

// a clean fleet: resolve open incidents (the tow takes a minute or two) and hand the units back to automation
const healFleet = async () => {
  const open = (await api('GET', '/incidents')).filter((i) => i.state !== 'resolved')
  for (const i of open) { if (i.state === 'open') await api('POST', `/incidents/${i.id}/ack`).catch(() => {}); if (i.state !== 'recovering') await api('POST', `/incidents/${i.id}/recover`).catch(() => {}) }
  for (let t = 0; t < 84; t++) {   // a tow to the repair station takes a few minutes
    const f = await api('GET', '/fleet')
    if (f.every((r) => !['stranded', 'fault', 'towed', 'towing', 'estop'].includes(r.status))) break
    await sleep(5000)
  }
  for (const r of await api('GET', '/fleet')) if (r.active) await api('POST', `/fleet/${r.id}/resume-auto`).catch(() => {})
}
// film in the sandbox with a grown crop, at midday
const growing = async () => Object.values(await api('GET', '/world/field_state')).filter((v) => v[0] > 0.3).length
const midday = async () => {
  await api('POST', '/world/clock', { day_seconds: 60, paused: false })
  for (let i = 0; i < 120; i++) { const h = (await api('GET', '/world/state')).clock.hour; if (h >= 10.5 && h <= 15.5) break; await sleep(1000) }
  await api('POST', '/world/clock', { paused: true })
}
await api('POST', '/world/mode', { mode: 'simulation' })
if (await growing() < 150) {
  console.log('growing the crop in the sandbox (3 s per day)…')
  await api('POST', '/world/clock', { day_seconds: 3 })
  for (let i = 0; i < 200 && (await growing()) < 150; i++) await sleep(10000)
}
await midday()
console.log(`crop stage: ${await growing()} sections growing`)
await healFleet()
await openPage()
const world = await api('GET', '/world/active')
/** Send a unit round sections of the field that lie near the point (x, y), again and again. */
const onPatrol = new Set()
const patrol = async (id, x, y, reach = 60) => {
  if (onPatrol.has(id) && (await where(id)).status === 'active') return
  onPatrol.add(id)
  const near = world.sections.filter((s) => Math.hypot(s.x - x, s.y - y) < reach), far = (dx, dy) => near.reduce((a, s) => (s.x * dx + s.y * dy > a.x * dx + a.y * dy ? s : a), near[0])
  await api('POST', `/fleet/${id}/route`, { waypoints: [far(-1, 1), far(1, 1), far(1, -1), far(-1, -1)].map((s) => ({ x: s.x, y: s.y })), loop: true, kind: 'patrol', note: 'media' }).catch((e) => console.warn(`  (patrol ${id}: ${e.message})`))
}
const where = async (id) => (await api('GET', '/fleet')).find((r) => r.id === id)
const home = world.infrastructure.find((s) => s.id === 'dock-1') ?? world.infrastructure[0]
/** Wait until a unit is among the beds (not on the headland), driving along a lane. */
const inField = async (id) => {
  const xs = world.sections.map((s) => s.x), x1 = Math.max(...xs) - 4
  let last = await where(id)
  for (let t = 0; t < 150; t++) { await sleep(1000); const r = await where(id); if (r.x < x1 && Math.abs(r.x - last.x) > 0.5) return; last = r }
  console.warn(`  (${id} is not among the beds)`)
}
/** The map camera rides along with a unit while it zooms to a distance in metres. */
const trail = async (id, metres, ms) => { await page.evaluate((id, d, ms) => new Promise((done) => {
  const e = window.__twin, r = e.rig, at = e.bodies.get(id).group.position, t0 = performance.now(), off = r.camera.position.clone().sub(r.controls.target), a = off.length()
  const f = (t) => { const k = Math.min(1, (t - t0) / ms), q = k * k * (3 - 2 * k); r.focusOn(at.x, at.y); r.camera.position.copy(r.controls.target).add(off.clone().setLength(a + (d - a) * q)); if (k < 1) requestAnimationFrame(f); else done() }
  requestAnimationFrame(f) }), id, metres, ms) }
/** Zoom the map camera to a distance in metres, smoothly, on what it looks at. */
const glide = async (metres, ms = 1500) => { await page.evaluate((d, ms) => new Promise((done) => {
  const r = window.__twin.rig, t0 = performance.now(), off = r.camera.position.clone().sub(r.controls.target), a = off.length()
  const f = (t) => { const k = Math.min(1, (t - t0) / ms), e = k * k * (3 - 2 * k); r.camera.position.copy(r.controls.target).add(off.clone().setLength(a + (d - a) * e)); if (k < 1) requestAnimationFrame(f); else done() }
  requestAnimationFrame(f) }), metres, ms) }

/** Open a view with the map camera, loaded and settled, before the recorder starts. */
const stage = async (v) => { await openPage(); await view(v, 6000); await tidy(); await cam('o', 800) }
/** Put the map camera over a unit (or a point beside it), so the clip has somebody in it. */
const lookAt = async (id, metres, dx = 0, dy = 0, ms = 0) => {
  const g = await where(id); await page.evaluate((x, y) => window.__twin.rig.focusOn(x, y), g.x + dx, g.y + dy); await glide(metres, Math.max(100, ms))
}
/** Drive the map camera sideways over the farm, smoothly, by metres. */
const pan = async (dx, dy, ms) => { await page.evaluate((dx, dy, ms) => new Promise((done) => {
  const r = window.__twin.rig, x = r.controls.target.x, y = r.controls.target.y, t0 = performance.now()
  const f = (t) => { const k = Math.min(1, (t - t0) / ms), e = k * k * (3 - 2 * k); r.focusOn(x + dx * e, y + dy * e); if (k < 1) requestAnimationFrame(f); else done() }
  requestAnimationFrame(f) }), dx, dy, ms) }
/** Keep the map camera over a unit until `letGo()`. */
const ride = async (id) => { await page.evaluate((id) => {
  const e = window.__twin; window.__ride = id
  const f = () => { if (window.__ride !== id) return; const at = e.bodies.get(id).group.position; e.rig.focusOn(at.x, at.y); requestAnimationFrame(f) }
  requestAnimationFrame(f) }, id) }
const letGo = async () => { await page.evaluate(() => { window.__ride = null }) }
/** Where a point of the ground is on the canvas, in pixels. */
const groundPx = async (x, y, by) => page.evaluate((x, y, by) => {
  const e = window.__twin, c = document.querySelector('canvas[data-engine]').getBoundingClientRect(), v = e.bodies.get(by).group.position.clone()
  v.x = x; v.y = y; v.project(e.rig.camera)
  return [(v.x + 1) / 2 * c.width, (1 - v.y) / 2 * c.height]
}, x, y, by)
/** Where a unit is on the canvas, in pixels. */
const onScreen = async (id) => page.evaluate((id) => {
  const e = window.__twin, c = document.querySelector('canvas[data-engine]').getBoundingClientRect(), v = e.bodies.get(id).group.position.clone().project(e.rig.camera)
  return [(v.x + 1) / 2 * c.width, (1 - v.y) / 2 * c.height]
}, id)

// the canvas of the 3D twin (its page box) and a point on the ground near the bottom middle of it
const twinBox = async () => (await page.$('canvas[data-engine], .relative.h-full.w-full canvas, canvas'))?.boundingBox() ?? { x: 400, y: 100, width: 1000, height: 600 }

try {
  // ---------------------------------------------------------------- 00 the opening picture: the map, the rover at work, the drone's view
  if (want('00-overview')) {
    await patrol(gaia, home.x - 60, home.y - 20); await patrol(helios, 40, 40, 90); await inField(gaia)
    await view('4', 5000); await tidy(); await track(gaia, 500); await cam('o', 1500)
    await record('00-overview', async () => {
      const g = await where(gaia)
      await page.evaluate((x, y) => window.__twin.rig.focusOn(x, y), g.x, g.y); await sleep(500)
      await glide(26, 3000)
      await cam('f', 4000)
      await track(helios, 100); await cam('p', 3500)
      await track(gaia, 100); await cam('f', 1200); await key('v', 4500)            // and the same farm as its sensors measure it
    }, { max: 19, width: 760, budget: 5e6 })
    await key('v', 800); await track(gaia, 300); await cam('f', 3000); await still('hero-twin')
    onPatrol.delete(helios); await api('POST', `/fleet/${helios}/return-home`).catch(() => {}); await api('POST', `/fleet/${helios}/resume-auto`)
  }

  // ---------------------------------------------------------------- 01 sign-in (a clean browser context: no session)
  if (want('01-sign-in')) {
    await api('POST', '/world/clock', { paused: true })
    const ctx = await browser.createBrowserContext()
    const p2 = await ctx.newPage(); await p2.setViewport({ width: W, height: H })
    await p2.goto(BASE, { waitUntil: 'networkidle2' }); await sleep(1200)
    const typeIn = async (sel, text) => { for (let i = 1; i <= text.length; i++) { await p2.evaluate((s, v) => { const el = document.querySelector(s); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }, sel, text.slice(0, i)); await sleep(70) } }
    await grab(p2, '01-sign-in', async () => {
      await sleep(800)
      await typeIn('input[autocomplete="username"]', USER); await sleep(300)
      await typeIn('input[type="password"]', PASS); await sleep(400)
      await p2.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === 'Sign in'); b?.click() })
      await sleep(700); pace(6)                                                // the farm is being built
      await p2.waitForFunction(() => !!window.__twin, { timeout: 30000 }); await sleep(2500); pace(1); await sleep(4500)
    })
    await p2.close(); await ctx.close()
  }

  // ---------------------------------------------------------------- 02 the farm, live, in 3D (Farm view with the finished wizard)
  if (want('02-farm-live')) {
    await patrol(gaia, home.x - 60, home.y - 20); await inField(gaia); await stage('1'); await lookAt(gaia, 55)
    await still('setup-wizard')
    await record('02-farm-live', async () => { await trail(gaia, 18, 5000); await trail(gaia, 18, 2500); await trail(gaia, 48, 4000) })
  }

  // ---------------------------------------------------------------- 03 operations map: pan, zoom, pick a unit
  if (want('03-operations-map')) {
    await patrol(gaia, home.x - 60, home.y - 20); await inField(gaia); await stage('3'); await lookAt(gaia, 60)
    await still('hero-operations')
    await page.evaluate((x, y) => window.__twin.rig.focusOn(x, y), home.x - 12, home.y - 6); await sleep(1500)
    await record('03-operations-map', async () => {
      const g = await where(gaia)                                              // from the yard and its hedges over the beds to Gaia
      await sleep(1200); await pan(g.x - home.x, g.y - home.y, 4000)
      await trail(gaia, 16, 2500); await track(gaia, 0); await trail(gaia, 16, 3500)
    })
  }

  // ---------------------------------------------------------------- 04 RTS orders: right-click to move, shift+right-click waypoints, Patrol
  if (want('04-rts-orders')) {
    await patrol(gaia, home.x - 60, home.y - 20); await inField(gaia); await stage('3'); await lookAt(gaia, 30); await track(gaia, 800)
    onPatrol.delete(gaia)
    await record('04-rts-orders', async () => {
      await sleep(1500)
      const [x, y] = await onScreen(gaia)
      await rclick(x > 430 ? x - 260 : x + 260, y, 11000)                       // go there
      const [x2, y2] = await onScreen(gaia)
      for (const [dx, dy] of [[-150, -110], [150, -110], [150, 0]]) await rclick(x2 + dx, y2 + dy, 1500, true)
      await clickText('Patrol', 'button'); await sleep(12000)
    }, { speed: 2, max: 16 })
  }

  // ---------------------------------------------------------------- 05 a task on a bed: Sow -> click a bed section
  if (want('05-task-on-bed')) {
    await patrol(gaia, home.x - 60, home.y - 20); await inField(gaia); await api('POST', `/fleet/${gaia}/stop`); await stage('3'); await lookAt(gaia, 32); await track(gaia, 1000)
    onPatrol.delete(gaia)
    await record('05-task-on-bed', async () => {
      await sleep(600)
      await clickText('Fertilise', 'button'); await sleep(1000)
      const [x, y] = await onScreen(gaia)
      const target = [x - 150, y - 60]
      await hover(...target, 700)
      await lclick(...target, 3000)                                             // the beacon drops on the section
      await cam('f', 7000)                                                      // Gaia sets off along the lanes
    }, { max: 14 })
  }

  // ---------------------------------------------------------------- 06 keep-out zone drawn on the ground
  // the cross-lanes are far apart, so the way round is long: the camera rides along and the drive is sped up
  if (want('06-keepout-zone')) {
    const xs = world.tracks.filter((t) => t.kind === 'alley').map((t) => t.coords[0][0]).sort((a, b) => a - b), [west, east] = xs
    const lane = world.sections.map((q) => q.passes[0]).filter((q) => Math.min(q.start[0], q.end[0]) > west && Math.max(q.start[0], q.end[0]) < east)
      .map((q) => q.lane).sort((a, b) => Math.abs(a + 36) - Math.abs(b + 36))[0]
    onPatrol.delete(gaia)
    const goto = (x, y) => api('POST', `/fleet/${gaia}/route`, { waypoints: [{ x, y }], loop: false, kind: 'goto', note: 'media' })
    const near = async (x, y, s) => { for (let t = 0; t < s; t++) { const g = await where(gaia); if (Math.hypot(g.x - x, g.y - y) < 1.5) return true; await sleep(1000) } return false }
    await goto(west + 6, lane)
    if (!await near(west + 6, lane, 300)) console.warn('  (06: Gaia did not reach the start)')
    await api('POST', `/fleet/${gaia}/stop`)                                   // held by the operator: automation gives it no new job
    await sleep(2000); await stage('3'); await lookAt(gaia, 42, 8, -2); await track(gaia, 500)
    let arrived = false
    await record('06-keepout-zone', async () => {
      await clickText('Zones', 'button'); await sleep(700)
      await clickText('Draw keep-out', 'button'); await sleep(700)
      for (const [x, y] of [[west + 15, lane + 3], [west + 27, lane + 3], [west + 27, lane - 3], [west + 15, lane - 3]]) await lclick(...await groundPx(x, y, gaia), 550)
      await key('Enter', 1500)
      await pan(75, 0, 2000)                                                   // along the same lane, to the far side of the zone...
      await rclick(...await groundPx(east - 14, lane, gaia), 1200)              // ...and the order: go there
      await lookAt(gaia, 42, 6, 0, 600)
      await ride(gaia); pace(8)
      arrived = await near(east - 14, lane, 240)                               // round the zone by the next lane
      pace(1); await sleep(1500); await letGo()
    }, { max: 24 })
    if (!arrived) console.warn('  (06: Gaia did not arrive at the far side)')
  }
  for (const z of await api('GET', '/zones')) await api('DELETE', `/zones/${z.id}`).catch(() => {})

  // ---------------------------------------------------------------- 07 fleet emergency stop
  if (want('07-estop')) { await patrol(gaia, home.x - 60, home.y - 20); await inField(gaia); await stage('3'); await track(gaia, 500); await cam('f', 2500) }
  if (want('07-estop')) await record('07-estop', async () => {
    onPatrol.clear()
    await sleep(3000)                                                          // Gaia is driving...
    await clickText('E-STOP', 'button'); await sleep(4000)                     // ...and stands
    await clickText('STOPPED', 'button'); await sleep(3500)
  })
  await api('POST', '/fleet/estop/release').catch(() => {})

  // ---------------------------------------------------------------- 08 twin cameras: map, top, follow, POV
  if (want('08-twin-cameras') || want('09-lidar')) { await patrol(gaia, home.x - 60, home.y - 20); await patrol(helios, 40, 40, 90); await inField(gaia) }
  if (want('08-twin-cameras')) { await stage('4'); await lookAt(gaia, 40) }
  if (want('08-twin-cameras')) await record('08-twin-cameras', async () => {
    await glide(26, 2200)
    await cam('t', 2000)
    await track(gaia, 200); await cam('f', 3200)
    await track(helios, 200); await cam('p', 3800)
  }, { max: 14 })

  // ---------------------------------------------------------------- 09 LiDAR: the rover's scan, bird's-eye panel, per-object detections
  if (want('09-lidar')) {   // along the hedge and into the yard: beds on one side, trees, the dock and parked robots ahead
    onPatrol.delete(gaia)
    const go = (x, y) => api('POST', `/fleet/${gaia}/route`, { waypoints: [{ x, y }], loop: false, kind: 'goto', note: 'media' })
    const edge = Math.max(...world.tracks.filter((t) => t.kind === 'headland').flatMap((t) => t.coords.map((c) => c[0]))), y0 = home.y - 50
    await go(edge, y0)
    for (let t = 0; t < 300; t++) { const g = await where(gaia); if (Math.hypot(g.x - edge, g.y - y0) < 2) break; await sleep(1000) }
    await api('POST', `/fleet/${gaia}/stop`); await stage('4'); await track(gaia, 400); await cam('f', 3000)
    await go(home.x, home.y); await sleep(12000)
  }
  if (want('09-lidar')) await record('09-lidar', async () => { await sleep(8000); await cam('p', 6000) }, { max: 15 })
  if (want('09-lidar')) { await cam('f', 500); await key('v', 5000); await still('hero-sensor'); await key('v', 500) }

  // ---------------------------------------------------------------- 09b sensor view: the world goes dark, only readings stay
  if (want('09b-sensor-view')) {
    await patrol(helios, home.x - 50, home.y, 60)
    onPatrol.delete(gaia)
    const edge = Math.max(...world.tracks.filter((t) => t.kind === 'headland').flatMap((t) => t.coords.map((c) => c[0])))
    await api('POST', `/fleet/${gaia}/route`, { waypoints: [{ x: edge, y: home.y - 50 }, { x: home.x, y: home.y }], loop: true, kind: 'patrol', note: 'media' })
    await sleep(15000)
    await stage('4'); await track(gaia, 400); await cam('f', 2500)
  }
  if (want('09b-sensor-view')) await record('09b-sensor-view', async () => {
    await sleep(1500); await key('v', 5500)
    await cam('p', 3000); await cam('o', 3500)
    await track(helios, 100); await cam('f', 3000)
  }, { max: 18, width: 1000, budget: 6e6 })   // full width in the README
  if (want('09b-sensor-view')) await key('v', 500)

  // ---------------------------------------------------------------- 10 world model + sandbox scenario
  if (want('10-world-model')) await view('2', 3500)
  if (want('10-world-model')) await record('10-world-model', async () => {
    await sleep(3000); await scrollPanel('.scroll', 420, 4000)
    await clickText('Drought', 'button'); await sleep(2500)                    // the scenario lab: no rain...
    await clickText('Irrigation failure', 'button'); await sleep(3500)         // ...and the pump down
    await scrollPanel('.scroll', 0, 3000)
    await api('POST', '/world/clock', { day_seconds: 3, paused: false }); await sleep(42000)   // two weeks go by
  }, { speed: 4, max: 15 })
  await api('POST', '/world/clock', { paused: true })
  await midday()

  // ---------------------------------------------------------------- 11 breakdown and tow recovery
  if (want('11-chaos-recovery')) {
    const spot = { x: -105, y: -20 }
    await api('POST', `/fleet/${gaia}/return-home`).catch(() => {})
    for (let t = 0; t < 150 && (await where(gaia)).battery_pct < 80; t++) await sleep(2000)
    await api('POST', `/fleet/${gaia}/route`, { waypoints: [spot], loop: false, kind: 'goto', note: 'media' })
    for (let t = 0; t < 200; t++) { const g = await where(gaia); if (Math.hypot(g.x - spot.x, g.y - spot.y) < 30) break; await sleep(2000) }
    await view('3', 5000); await tidy()
    await track(gaia, 500); await cam('f', 2500)
    const until = async (ok, s) => { for (let i = 0; i < s; i++) { if (ok(await where(gaia), await where(atlas))) return true; await sleep(1000) } return false }
    await record('11-chaos-recovery', async () => {
      await sleep(5000)
      await api('POST', '/chaos/inject', { robot_id: gaia, kind: 'motor_jam' }); await sleep(12000)   // the incident card
      await clickText('Dispatch tow', 'button'); await sleep(5000)
      await view('4', 2500); await tidy()
      await track(atlas, 300)
      await cam('f', 500)
      await until((g, a) => Math.hypot(g.x - a.x, g.y - a.y) < 12, 110)          // Atlas drives out to it...
      await cam('o', 300); await trail(gaia, 18, 4000)                            // ...hitches it...
      await until((g) => g.status === 'towed', 40); await trail(gaia, 18, 8000)
      await cam('f', 500); await until((g) => g.status !== 'towed', 60)   // ...and takes it in (then Atlas powers down and the camera would leave it)
    }, { speed: 6, max: 26, budget: 4e6 })
    await healFleet()
  }

  // ---------------------------------------------------------------- 12 alerts: incidents, anomalies, audit log, user accounts
  if (want('12-alerts-audit-users')) await view('5', 4000)
  if (want('12-alerts-audit-users')) await record('12-alerts-audit-users', async () => {
    await sleep(700)
    await clickText('UAV localisation glitch', 'button'); await sleep(4000)       // a fault, its incident...
    await clickText('Remote reset', 'button'); await sleep(3000)                 // ...and the operator's answer
    await typeInto('input[placeholder="username"]', 'agronomist')
    await typeInto('input[placeholder="password (8+)"]', 'field-demo-2026', 50)
    await sleep(500); await clickText('Add', 'button'); await sleep(3500)
  })
  for (const u of await api('GET', '/auth/users').catch(() => [])) if (u.username === 'agronomist') await api('DELETE', `/auth/users/${u.id}`).catch(() => {})

  // ---------------------------------------------------------------- 13 field data in and out: import a KML boundary, export GeoJSON / CSV
  if (want('13-import-export')) {
    const kmlDir = mkdtempSync(`${tmpdir()}/arcadia-kml-`), kml = `${kmlDir}/East Field.kml`
    writeFileSync(kml, '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>East Field</name><Polygon><outerBoundaryIs><LinearRing><coordinates>-120.2500,36.9245,0 -120.2462,36.9245,0 -120.2462,36.9287,0 -120.2500,36.9287,0 -120.2500,36.9245,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>')
    await record('13-import-export', async () => {
      await view('1', 3000)
      await clickText('Field boundary', 'button'); await sleep(2500)        // the export buttons: GeoJSON and CSV
      await clickText('GeoJSON', 'a'); await sleep(900); await clickText('CSV', 'a'); await sleep(1200)
      await page.select('select', ''); await sleep(2500)                   // + New farm: the map
      const input = await page.$('input[type="file"]')
      if (input) { await input.uploadFile(kml); await sleep(6000) }
    })
    rmSync(kmlDir, { recursive: true, force: true })
    await page.select('select', live.id); await sleep(2000)
  }

  // ---------------------------------------------------------------- 14 analytics
  if (want('14-analytics')) await view('6', 3500)
  if (want('14-analytics')) await record('14-analytics', async () => {
    await sleep(700)
    await scrollPanel('.scroll', 500, 2500); await sleep(1000)
    await scrollPanel('.scroll', 0, 2000)
  })

  // ---------------------------------------------------------------- 15 the farm wizard, start to finish, on a new field next door
  if (want('15-farm-wizard')) {
    await openPage(); await view('1', 4000)                                    // a fresh page: no boundary left over from an import
    await page.select('select', ''); await sleep(3500)
    await record('15-farm-wizard', async () => {
      const map = await page.$('.maplibregl-canvas')
      const b = (await map?.boundingBox()) ?? { x: 400, y: 100, width: 1000, height: 600 }
      await drag(b.x + b.width * 0.8, b.y + b.height * 0.6, b.x + b.width * 0.3, b.y + b.height * 0.6, 2500); await sleep(1200)   // the field next door
      const cx = b.x + b.width * 0.395, cy = b.y + b.height * 0.49, rx = b.width * 0.165, ry = b.height * 0.31   // the one field between its two roads
      await clickText('Draw field boundary', 'button'); await sleep(1200)
      for (const [dx, dy] of [[-1, -1], [1, -1], [1.02, 0.94], [-1, 1]]) await mapClick(cx + dx * rx, cy + dy * ry)
      await key('Enter', 1500)
      await page.waitForSelector('input.field', { timeout: 10000 }).catch(() => console.warn('  (no farm-name input: the boundary was not drawn)'))
      await typeInto('input.field', 'East Field'); await sleep(600)
      await clickText('Create farm and analyse', 'button'); await sleep(14000)   // site analysis starts: imagery, terrain, climate, soil
    }, { speed: 2 })
    await waitText('Optimise layout', 'button', 420000).catch(() => {})
  }
  if (want('15-farm-wizard') || want('15b-layout-and-crop')) {   // the second half: the layout appears in 3D, then the crop ranking
    const east = (await api('GET', '/farms')).find((f) => f.name === 'East Field' && f.status !== 'active')
    if (east) {
      await view('1', 1500)
      await page.select('select', east.id); await sleep(2500)
      await record('15b-layout-and-crop', async () => {
        await sleep(1500)
        await clickText('Optimise layout', 'button')                          // the wizard's own button (the plan takes a second)
        await sleep(1500); pace(8)                                            // the optimiser at work
        await page.waitForFunction(() => window.__twin?.ready ?? !!window.__twin, { timeout: 60000 }); pace(2); await sleep(5000)   // the planned field in 3D
        await glide(35, 3000); const [tx, ty] = await page.evaluate(() => { const t = window.__twin.rig.controls.target; return [t.x, t.y] }), k = Math.min(1, 50 / Math.hypot(tx, ty))
        await pan(-tx * k, -ty * k, 5000)                                     // over the beds, towards the middle of the field
        await waitText('Processing tomato', 'span', 180000).catch(() => {}); await sleep(1500)   // the Monte Carlo crop ranking
        await scrollPanel('.scroll', 400, 2500)
        await clickText('Use Processing tomato', 'button'); await sleep(9000)                    // and the field in that crop
      }, { speed: 2, max: 16 })
      await api('DELETE', `/farms/${east.id}`).catch(() => {})
      await page.select('select', live.id); await sleep(1500)
    } else console.warn('  (no East Field to lay out)')
  }


  // ---------------------------------------------------------------- the crops, side by side: this browser is told what is growing, the farm itself is left alone
  if (want('crops')) {
    await view('4', 5000); await cam('o', 1000)
    await page.evaluate(() => { const c = document.querySelector('canvas[data-engine]'); for (const e of c.parentElement.parentElement.children) if (!e.contains(c)) e.classList.add('capture-hide'); for (const b of window.__twin.bodies.values()) b.group.visible = false })
    const looks = { maize: [2.2, 0.2, 0.55, 0.17], wheat: [0.9, 0.9, 0.78, 0.4], soybean: [0.85, 0.2, 0.55, 0.17], tomato: [0.7, 0.8, 0.2, 0.14] }, tiles = []
    for (const [crop, look] of Object.entries(looks)) {
      await page.evaluate((crop, look) => {
        const t = window.__twin
        for (const s of t.world.sections) { t.farm.setSection(s.id, [0.05, 0.4, 0.3, 0.18, 0]); s.crop = crop; t.farm.setSection(s.id, [...look, 0]) }
        t.rig.focusOn(62, 40)
      }, crop, look)
      await glide(15, 300); await sleep(2500)
      const b = await (await page.$('canvas[data-engine]')).boundingBox(), w = Math.min(b.width, b.height * 1.6)
      tiles.push(`${tmpdir()}/arcadia-${crop}-${process.pid}.jpg`)
      await page.screenshot({ path: tiles.at(-1), type: 'jpeg', quality: 92, clip: { x: b.x + (b.width - w) / 2, y: b.y, width: w, height: w / 1.6 } })
    }
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...tiles.flatMap((f) => ['-i', f]), '-filter_complex', `${tiles.map((_, i) => `[${i}]scale=640:400[t${i}]`).join(';')};[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0+4_0|0_h0+4|w0+4_h0+4:fill=0x0b120e`, '-frames:v', '1', '-q:v', '3', `${OUT}crops.jpg`])
    for (const f of tiles) rmSync(f, { force: true })
    await openPage()
  }
} finally {
  await api('PUT', '/chaos/config', chaos).catch(() => {})
  if (!process.env.KEEP_SANDBOX) await api('POST', '/world/mode', { mode: 'realtime' }).catch(() => {})   // KEEP_SANDBOX=1: the grown crop is still there for the next run
  await browser.close()
  rmSync(`/tmp/arcadia-capture-${process.pid}`, { recursive: true, force: true })
}
console.log('done ->', OUT)
