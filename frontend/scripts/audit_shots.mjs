/**
 * Visual audit stills of the 3D twin: a fixed set of camera views as PNGs, for comparing changes.
 *   cd frontend && ARCADIA_URL=http://localhost:8081 OUT=/tmp/shots node scripts/audit_shots.mjs
 * Signs in with ARCADIA_USER / ARCADIA_PASSWORD (default Admin / @dm1n). Leaves the world timeline as it is.
 */
import { mkdirSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

const BASE = process.env.ARCADIA_URL ?? 'http://localhost:8081'
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome'
const OUT = (process.env.OUT ?? '/tmp/arcadia-shots').replace(/\/?$/, '/')
const W = 1440, H = 900
mkdirSync(OUT, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const login = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: process.env.ARCADIA_USER ?? 'Admin', password: process.env.ARCADIA_PASSWORD ?? '@dm1n' }) })
const cookie = login.ok ? (login.headers.get('set-cookie') ?? '').split(';')[0] : ''
const browser = await puppeteer.launch({ executablePath: CHROME, headless: false, protocolTimeout: 180000, defaultViewport: { width: W, height: H }, userDataDir: `/tmp/arcadia-audit-${process.pid}`,
  args: [`--window-size=${W},${H + 80}`, '--window-position=40,40', '--no-first-run', '--hide-scrollbars'] })
const page = (await browser.pages())[0] ?? (await browser.newPage())
await page.setViewport({ width: W, height: H })
if (cookie) { const [name, value] = cookie.split('='); await page.setCookie({ name, value, url: BASE }) }
await page.goto(BASE, { waitUntil: 'networkidle2' }); await sleep(2500)

const key = async (k, ms = 1200) => { await page.keyboard.press(k); await sleep(ms) }
const wheel = async (ticks, x = 900, y = 480) => { await page.mouse.move(x, y); for (let i = 0; i < Math.abs(ticks); i++) { await page.mouse.wheel({ deltaY: ticks < 0 ? -300 : 300 }); await sleep(60) } await sleep(1200) }
const shot = async (name) => { await page.screenshot({ path: `${OUT}${name}.png` }); console.log('shot', name) }
const clickText = async (text) => page.evaluate((t) => { const el = [...document.querySelectorAll('button')].find((e) => e.textContent?.trim().startsWith(t)); if (el) el.click(); return !!el }, text)

try {
  await key('3', 6000)                       // Operations: 3D twin with the RTS controls
  await key('o', 1500); await shot('01-overview')
  await wheel(-8); await shot('02-overview-close')
  await key('t', 1500); await wheel(-10); await shot('03-top-close')
  await clickText('ugv-1'); await sleep(500)
  await key('f', 4000); await shot('04-follow-ugv')
  await key('p', 4000); await shot('05-pov-ugv-lidar')
  await clickText('uav-1'); await sleep(500)
  await key('p', 4000); await shot('06-pov-uav-lidar')
  await key('f', 4000); await shot('07-follow-uav')
  await key('4', 6000); await key('o', 1500); await shot('08-twin-view')
  await key('1', 4000); await shot('09-farm-view')
} finally {
  await browser.close()
}
console.log('done ->', OUT)
