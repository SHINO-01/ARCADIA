/**
 * Films the README clips, every feature from sign-in to analytics, from a running ARCADIA stack with
 * the system Chrome (GPU), then renders GIF + MP4 pairs into docs/media/. Needs a live farm,
 * puppeteer-core (frontend devDependency) and ffmpeg.
 *
 *   cd frontend && ARCADIA_URL=http://localhost:8081 node scripts/capture_media.mjs [clip ...]
 *
 * Signs in with ARCADIA_USER / ARCADIA_PASSWORD (default: the demo account Admin / @dm1n). Films in
 * the simulation sandbox, fast-forwarded until the crop stands in the beds, at midday; restores the
 * real-time timeline and the chaos engine afterwards. The farm-setup clip creates and deletes a
 * second farm next to the live one.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
  executablePath: CHROME, headless: false, protocolTimeout: 240000, defaultViewport: { width: W, height: H },
  userDataDir: `/tmp/arcadia-capture-${process.pid}`,
  args: [`--window-size=${W},${H + 80}`, '--window-position=40,40', '--no-first-run', '--disable-infobars', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required'],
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
const still = async (name) => { try { await alive(); await page.screenshot({ path: `${OUT}${name}.png` }) } catch (e) { console.warn(`  (still ${name} failed: ${e.message})`); await openPage() } }

const view = async (key, ms = 1500) => { await page.keyboard.press(key); await sleep(ms) }
const tidy = () => page.evaluate(() => { for (const el of document.querySelectorAll('span.mono')) if (/fps/.test(el.textContent ?? '')) el.parentElement?.classList.add('capture-hide') })
/** Camera mode and tracked robot through the twin's toolbar (buttons by exact text), verified on the breadcrumb; the key is the fallback. */
const cam = async (mode, ms = 1500) => {
  const label = { o: 'Map', t: 'Top', f: 'Follow', p: 'POV' }[mode]
  for (let i = 0; i < 3; i++) {
    await page.evaluate((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === l); b?.click() }, label)
    await sleep(400)
    const ok = await page.evaluate((l) => [...document.querySelectorAll('div')].some((d) => (d.textContent ?? '').trim().startsWith(`3D twin · ${l}`)), label)
    if (ok) break
    await page.keyboard.press(mode); await sleep(400)
  }
  await sleep(ms)
}
const track = async (robotId, ms = 600) => {
  await page.evaluate((id) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === id); b?.click() }, robotId)
  await sleep(ms)
}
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
const record = async (name, fn, { speed = 1, maxGif = 12 } = {}) => {
  console.log(`▶ ${name}`)
  await alive()
  const webm = `${OUT}${name}.webm`
  let rec
  try {
    rec = await page.screencast({ path: webm })
    await fn()
  } catch (e) {
    console.warn(`  (${name} failed: ${e.message})`)
    try { await rec?.stop() } catch { /* tab gone */ }
    await openPage()
    return
  }
  try { await rec.stop() } catch { /* tab gone */ }
  const pts = speed === 1 ? '' : `setpts=${1 / speed}*PTS,`
  try {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-t', String(maxGif), '-vf', `${pts}fps=12,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4`, `${OUT}${name}.gif`])
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-vf', `${pts}fps=30,scale=1280:-2`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${OUT}${name}.mp4`])
  } catch (e) { console.warn(`  (${name}: recording unusable, the tab probably crashed: ${String(e.message).split('\n')[0]})`); await openPage() }
  rmSync(webm, { force: true })
}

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

// the canvas of the 3D twin (its page box) and a point on the ground near the bottom middle of it
const twinBox = async () => (await page.$('canvas[data-engine], .relative.h-full.w-full canvas, canvas'))?.boundingBox() ?? { x: 400, y: 100, width: 1000, height: 600 }

