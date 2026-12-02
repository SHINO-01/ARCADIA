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

// slot -> Poly Pizza model id (or a search query, first CC0/CC-BY result under maxTris), size (longest
// extent, m; height when vertical), yaw (deg, after Y-up -> Z-up; 0 = model faces +x)
const WANT = {
  // crops (instanced along every bed section and scaled to the canopy height), weeds, trees, buildings.
  // Poly Pizza has no soybean or tomato *plant*: a leafy seedling stands in for both.
  crop_maize: { id: 'IhhB7kGaAQ', size: 1.0, yaw: 0 },        // "Corn" plant, CC0
  crop_wheat: { id: 'lPspzfC8Pu', size: 0.9, yaw: 0 },        // "Wheat" ears, CC0
  crop_soybean: { id: 'MZdeiQApSb', size: 0.8, yaw: 0 },      // "Small Plant", CC0
  crop_tomato: { id: 'MZdeiQApSb', size: 1.0, yaw: 0 },       // "Small Plant", CC0
  crop_lettuce: { id: 'MEmUwHUHNR', size: 0.5, yaw: 0 },      // "Lettuce", CC0
  crop_generic: { id: 'MZdeiQApSb', size: 0.8, yaw: 0 },
  weed: { id: '3tyh15Fbmsx', size: 0.6, yaw: 0 },             // "Tuft of grass", CC-BY
  tree: { id: 'MSuchZNT2G', size: 7.0, yaw: 0, vertical: true },   // "Tree", CC-BY
  barn: { id: 'aTcDP7UERC', size: 1.0, yaw: 0 },              // "Small Barn", CC0 (stretched to the footprint)
  farmhouse: { id: 'bHyQe5jzdiQ', size: 1.0, yaw: 0 },        // "Farm house", CC-BY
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
const get = async (url) => {
  for (let attempt = 1; ; attempt++) {
    try { return await fetch(url, { headers: { 'x-auth-token': key } }) } catch (e) { if (attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 1500 * attempt)) }
  }
}
for (const [slot, w] of Object.entries(WANT)) {
  let id = w.id
  if (!id) {   // pick the lightest acceptable model for the query
    const s = await get(`https://api.poly.pizza/v1.1/search/${encodeURIComponent(w.query)}?Limit=20`)
    if (!s.ok) throw new Error(`${slot}: search ${s.status} ${await s.text()}`)
    const j = await s.json()
    const list = (j.results ?? j.Results ?? j).filter((m) => /CC0|CC-BY/.test(m.Licence ?? '') && !m.Animated && (m['Tri Count'] ?? 0) <= (w.maxTris ?? 2000))
    if (!list.length) { console.warn(`${slot}: no model found for "${w.query}"`); continue }
    id = list.sort((a, b) => (a['Tri Count'] ?? 0) - (b['Tri Count'] ?? 0))[Math.min(1, list.length - 1)].ID
  }
  const r = await get(`https://api.poly.pizza/v1.1/model/${id}`)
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
