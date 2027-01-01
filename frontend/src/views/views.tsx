/** View compositions for the mission-control shell. The map itself is mounted once in App. */
import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { CROP_COLORS, type AuditRow, type UserRow } from '../lib/types'
import { useLive } from '../store/live'
import { useUI } from '../store/ui'
import { Card, Chip, Empty, Kpi, Panel, Spark } from '../components/ui'
import { Legend, TimeChart } from '../components/charts'
import { fmtDate, worldApi } from '../lib/world'
import { useWorld } from '../store/world'
import { clsx } from 'clsx'
import { Activity, Droplets, KeyRound, ShieldCheck, Sprout, Trash2, UserRound, Wheat } from 'lucide-react'
import { Twin3D } from '../twin/Twin3D'
import { FarmSetup } from '../panels/FarmSetup'
import { FleetPanel } from '../panels/FleetPanel'
import { MissionsPanel } from '../panels/MissionsPanel'
import { IncidentsPanel } from '../panels/IncidentsPanel'
import { EnergyPanel } from '../panels/EnergyPanel'
import { ChaosPanel } from '../panels/ChaosPanel'
import { FeedPanel, eventKind } from '../panels/FeedPanel'

/* ------------------------------------------------------------------ Plan */
/** Placeholder the single map instance is positioned over (see App). */
export function MapSlot() {
  const setMapSlot = useUI((s) => s.setMapSlot)
  return <div ref={setMapSlot} className="min-h-0 min-w-0 rounded-lg border border-line bg-panel" />
}

export function PlanView({ drawn, onStartDraw, onClearDraw, onImported }: { drawn: { feature: GeoJSON.Feature<GeoJSON.Polygon>; areaM2: number } | null; onStartDraw: () => void; onClearDraw: () => void; onImported: (feature: GeoJSON.Feature<GeoJSON.Polygon>, areaM2: number) => void }) {
  const farm = useUI((s) => s.farm)
  // the satellite map is for drawing the boundary and checking the site; once a layout exists the farm is shown in 3D
  const loaded = useUI((s) => s.farmsLoaded)
  const showMap = !farm?.plan
  return (
    <div className="grid h-full gap-3 p-3" style={{ gridTemplateColumns: '380px 1fr' }}>
      <FarmSetup drawn={drawn} onStartDraw={onStartDraw} onClearDraw={onClearDraw} onImported={onImported} />
      {!loaded ? <div className="panel" /> : showMap ? <MapSlot /> : <div className="min-h-0 min-w-0"><Twin3D /></div>}
    </div>
  )
}

/* ------------------------------------------------------------------ Operations */
export function OpsView() {
  const feed = useLive((s) => s.feed)
  return (
    <div className="grid h-full gap-3 p-3" style={{ gridTemplateColumns: '300px 1fr' }}>
      <div className="flex min-h-0 flex-col gap-2">
        <FleetPanel />
        <div className="h-40 shrink-0"><Panel title="Live ticker" bodyClass="p-0">
          <ul className="divide-y divide-line/60">{feed.slice(0, 6).map((e) => <li key={e.id} className="flex items-center gap-2 px-3 py-1 text-[10px] text-fg-2"><span className="mono text-fg-3">{fmt.time(e.t / 1000)}</span><span className="font-medium">{eventKind(e)}</span><span className="mono text-fg-3">{e.robot_id}</span></li>)}</ul>
        </Panel></div>
      </div>
      <div className="min-h-0 min-w-0"><Twin3D rts /></div>
    </div>
  )
}

/* ------------------------------------------------------------------ 3D twin */
export function TwinView() {
  return <div className="h-full p-3"><Twin3D /></div>
}