try {
  // ---------------------------------------------------------------- 01 sign-in (a clean browser context: no session)
  if (want('01-sign-in')) {
    const ctx = await browser.createBrowserContext()
    const p2 = await ctx.newPage(); await p2.setViewport({ width: W, height: H })
    await p2.goto(BASE, { waitUntil: 'networkidle2' }); await sleep(1200)
    const rec = await p2.screencast({ path: `${OUT}01-sign-in.webm` })
    await sleep(800)
    await p2.type('input[autocomplete="username"]', USER, { delay: 70 }); await sleep(300)
    await p2.type('input[type="password"]', PASS, { delay: 70 }); await sleep(400)
    await p2.keyboard.press('Enter'); await sleep(5000)
    await rec.stop(); await p2.close(); await ctx.close()
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${OUT}01-sign-in.webm`, '-vf', 'fps=12,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4', `${OUT}01-sign-in.gif`])
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${OUT}01-sign-in.webm`, '-vf', 'fps=30,scale=1280:-2', '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${OUT}01-sign-in.mp4`])
    rmSync(`${OUT}01-sign-in.webm`)
    console.log('▶ 01-sign-in')
  }

  // ---------------------------------------------------------------- 02 the farm, live, in 3D (Farm view with the finished wizard)
  if (want('02-farm-live')) await record('02-farm-live', async () => {
    await view('1', 6000); await tidy()
    await cam('o', 600)
    await drag(900, 420, 760, 340, 3500, 80)
    await sleep(800)
    await wheel(860, 420, -300, 4); await sleep(3000)
  })
  await still('setup-wizard')

  // ---------------------------------------------------------------- 03 operations map: pan, zoom, pick a unit
  if (want('03-operations-map')) await record('03-operations-map', async () => {
    await view('3', 6000); await tidy()
    await cam('o', 500)
    for (let i = 0; i < 8; i++) { await page.keyboard.press('ArrowUp'); await sleep(120) }
    await sleep(800)
    await wheel(860, 420, -300, 5); await sleep(1500)
    await track(gaia, 2500)
    await wheel(860, 420, 300, 3); await sleep(2000)
  })

  // ---------------------------------------------------------------- 04 RTS orders: right-click to move, shift+right-click waypoints, Patrol
  if (want('04-rts-orders')) await record('04-rts-orders', async () => {
    await view('3', 5000); await tidy()
    await track(gaia, 1200)
    await cam('f', 2500)
    await cam('o', 1500)
    await page.mouse.click(760, 330, { button: 'right' }); await sleep(3500)
    await page.keyboard.down('Shift')
    await page.mouse.click(700, 420, { button: 'right' }); await sleep(700)
    await page.mouse.click(900, 460, { button: 'right' }); await sleep(700)
    await page.mouse.click(950, 300, { button: 'right' }); await sleep(700)
    await page.keyboard.up('Shift'); await sleep(1200)
    await clickText('Patrol', 'button'); await sleep(4000)
  })

  // ---------------------------------------------------------------- 05 a task on a bed: Sow -> click a bed section
  if (want('05-task-on-bed')) await record('05-task-on-bed', async () => {
    await view('3', 5000); await tidy()
    await cam('o', 800)
    await wheel(860, 420, -300, 3); await sleep(1200)                         // close enough that a bed is an easy target
    await track(gaia, 1200)
    await waitText('Sow', 'button', 15000).catch(() => {})
    await clickText('Sow', 'button'); await sleep(1500)
    let target = [760, 330]
    for (const [x, y] of [[760, 330], [760, 360], [760, 300], [700, 345], [820, 345], [760, 390], [760, 270]]) {   // a point that hovers a bed section
      await page.mouse.move(x, y); await sleep(700)
      const hover = await page.evaluate(() => [...document.querySelectorAll('div')].some((d) => d.className.includes('font-mono') && /tomato|wheat|maize|soy|lettuce/.test(d.textContent ?? '')))
      if (hover) { target = [x, y]; break }
    }
    await page.mouse.click(target[0], target[1]); await sleep(3500)         // the dispatch beacon drops on the section
    await cam('f', 6000)                         // Gaia sets off along the lanes
  })

  // ---------------------------------------------------------------- 06 keep-out zone drawn on the ground
  if (want('06-keepout-zone')) await record('06-keepout-zone', async () => {
    await view('3', 5000); await tidy()
    await cam('o', 800)
    await clickText('Zones', 'button'); await sleep(900)
    await clickText('Draw keep-out', 'button'); await sleep(900)
    for (const [x, y] of [[640, 300], [860, 300], [860, 470], [640, 470]]) { await page.mouse.click(x, y); await sleep(700) }
    await page.keyboard.press('Enter'); await sleep(3500)
    await track(gaia, 600)
    await page.mouse.click(1000, 380, { button: 'right' }); await sleep(4000)   // the route goes round it
  })
  for (const z of await api('GET', '/zones')) await api('DELETE', `/zones/${z.id}`).catch(() => {})

  // ---------------------------------------------------------------- 07 fleet emergency stop
  if (want('07-estop')) await record('07-estop', async () => {
    await view('3', 4000); await tidy()
    await clickText('E-STOP', 'button'); await sleep(4500)
    await clickText('STOPPED', 'button'); await sleep(3500)
  })
  await api('POST', '/fleet/estop/release').catch(() => {})

  // ---------------------------------------------------------------- 08 twin cameras: map, top, follow, POV
  if (want('08-twin-cameras')) await record('08-twin-cameras', async () => {
    await view('4', 6000); await tidy()
    await cam('o', 2500)
    await cam('t', 2500)
    await track(helios, 400)
    await cam('f', 3500)
    await cam('p', 4000)
  })
  if (want('08-twin-cameras')) { await cam('o', 1500); await still('hero-twin') }

  // ---------------------------------------------------------------- 09 LiDAR: the rover's scan, bird's-eye panel, per-object detections
  if (want('09-lidar')) await record('09-lidar', async () => {
    await view('4', 5000); await tidy()
    await track(gaia, 400)
    await cam('f', 5000)
    await cam('p', 5000)
  })

  // ---------------------------------------------------------------- 10 world model + sandbox scenario
  if (want('10-world-model')) await record('10-world-model', async () => {
    await view('2', 3500)
    await api('POST', '/world/scenarios', { kind: 'drought', days: 30, intensity: 1.5 })
    await api('POST', '/world/clock', { day_seconds: 4, paused: false }); await sleep(9000)
    await drag(640, 600, 640, 300, 1500); await sleep(3000)
  })
  await api('POST', '/world/clock', { paused: true })
  await midday()

  // ---------------------------------------------------------------- 11 breakdown and tow recovery
  if (want('11-chaos-recovery')) {
    const w = await api('GET', '/world/active')
    const mid = w.sections[Math.floor(w.sections.length / 2)]
    await api('POST', `/fleet/${gaia}/stop`).catch(() => {})
    const g0 = (await api('GET', '/fleet')).find((r) => r.id === gaia)
    await api('POST', `/fleet/${gaia}/route`, { waypoints: [{ lat: mid.lat, lng: mid.lng }], loop: false, kind: 'goto', note: 'media' })
    await view('3', 1000)
    for (let t = 0; t < 30; t++) {   // wait until Gaia is well out in the field before breaking it
      const g = (await api('GET', '/fleet')).find((r) => r.id === gaia)
      if (g && g0 && Math.hypot(g.x - g0.x, g.y - g0.y) > 40) break
      await sleep(3000)
    }
    await track(gaia, 500); await cam('f', 2500)
    await record('11-chaos-recovery', async () => {
      await tidy(); await sleep(1500)
      await api('POST', '/chaos/inject', { robot_id: gaia, kind: 'motor_jam' }); await sleep(5000)
      await clickText('Dispatch tow', 'button'); await sleep(4000)
      await view('4', 6000); await tidy()
      await track(atlas, 300)
      await cam('f', 80000)
    }, { speed: 4, maxGif: 24 })
    await healFleet()
  }

  // ---------------------------------------------------------------- 12 alerts: incidents, anomalies, audit log, user accounts
  if (want('12-alerts-audit-users')) await record('12-alerts-audit-users', async () => {
    await view('5', 4000)
    await page.type('input[placeholder="username"]', 'agronomist', { delay: 60 })
    await page.type('input[placeholder="password (8+)"]', 'field-demo-2026', { delay: 50 })
    await sleep(500); await clickText('Add', 'button'); await sleep(3500)
  })
  for (const u of await api('GET', '/auth/users').catch(() => [])) if (u.username === 'agronomist') await api('DELETE', `/auth/users/${u.id}`).catch(() => {})

  // ---------------------------------------------------------------- 13 field data in and out: import a KML boundary, export GeoJSON / CSV
  if (want('13-import-export')) {
    const kml = `${OUT}../../frontend/scripts/_east-field.kml`
    writeFileSync(kml, '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>East Field</name><Polygon><outerBoundaryIs><LinearRing><coordinates>-120.2500,36.9245,0 -120.2462,36.9245,0 -120.2462,36.9287,0 -120.2500,36.9287,0 -120.2500,36.9245,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>')
    await record('13-import-export', async () => {
      await view('1', 3000)
      await page.mouse.move(1040, 180); await sleep(1500)                 // the export buttons next to the farm name
      await page.select('select', ''); await sleep(2500)                   // + New farm: the map
      const input = await page.$('input[type="file"]')
      if (input) { await input.uploadFile(kml); await sleep(6000) }
    })
    rmSync(kml, { force: true })
    await page.select('select', live.id); await sleep(2000)
  }

  // ---------------------------------------------------------------- 14 analytics
  if (want('14-analytics')) await record('14-analytics', async () => {
    await view('6', 4000)
    await drag(640, 600, 640, 350, 1800); await sleep(2500)
  })

  // ---------------------------------------------------------------- 15 the farm wizard, start to finish, on a new field next door
  if (want('15-farm-wizard')) {
    await view('1', 2500)
    await page.select('select', ''); await sleep(2500)
    await record('15-farm-wizard', async () => {
      await clickText('Draw field boundary', 'button'); await sleep(1200)
      const map = await page.$('.maplibregl-canvas')
      const b = (await map?.boundingBox()) ?? { x: 400, y: 100, width: 1000, height: 600 }
      const cx = b.x + b.width * 0.62, cy = b.y + b.height * 0.5, r = Math.min(b.width, b.height) * 0.18
      for (const [dx, dy] of [[-1, -1], [1, -1], [1.1, 0.9], [-1, 1]]) { await page.mouse.click(cx + dx * r, cy + dy * r); await sleep(700) }
      await page.keyboard.press('Enter'); await sleep(1500)
      await page.click('input.field', { clickCount: 3 }); await page.type('input.field', 'East Field', { delay: 60 }); await sleep(600)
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
        await api('POST', `/farms/${east.id}/plan`, {})                       // the wizard's Optimise layout button
        await page.select('select', east.id); await sleep(6000)              // the planned field in 3D
        await drag(760, 650, 760, 420, 2500); await sleep(2500)
        await waitText('Processing tomato', 'span', 180000).catch(() => {}); await sleep(3000)   // the Monte Carlo crop ranking
      }, { speed: 2, maxGif: 16 })
      await api('DELETE', `/farms/${east.id}`).catch(() => {})
      await page.select('select', live.id); await sleep(1500)
    } else console.warn('  (no East Field to lay out)')
  }

  if (want('03-operations-map')) { await view('3', 2500); await tidy(); await still('hero-operations') }
} finally {
  await api('PUT', '/chaos/config', chaos).catch(() => {})
  await api('POST', '/world/mode', { mode: 'realtime' }).catch(() => {})
  await browser.close()
  rmSync(`/tmp/arcadia-capture-${process.pid}`, { recursive: true, force: true })
}
console.log('done ->', OUT)
