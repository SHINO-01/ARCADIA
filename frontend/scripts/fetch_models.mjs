/**
 * Downloads the low-poly models the 3D twin uses from Poly Pizza (CC0 / CC-BY) into
 * public/models/, with manifest.json (how each model is placed) and CREDITS.md (attribution).
 *   POLYPIZZA_API_KEY=... node scripts/fetch_models.mjs      (the key is read from ../.env when unset)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const OUT = fileURLToPath(new URL('../public/models/', import.meta.url))
mkdirSync(OUT, { recursive: true })
const key = process.env.POLYPIZZA_API_KEY ?? (readFileSync(new URL('../../.env', import.meta.url), 'utf8').match(/^POLYPIZZA_API_KEY=(.+)$/m)?.[1] ?? '').trim()
if (!key) throw new Error('POLYPIZZA_API_KEY missing')

// slot -> Poly Pizza model id, size (longest extent, m), yaw (deg, after Y-up -> Z-up; 0 = model faces +x)
const WANT = {
  scout_uav: { id: 'DNbUoMtG3H', size: 0.9, yaw: -90 },
  seeder_ugv: { id: 'tzOLXetacM', size: 1.6, yaw: -90 },
  cropcare_ugv: { id: 'WRd1piJOfh', size: 1.4, yaw: -90 },
  harvester_ugv: { id: '5TGoA5N14c5', size: 2.2, yaw: -90 },
  logistics_agv: { id: 'eY1N7Rz9Drr', size: 2.4, yaw: -90 },
  solar_dock: { id: 'LbGiYP5iJu', size: 3.4, yaw: 0 },
  wind_dock: { id: '0S_ePFXZbCz', size: 9.0, yaw: 0, vertical: true },
  storage: { id: 'vSqQNA7ez6', size: 6.5, yaw: 0 },
  repair_station: { id: 'ZIdWHxYsUv', size: 6.0, yaw: 0 },
}
const manifest = {}
const credits = ['# Model credits', '', 'Low-poly models from [Poly Pizza](https://poly.pizza), used in the dashboard\'s 3D twin.', '']
for (const [slot, w] of Object.entries(WANT)) {
  const r = await fetch(`https://api.poly.pizza/v1.1/model/${w.id}`, { headers: { 'x-auth-token': key } })
  if (!r.ok) throw new Error(`${slot}: ${r.status} ${await r.text()}`)
  const m = await r.json()
  const glb = await fetch(m.Download)
  if (!glb.ok) throw new Error(`${slot}: download ${glb.status}`)
  writeFileSync(`${OUT}${slot}.glb`, Buffer.from(await glb.arrayBuffer()))
  manifest[slot] = { file: `${slot}.glb`, size: w.size, yaw: w.yaw, vertical: !!w.vertical, title: m.Title, licence: m.Licence, tris: m['Tri Count'] }
  credits.push(`- **${slot}**: ${m.Attribution}`)
  console.log(`${slot.padEnd(15)} ${m.Title.padEnd(22)} ${String(m['Tri Count']).padStart(6)} tris  ${m.Licence}`)
}
writeFileSync(`${OUT}manifest.json`, JSON.stringify(manifest, null, 2) + '\n')
writeFileSync(`${OUT}CREDITS.md`, credits.join('\n') + '\n')