/* ------------------------------------------------------------------ Alerts */
export function AlertsView() {
  const user = useUI((s) => s.user)
  return (
    <div className="grid h-full gap-3 p-3" style={{ gridTemplateColumns: 'minmax(0, 1.1fr) minmax(0, 1fr) minmax(0, 1fr)', gridTemplateRows: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
      <div className="row-span-2 min-h-0"><AnomalyHistory /></div>
      <div className="min-h-0"><IncidentsPanel /></div>
      <div className="min-h-0"><ChaosPanel /></div>
      <div className="min-h-0"><FeedPanel /></div>
      <div className="min-h-0">{user?.role === 'admin' ? <div className="grid h-full grid-cols-[minmax(0,1fr)] grid-rows-2 gap-3"><div className="min-h-0"><AuditPanel /></div><div className="min-h-0"><UsersPanel /></div></div> : <div className="flex h-full flex-col">{user && <div><OwnPassword /></div>}<div className="min-h-0 flex-1"><AuditPanel /></div></div>}</div>
    </div>
  )
}

/** Change your own password (any signed-in user). Other sessions of the account end. */
function OwnPassword() {
  const notify = useUI((s) => s.notify)
  const [f, setF] = useState({ current: '', next: '' })
  const [open, setOpen] = useState(false)
  const close = () => { setF({ current: '', next: '' }); setOpen(false) }
  const save = async (e: FormEvent) => {
    e.preventDefault()
    try { await api.changePassword(f.current, f.next); close(); notify('Password changed; other sessions are signed out', 'ok') } catch (err) { notify((err as Error).message, 'err') }
  }
  const field = 'w-28 rounded-md border border-line-2 bg-bg px-2 py-1 text-[11px] text-fg outline-none focus:border-leaf'
  if (!open) return <button className="btn mb-2" onClick={() => setOpen(true)}><KeyRound size={12} />Change my password</button>
  return (
    <form onSubmit={save} className="mb-2 flex flex-wrap items-center gap-1.5">
      <input className={field} type="password" autoComplete="current-password" aria-label="Current password" placeholder="current" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
      <input className={field} type="password" autoComplete="new-password" aria-label="New password" placeholder="new (8+)" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} />
      <button className="btn btn-solid" disabled={!f.current || f.next.length < 8}>Save</button>
      <button type="button" className="btn" onClick={close}>Cancel</button>
    </form>
  )
}

/** Accounts and roles (admins only). The audit log names these users. */
function UsersPanel() {
  const notify = useUI((s) => s.notify)
  const me = useUI((s) => s.user)
  const [rows, setRows] = useState<UserRow[]>([])
  const [form, setForm] = useState({ username: '', password: '', role: 'operator' })
  const load = () => api.users().then(setRows).catch(() => {})
  useEffect(() => { load() }, [])
  const add = async () => {
    try { await api.createUser(form); setForm({ username: '', password: '', role: 'operator' }); notify(`User ${form.username} created`, 'ok'); load() } catch (e) { notify((e as Error).message, 'err') }
  }
  const remove = async (u: UserRow) => {
    if (!window.confirm(`Delete the account ${u.username}?`)) return
    try { await api.deleteUser(u.id); notify(`User ${u.username} deleted`, 'ok'); load() } catch (e) { notify((e as Error).message, 'err') }
  }
  const patch = async (u: UserRow, body: { role?: string; password?: string }, done: string) => {
    try { await api.updateUser(u.id, body); notify(done, 'ok') } catch (e) { notify((e as Error).message, 'err') }
    load()
  }
  const resetPassword = (u: UserRow) => {
    const password = window.prompt(`New password for ${u.username} (8 or more characters). They are signed out everywhere.`)
    if (password) patch(u, { password }, `Password of ${u.username} reset`)
  }
  const field = 'rounded-md border border-line-2 bg-bg px-2 py-1 text-[11px] text-fg outline-none focus:border-leaf'
  return (
    <Card title="Users" icon={<UserRound size={15} />} right={<Chip>{rows.length}</Chip>}>
      <OwnPassword />
      <ul className="space-y-1">{rows.map((u) => (
        <li key={u.id} className="flex items-center gap-2 rounded-md bg-panel-2/40 px-2 py-1 text-[11px]">
          <span className="font-semibold text-fg">{u.username}</span>{u.id === me?.id
            ? <><Chip tone="warn">{u.role}</Chip><span className="text-fg-3">you</span></>
            : <><select aria-label={`Role of ${u.username}`} className={field} value={u.role} onChange={(e) => patch(u, { role: e.target.value }, `${u.username} is now ${e.target.value}`)}><option value="viewer">viewer</option><option value="operator">operator</option><option value="admin">admin</option></select>
              <button className="btn-ghost" title="Reset password" aria-label={`Reset the password of ${u.username}`} onClick={() => resetPassword(u)}><KeyRound size={12} /></button></>}
          <button className="btn-ghost ml-auto" title="Delete account" disabled={u.id === me?.id} onClick={() => remove(u)}><Trash2 size={12} /></button>
        </li>))}</ul>
      <div className="mt-2 flex items-center gap-1.5">
        <input className={clsx(field, 'w-24')} placeholder="username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
        <input className={clsx(field, 'w-28')} type="password" placeholder="password (8+)" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        <select className={field} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="viewer">viewer</option><option value="operator">operator</option><option value="admin">admin</option></select>
        <button className="btn btn-solid" disabled={form.username.length < 2 || form.password.length < 8} onClick={add}>Add</button>
      </div>
      <p className="mt-1.5 text-[10px] text-fg-3">viewer: read only · operator: fleet, zones, world and farms · admin: also accounts</p>
    </Card>
  )
}

/** Who did what: every operator action on the API, newest first (live). */
function AuditPanel() {
  const [rows, setRows] = useState<AuditRow[]>([])
  const tick = useLive((s) => s.auditTick)
  useEffect(() => { api.audit(80).then(setRows).catch(() => {}) }, [tick])
  const label = (r: AuditRow) => {
    const [m, p] = r.action.split(' ')
    const path = (p ?? '').replace('/api/', '')
    const body = r.detail?.body
    const short = body && typeof body === 'object' ? Object.entries(body as Record<string, unknown>).slice(0, 3).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v).slice(0, 30) : String(v)}`).join(' ') : ''
    return `${m} ${path}${short ? ` · ${short}` : ''}`
  }
  return (
    <Card title="Audit log" icon={<ShieldCheck size={15} />} right={<Chip>{rows.length}</Chip>}>
      {!rows.length && <Empty icon={<ShieldCheck size={26} />} title="No operator actions yet">Dispatches, routes, the emergency stop, recoveries, zones, chaos injections and world changes are recorded here with who did them.</Empty>}
      <ul className="space-y-1">{rows.map((r) => (
        <li key={r.id} className={clsx('flex items-start gap-2 rounded-md px-2 py-1 text-[11px]', r.ok ? 'bg-panel-2/40' : 'bg-alert/10')}>
          <span className="num shrink-0 text-fg-3">{new Date(r.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
          <span className="shrink-0 font-semibold text-leaf">{r.actor}</span>
          <span className="truncate text-fg">{label(r)}</span>
          {!r.ok && <Chip tone="bad">{String((r.detail as { status?: number }).status ?? 'failed')}</Chip>}
        </li>))}</ul>
    </Card>
  )
}

function AnomalyHistory() {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof worldApi.anomalies>>>([])
  const live = useWorld((s) => s.anomalies.length)
  const mode = useWorld((s) => s.clock?.mode)
  useEffect(() => { worldApi.anomalies().then(setRows).catch(() => {}) }, [live, mode])
  useEffect(() => { const id = setInterval(() => worldApi.anomalies().then(setRows).catch(() => {}), 15000); return () => clearInterval(id) }, [])
  return (
    <Card title="Agronomic anomalies" icon={<Activity size={15} />} right={<Chip tone={rows.some((r) => r.active) ? 'warn' : 'ok'}>{rows.filter((r) => r.active).length} active</Chip>}>
      {!rows.length && <Empty icon={<ShieldCheck size={26} />} title="No anomalies so far">Weather against the farm's 10-year climatology, drought (SPI-30), soil probes, irrigation flow (CUSUM) and UAV NDVI outliers are screened at the end of every farm day.</Empty>}
      <ul className="space-y-2">{rows.map((r) => (
        <li key={r.id} className={clsx('rounded-lg border-l-2 px-3 py-2', r.active ? (r.severity === 'critical' ? 'border-alert bg-alert/5' : 'border-sun bg-sun/5') : 'border-line-2 bg-panel-2/40 opacity-75')}>
          <div className="flex items-center gap-2 text-xs"><span className="font-semibold">{r.title}</span>{r.active ? <Chip tone={r.severity === 'critical' ? 'bad' : 'warn'}>{r.severity}</Chip> : <Chip>resolved</Chip>}
            <span className="num ml-auto text-[10px] text-fg-3">{fmtDate(r.started)}{r.ended ? ` – ${fmtDate(r.ended)}` : ''}</span></div>
          <div className="mt-0.5 text-[11px] text-fg-2">{r.detail}</div>
          {r.active && <div className="mt-1 text-[11px] text-leaf">→ {r.action}</div>}
          <div className="mt-1 text-[10px] text-fg-3">{r.method} · value {String(r.value)} vs threshold {String(r.threshold)}</div>
        </li>))}</ul>
    </Card>
  )
}

/* ------------------------------------------------------------------ Analytics */
export function AnalyticsView() {
  const [yields, setYields] = useState<{ by_crop: { crop: string; kg: number; harvests: number }[]; total_kg: number } | null>(null)
  const [fleetStats, setFleetStats] = useState<{ robot_id: string; samples: number; avg_speed: number; min_battery: number; max_motor_temp: number }[]>([])
  const [history, setHistory] = useState<Record<string, number[]>>({})
  const [daily, setDaily] = useState<Awaited<ReturnType<typeof worldApi.daily>>>([])
  const [wx, setWx] = useState<Awaited<ReturnType<typeof worldApi.weather>>['history']>([])
  const mode = useWorld((s) => s.clock?.mode)
  useEffect(() => {
    const load = async () => {
      api.yields().then(setYields).catch(() => {})
      fetch('/api/analytics/fleet').then((r) => r.json()).then(setFleetStats).catch(() => {})
      worldApi.daily(365).then(setDaily).catch(() => {})
      worldApi.weather(365).then((r) => setWx(r.history)).catch(() => {})
      for (const rid of Object.keys(useLive.getState().fleet)) {
        api.telemetry(rid, 15).then((rows) => setHistory((h) => ({ ...h, [rid]: rows.map((r) => Number(r.battery_pct)) }))).catch(() => {})
      }
    }
    load(); const id = setInterval(load, 20000); return () => clearInterval(id)
  }, [mode])
  const byDate = Object.fromEntries(wx.map((d) => [d.date, d]))
  const water = daily.reduce<{ date: string; rain: number; et0: number; irr: number }[]>((acc, d) => {
    const w = byDate[d.date]
    const prev = acc[acc.length - 1] ?? { rain: 0, et0: 0, irr: 0 }
    acc.push({ date: d.date, rain: prev.rain + (w?.rain ?? 0), et0: prev.et0 + (w?.et0 ?? 0), irr: prev.irr + (d.irr_delivered_mm ?? 0) })
    return acc
  }, [])
  const totals = water[water.length - 1] ?? { rain: 0, et0: 0, irr: 0 }
  const last = daily[daily.length - 1]
  return (
    <div className="scroll h-full overflow-auto p-3">
      <div className="mx-auto grid max-w-[1700px] gap-3" style={{ gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' }}>
        <div className="col-span-12 grid grid-cols-2 gap-3 md:grid-cols-5">
          <Kpi label="Harvested" value={yields ? (yields.total_kg / 1000).toFixed(1) : '—'} unit="t" tone="ok" caption={`${yields?.by_crop.reduce((a, y) => a + y.harvests, 0) ?? 0} section harvests`} />
          <Kpi label="Biomass now" value={last ? last.biomass_t_ha.toFixed(1) : '—'} unit="t/ha" />
          <Kpi label="Rain this season" value={Math.round(totals.rain)} unit="mm" tone="info" />
          <Kpi label="Irrigation applied" value={Math.round(totals.irr)} unit="mm" tone="info" caption="delivered at the root zone" />
          <Kpi label="Reference ET" value={Math.round(totals.et0)} unit="mm" caption="FAO-56 Penman-Monteith" />
        </div>
        <Card className="col-span-12 xl:col-span-6" title="Canopy and biomass" icon={<Sprout size={15} />} right={<Legend items={[{ label: 'LAI', color: 'var(--color-leaf)' }, { label: 'Biomass t/ha', color: 'var(--color-sun)' }]} />}>
          <TimeChart height={200} labels={daily.map((d) => d.date)} fmtX={(s) => fmtDate(s)} yMin={0} rightMin={0}
            series={[{ key: 'lai', label: 'LAI', values: daily.map((d) => d.lai), color: 'var(--color-leaf)', kind: 'area' },
              { key: 'bio', label: 'Biomass', unit: 't/ha', values: daily.map((d) => d.biomass_t_ha), color: 'var(--color-sun)', axis: 'right' }]} />
        </Card>
        <Card className="col-span-12 xl:col-span-6" title="Water balance (cumulative)" icon={<Droplets size={15} />} right={<Legend items={[{ label: 'Rain', color: '#4a7fd0' }, { label: 'Irrigation', color: 'var(--color-sky)' }, { label: 'ET₀', color: 'var(--color-sun)', dashed: true }]} />}>
          <TimeChart height={200} labels={water.map((d) => d.date)} fmtX={(s) => fmtDate(s)} yMin={0}
            series={[{ key: 'rain', label: 'Rain', unit: 'mm', values: water.map((d) => d.rain), color: '#4a7fd0', kind: 'area' },
              { key: 'irr', label: 'Irrigation', unit: 'mm', values: water.map((d) => d.irr), color: 'var(--color-sky)' },
              { key: 'et', label: 'ET₀', unit: 'mm', values: water.map((d) => d.et0), color: 'var(--color-sun)', dashed: true }]} />
        </Card>
        <Card className="col-span-12 lg:col-span-4" title="Yields by crop" icon={<Wheat size={15} />}>
          {!yields?.by_crop.length && <p className="text-xs text-fg-3">No harvest yet. Sections are harvested when the crop is ripe; an early cut yields nothing.</p>}
          {yields?.by_crop.map((y) => <div key={y.crop} className="mb-2 text-xs"><div className="flex justify-between"><span className="flex items-center gap-1.5 capitalize"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: CROP_COLORS[y.crop] }} />{y.crop}</span><span className="num">{(y.kg / 1000).toFixed(2)} t · {y.harvests} harvests</span></div>
            <div className="mt-1 h-1.5 rounded-full bg-line"><div className="h-full rounded-full" style={{ width: `${Math.min(100, (y.kg / Math.max(1, yields.total_kg)) * 100)}%`, background: CROP_COLORS[y.crop] }} /></div></div>)}
        </Card>
        <div className="col-span-12 lg:col-span-4 min-h-[260px]"><EnergyPanel /></div>
        <Card className="col-span-12 lg:col-span-4" title="Fleet · last hour" icon={<Activity size={15} />}>
          <table className="w-full text-left text-xs"><thead className="label"><tr><th className="pb-1 font-medium">unit</th><th className="font-medium">speed</th><th className="font-medium">min batt.</th><th className="font-medium">battery 15 min</th></tr></thead>
            <tbody>{fleetStats.map((r) => <tr key={r.robot_id} className="border-t border-line"><td className="py-1.5 font-medium">{r.robot_id}</td><td className="num">{r.avg_speed} m/s</td><td className="num">{r.min_battery}%</td><td><Spark data={history[r.robot_id] ?? []} w={110} h={20} max={100} /></td></tr>)}</tbody></table>
        </Card>
        <div className="col-span-12 min-h-[300px]"><MissionsPanel /></div>
      </div>
    </div>
  )
}

