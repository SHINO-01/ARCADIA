/**
 * Visual audit stills of the 3D twin: a fixed set of camera views as PNGs, for comparing changes.
 *   cd frontend && ARCADIA_URL=http://localhost:8081 OUT=/tmp/shots node scripts/audit_shots.mjs [view ...]
 * Signs in with ARCADIA_USER / ARCADIA_PASSWORD (default Admin / @dm1n). The farm itself is left alone:
 * CROP=wheat and STAGE=sprout|young|full|ripe|stubble change only what this browser is told is growing,
 * HOUR=17 the time of day it draws. Prints the frame rate and triangles of every view.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const BASE = process.env.ARCADIA_URL ?? 'http://localhost:8081', OUT = process.env.OUT ?? '/tmp/arcadia-shots'
const { CROP, STAGE, HOUR } = process.env
const HEIGHT = { maize: 2.3, wheat: 0.9, rice: 0.95, soybean: 0.9, tomato: 0.7, lettuce: 0.25 }
const RIPE = { maize: [0.86, 0.74, 0.34], wheat: [0.9, 0.78, 0.4], rice: [0.88, 0.74, 0.34], soybean: [0.66, 0.52, 0.28], tomato: [0.8, 0.2, 0.14], lettuce: [0.2, 0.55, 0.17] }
const visual = (crop) => { const h = HEIGHT[crop] ?? 0.8, g = [0.2, 0.55, 0.17]; return { sprout: [0.06, 0.42, 0.37, 0.2], young: [h * 0.35, 0.27, 0.48, 0.18], full: [h * 0.95, ...g], ripe: [h, ...(RIPE[crop] ?? g)], stubble: [0.15, 0.72, 0.62, 0.42] }[STAGE] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
mkdirSync(OUT, { recursive: true })

const login = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: process.env.ARCADIA_USER ?? 'Admin', password: process.env.ARCADIA_PASSWORD ?? '@dm1n' }) })
const cookie = login.ok ? (login.headers.get('set-cookie') ?? '').split(';')[0] : ''
const browser = await puppeteer.launch({ executablePath: process.env.CHROME ?? '/opt/google/chrome/chrome', headless: true, defaultViewport: { width: 1440, height: 900 },
  args: ['--no-first-run', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--hide-scrollbars'] })
const page = (await browser.pages())[0]
page.on('pageerror', (e) => console.log('  page error:', String(e).slice(0, 400)))
page.on('console', (m) => { if (m.type() === 'error' || /THREE\./.test(m.text())) console.log('  console:', m.text().slice(0, 400)) })
if (cookie) { const [name, ...v] = cookie.split('='); await browser.setCookie({ name, value: v.join('='), domain: new URL(BASE).hostname, path: '/' }) }
if (CROP || STAGE) {
  await page.setRequestInterception(true)
  page.on('request', async (r) => {
    const p = new URL(r.url()).pathname
    if (p !== '/api/world/active' && p !== '/api/world/field_state') return r.continue()
    const body = await fetch(r.url(), { headers: { cookie } }).then((x) => x.json())
    if (p.endsWith('active') && CROP) for (const s of body.sections) s.crop = CROP
    if (p.endsWith('field_state') && STAGE) Object.keys(body).forEach((id, i) => { body[id] = [...visual(CROP ?? 'maize'), i % 23 === 7 ? 1 : 0] })
    r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
}
await page.goto(BASE, { waitUntil: 'domcontentloaded' }); await page.waitForSelector('nav, aside', { timeout: 20000 })

const key = async (k, ms = 900) => { await page.keyboard.press(k); await sleep(ms) }
const rig = (fn, ...a) => page.evaluate((f, args) => { const t = window.__twin; return new Function('t', 'a', f)(t, args) }, fn, a)
const zoom = async (d) => { await rig('const c = t.rig, o = c.camera.position.clone().sub(c.controls.target).setLength(a[0]); c.camera.position.copy(c.controls.target).add(o)', d); await sleep(900) }
const goto = (x, y) => rig('t.rig.focusOn(a[0], a[1])', x, y)
const unit = async (id) => { await page.evaluate((t) => [...document.querySelectorAll('button')].find((e) => e.textContent?.trim() === t)?.click(), id); await sleep(400) }
const VIEWS = {
  map: async () => { await key('o') },
  field: async () => { await key('o'); await goto(60, 40) },
  close: async () => { await key('o'); await goto(60, 40); await zoom(16) },
  far: async () => { await key('o'); await goto(0, 0); await zoom(999) },
  corner: async () => { await key('o'); await goto(9999, 9999); await zoom(999) },
  top: async () => { await key('t') },
  follow: async () => { await unit('ugv-1'); await key('f', 2500) },
  pov: async () => { await unit('ugv-1'); await key('p', 2500) },
  'follow-uav': async () => { await unit('uav-1'); await key('f', 2500) },
  'pov-uav': async () => { await unit('uav-1'); await key('p', 2500) },
}
try {
  await key('3', 500)                       // Operations: the 3D twin with the RTS controls
  await page.waitForFunction(() => window.__twin, { timeout: 40000 }); if (HOUR) await rig('t.hour = a[0]', Number(HOUR)); await sleep(3500)
  for (const v of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(VIEWS)) {
    await VIEWS[v](); await sleep(1300)
    const file = path.join(OUT, `${[CROP, STAGE, HOUR && `h${HOUR}`, v].filter(Boolean).join('-')}.png`)
    await page.screenshot({ path: file })
    console.log(file, await page.evaluate(() => [...document.querySelectorAll('span.mono')].map((e) => e.textContent).find((t) => /tris/.test(t ?? ''))))
  }
} finally { await browser.close() }
