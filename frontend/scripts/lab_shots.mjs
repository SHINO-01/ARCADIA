/**
 * Pictures of generated models from the model lab (lab.html), for looking at a change.
 *   cd frontend && node scripts/lab_shots.mjs OUT_DIR 'crops/maize?el=10' 'robots/seeder_ugv' ...
 * Without models it lists every model there is. Several views of one run share a browser; only one run draws
 * at a time (a lock), so parallel work does not fight over the graphics chip. PORT picks the dev-server port.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const [out = '/tmp/arcadia-lab', ...views] = process.argv.slice(2)
const PORT = Number(process.env.PORT ?? 5199), URL_ = `http://127.0.0.1:${PORT}/lab.html`, LOCK = path.join(tmpdir(), 'arcadia-lab.lock')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
mkdirSync(out, { recursive: true })
for (;;) {
  try { const fd = openSync(LOCK, 'wx'); writeSync(fd, String(process.pid)); break } catch {
    let alive = false
    try { process.kill(Number(readFileSync(LOCK, 'utf8')), 0); alive = true } catch { /* the holder is gone */ }
    if (alive) await sleep(400); else rmSync(LOCK, { force: true })
  }
}
let server = null, browser = null, failed = 0
try {
  if (!(await fetch(URL_).then((r) => r.ok, () => false))) {
    server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { stdio: 'ignore', detached: true })
    for (let i = 0; i < 100 && !(await fetch(URL_).then((r) => r.ok, () => false)); i++) await sleep(150)
  }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME ?? '/opt/google/chrome/chrome', headless: true,
    args: ['--no-first-run', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--hide-scrollbars'], defaultViewport: { width: 1100, height: 760 } })
  const page = await browser.newPage()
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error' || /THREE\..*(Error|WARN)/.test(m.text())) errors.push(m.text().slice(0, 600)) })
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 600)))
  const open = async (view) => {
    errors.length = 0
    const [m, opts = ''] = view.split('?')
    await page.goto(`${URL_}?m=${m}${opts ? '&' + opts : ''}`)
    await page.waitForFunction(() => window.__lab?.ready, { timeout: 30000 })
    return page.evaluate(() => window.__lab)
  }
  if (!views.length) for (const m of ['crops', 'vegetation', 'buildings', 'ground', 'robots']) { const s = await open(m).catch((e) => ({ error: String(e) })); console.log(m, s.names?.join(' ') ?? s.error) }
  for (const view of views) {
    const s = await open(view).catch((e) => ({ error: String(e) }))
    await sleep(350)
    const file = path.join(out, view.replace(/[^a-z0-9_.=-]+/gi, '_') + '.png')
    await page.screenshot({ path: file })
    if (s.error || errors.length) failed++
    console.log(file, s.error ?? `${s.tris} tris, ${s.calls} calls, ${s.size?.map((v) => v.toFixed(2)).join(' x ')} m`, errors.length ? `\n  ${errors.slice(0, 3).join('\n  ')}` : '')
  }
} finally {
  await browser?.close()
  if (server) try { process.kill(-server.pid) } catch { /* already gone */ }
  rmSync(LOCK, { force: true })
}
process.exit(failed ? 1 : 0)
