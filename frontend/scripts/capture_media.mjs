/**
 * Records the README clips from a running ARCADIA stack with the system Chrome (GPU), then renders
 * GIF + MP4 pairs into docs/media/. Needs a live farm, puppeteer-core (frontend devDependency) and ffmpeg.
 *
 *   cd frontend && ARCADIA_URL=http://localhost:8081 node scripts/capture_media.mjs [clip ...]
 * Signs in with ARCADIA_USER / ARCADIA_PASSWORD (default: the demo account Admin / @dm1n).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const BASE = process.env.ARCADIA_URL ?? 'http://localhost:8081'
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome'
const OUT = fileURLToPath(new URL('../../docs/media/', import.meta.url))
const W = 1280, H = 740
mkdirSync(OUT, { recursive: true })

let cookie = ''
const api = async (method, path, body) => {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined })
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
  return r.json()
}
// sign in (the dashboard requires it by default) and hand the session cookie to the page too
{
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: process.env.ARCADIA_USER ?? 'Admin', password: process.env.ARCADIA_PASSWORD ?? '@dm1n' }) })
  if (r.ok) cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]
  else if (r.status !== 404) throw new Error(`login failed: ${r.status} ${await r.text()}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false, defaultViewport: { width: W, height: H },
  userDataDir: `/tmp/arcadia-capture-${process.pid}`,
  args: [`--window-size=${W},${H + 80}`, '--window-position=40,40', '--no-first-run', '--disable-infobars', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required'],
})
const page = (await browser.pages())[0] ?? (await browser.newPage())
await page.setViewport({ width: W, height: H })
if (cookie) { const [name, value] = cookie.split('='); await page.setCookie({ name, value, url: BASE }) }
await page.goto(BASE, { waitUntil: 'networkidle2' })
await sleep(2500)

const view = async (key, ms = 1500) => { await page.keyboard.press(key); await sleep(ms) }
const clickText = async (text, tag = 'button') => {
  const ok = await page.evaluate((text, tag) => {
    const el = [...document.querySelectorAll(tag)].find((e) => e.textContent?.trim().startsWith(text))
    if (!el) return false
    el.click(); return true
  }, text, tag)
  if (!ok) console.warn(`  (no ${tag} "${text}")`)
}
const drag = async (x0, y0, x1, y1, ms = 2000, steps = 60) => {
  await page.mouse.move(x0, y0); await page.mouse.down()
  for (let i = 1; i <= steps; i++) { await page.mouse.move(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await sleep(ms / steps) }
  await page.mouse.up()
}
const record = async (name, fn, { speed = 1 } = {}) => {
  console.log(`▶ ${name}`)
  const webm = `${OUT}${name}.webm`
  const rec = await page.screencast({ path: webm })
  try { await fn() } finally { await rec.stop() }
  const pts = speed === 1 ? '' : `setpts=${1 / speed}*PTS,`
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-vf', `${pts}fps=12,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4`, `${OUT}${name}.gif`])
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-vf', `${pts}fps=30,scale=1280:-2`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${OUT}${name}.mp4`])
  rmSync(webm)
}

const wanted = new Set(process.argv.slice(2))
const want = (n) => wanted.size === 0 || wanted.has(n)
const chaos = await api('GET', '/chaos/config')
await api('PUT', '/chaos/config', { ...chaos, enabled: false })

// A farm activated in winter has nothing growing: film in the simulation sandbox, fast-forwarded until
// the crop stands in the beds (the 3D twin draws the sandbox's fields while it is the active timeline).
const growing = async () => Object.values(await api('GET', '/world/field_state')).filter((v) => v[0] > 0.3).length   // sections with a canopy over 30 cm
await api('POST', '/world/mode', { mode: 'simulation' })
if (await growing() < 150) {
  console.log('growing the crop in the sandbox (3 s per day)…')
  await api('POST', '/world/clock', { day_seconds: 3 })
  for (let i = 0; i < 200 && (await growing()) < 150; i++) await sleep(10000)   // up to ~33 min: a winter start needs ~200 days
}
await api('POST', '/world/clock', { paused: true })
console.log(`crop stage: ${await growing()} sections growing`)
await page.reload({ waitUntil: 'networkidle2' }); await sleep(2500)
const fleet = await api('GET', '/fleet')
const gaia = fleet.find((r) => r.type === 'seeder_ugv')?.id ?? 'ugv-1'
const helios = fleet.find((r) => r.type === 'scout_uav')?.id ?? 'uav-1'
const atlas = fleet.find((r) => r.type === 'logistics_agv')?.id ?? 'agv-1'

try {
  if (want('01-site-setup')) {  // the wizard locks its steps once the farm is live: a still of the finished setup
    await view('1', 2500)
    await page.screenshot({ path: `${OUT}setup-wizard.png` })
  }
  if (want('02-operations')) await record('02-operations', async () => {   // the 3D farm with the RTS controls: select Gaia, right-click the ground
    await view('3', 5000)
    await drag(900, 380, 780, 430, 3000)                     // orbit a little, camera kept high
    await sleep(1000)
    await page.mouse.move(760, 400); await page.mouse.wheel({ deltaY: -250 }); await sleep(2000)
    await clickText(gaia, 'button'); await sleep(800)
    await page.mouse.click(760, 400, { button: 'right' }); await sleep(6000)
  })
  if (want('03-twin-overview')) await record('03-twin-overview', async () => {
    await view('4', 9000)
    await page.keyboard.press('o'); await sleep(500)
    await drag(700, 450, 500, 420, 4500, 90)
    await sleep(1500)
    await page.mouse.move(700, 420); await page.mouse.wheel({ deltaY: -600 }); await sleep(3000)
  })
  await page.screenshot({ path: `${OUT}hero-twin.png` })
  if (want('04-twin-pov')) await record('04-twin-pov', async () => {
    await clickText(helios, 'button'); await sleep(300)
    await page.keyboard.press('p'); await sleep(11000)
  })
  if (want('05-twin-follow-dispatch')) await record('05-twin-follow-dispatch', async () => {
    await clickText(gaia, 'button'); await sleep(300)
    await page.keyboard.press('f'); await sleep(4000)
    await page.keyboard.press('o'); await sleep(1500)
    await page.mouse.click(640, 400); await sleep(2500)
    await page.keyboard.press('f'); await sleep(7000)
  })
  if (want('06-world-model')) await record('06-world-model', async () => {
    await view('2', 3500)
    await api('POST', '/world/scenarios', { kind: 'drought', days: 30, intensity: 1.5 })
    await api('POST', '/world/clock', { day_seconds: 4, paused: false }); await sleep(10000)
    await drag(640, 600, 640, 300, 1500); await sleep(3000)
  })
  await api('POST', '/world/clock', { paused: true })
  if (want('07-chaos-recovery')) {
    // send Gaia out into the field first, so the tow has somewhere to go
    const w = await api('GET', '/world/active')
    const mid = w.sections[Math.floor(w.sections.length / 2)]
    await api('POST', `/fleet/${gaia}/route`, { waypoints: [{ lat: mid.lat, lng: mid.lng }], loop: false, kind: 'goto', note: 'media' })
    await view('3', 1000); await sleep(45000)
    await record('07-chaos-recovery', async () => {
      await sleep(1500)
      await api('POST', '/chaos/inject', { robot_id: gaia, kind: 'motor_jam' }); await sleep(5000)
      await clickText('Dispatch tow', 'button'); await sleep(4000)
      await view('4', 6000)
      await clickText(atlas, 'button'); await sleep(300)
      await page.keyboard.press('f'); await sleep(80000)
    }, { speed: 4 })
    await api('POST', `/fleet/${gaia}/resume-auto`).catch(() => {})
  }
  if (want('08-alerts-analytics')) await record('08-alerts-analytics', async () => {
    await view('5', 4500)
    await view('6', 5500)
  })
  await view('3', 2500)
  await page.screenshot({ path: `${OUT}hero-operations.png` })
} finally {
  await api('PUT', '/chaos/config', chaos).catch(() => {})
  await api('POST', '/world/mode', { mode: 'realtime' }).catch(() => {})
  await browser.close()
  rmSync(`/tmp/arcadia-capture-${process.pid}`, { recursive: true, force: true })
}
console.log('done ->', OUT)
