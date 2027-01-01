/** Mission-control shell: left navigation rail + status bar with the world clock (real-time twin or simulation sandbox). */
import { useEffect, useState } from 'react'
import { Activity, Database, Gauge, OctagonAlert, Radio, Satellite, UserRound, LogOut } from 'lucide-react'
import { api } from '../lib/api'
import { clsx } from 'clsx'
import { useLive } from '../store/live'
import { VIEWS } from '../lib/nav'
import { useUI, type View } from '../store/ui'
import { useWorld } from '../store/world'
import { WorldClock } from '../views/WorldView'
import { Dot } from './ui'

export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <rect x="4" y="4" width="56" height="56" rx="16" fill="#12201a" stroke="#2fa864" strokeWidth="2" />
      {[0, 1, 2, 3].map((i) => <rect key={i} x={14 + i * 9.5} y="16" width="5" height="32" rx="2.5" fill={i === 1 ? '#e2b44a' : '#5fd68e'} opacity={0.55 + i * 0.12} transform={`rotate(-18 32 32)`} />)}
    </svg>
  )
}

export function NavRail() {
  const { view, setView, farms, farm, setFarm } = useUI()
  const incidents = useLive((s) => s.incidents.filter((i) => i.state !== 'resolved').length)
  const anomalies = useWorld((s) => s.anomalies.length)
  const live = farms.find((f) => f.status === 'active') ?? (farm?.status === 'active' ? farm : null)
  const disabled = (v: View) => v !== 'plan' && !live
  // Operational views always show the live twin, even if a draft farm is open in the planner.
  const go = (v: View) => { if (v !== 'plan' && live && farm?.id !== live.id) setFarm(live); setView(v) }
  return (
    <nav aria-label="Views" className="flex w-[76px] shrink-0 flex-col items-center border-r border-line bg-panel py-3">
      <div className="mb-5 flex flex-col items-center gap-1.5">
        <Logo />
        <span className="text-[9px] font-semibold tracking-[0.24em] text-fg-2">ARCADIA</span>
      </div>
      {VIEWS.map(({ id, label, icon: Icon, key }) => {
        const badge = id === 'alerts' ? incidents + anomalies : 0
        return (
          <button key={id} onClick={() => go(id)} disabled={disabled(id)} title={`${label} (${key})`} aria-current={view === id ? 'page' : undefined}
            className={clsx('relative mb-1 flex w-[64px] cursor-pointer flex-col items-center gap-1 rounded-xl px-1 py-2.5 text-[10px] font-medium transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-30',
              view === id ? 'bg-leaf-2/15 text-leaf' : 'text-fg-3 hover:bg-line/70 hover:text-fg')}>
            {view === id && <span className="absolute -left-1.5 top-1/2 h-6 w-1 -translate-y-1/2 rounded-r bg-leaf" />}
            <Icon size={18} strokeWidth={1.8} />{label}
            {badge > 0 && <span className="num absolute right-1.5 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-alert px-1 text-[9px] font-bold text-white">{badge}</span>}
          </button>
        )
      })}
      <div className="mt-auto flex flex-col items-center gap-2 text-fg-3"><span className="kbd">1-6</span></div>
    </nav>
  )
}

const TITLES: Record<View, string> = { plan: 'Farm setup', world: 'World model', ops: 'Field operations', twin: '3D twin', alerts: 'Alerts & risk', analytics: 'Analytics' }

export function StatusBar({ fps }: { fps: number }) {
  const connected = useLive((s) => s.connected)
  const bridge = useLive((s) => s.bridge)
  const rate = useLive((s) => s.telemetryRate)
  const fleet = useLive((s) => s.fleet)
  const { farm, view } = useUI()
  const active = Object.values(fleet).filter((r) => r.active).length
  const real = Object.values(fleet).some((r) => r.real)
  const estop = useLive((s) => s.estop)
  const notify = useUI((s) => s.notify)
  const user = useUI((s) => s.user)
  const toggleEstop = async () => {
    try {
      if (estop) { if (!window.confirm('Release the emergency stop? Robots will accept missions again.')) return; await api.estopRelease(); notify('Emergency stop released', 'ok') }
      else {
        await api.estop()
        const unheard = Object.values(useLive.getState().fleet).filter((r) => r.real && r.active && (r.status === 'offline' || !useLive.getState().bridge?.ros_connected)).map((r) => r.id)
        notify(unheard.length ? `EMERGENCY STOP set, but ${unheard.join(', ')} cannot be reached: stop it by hand` : 'EMERGENCY STOP sent to every robot', 'err')
      }
    } catch (e) { notify((e as Error).message, 'err') }
  }
  const bridgeTone = bridge?.ros_connected ? 'var(--color-leaf)' : bridge?.mode === 'headless' ? 'var(--color-sun)' : 'var(--color-alert)'
  return (
    <header className="flex h-12 shrink-0 items-center gap-4 border-b border-line bg-panel px-4 text-[11px] text-fg-2">
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="whitespace-nowrap text-sm font-semibold text-fg">{TITLES[view]}</h1>
        {farm && <span className="hidden truncate text-fg-3 lg:inline">· {farm.name}</span>}
        {farm && <span className={clsx('chip', farm.status === 'active' ? 'bg-leaf-2/20 text-leaf' : 'bg-line text-fg-2')}>{farm.status}</span>}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3 whitespace-nowrap xl:gap-4">
        <WorldClock />
        <span className="h-4 w-px bg-line" />
        <button onClick={toggleEstop} aria-pressed={estop} title={estop ? 'Emergency stop engaged: click to release' : 'Emergency stop: halt every robot now'}
          className={clsx('flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-bold tracking-wide transition-colors', estop ? 'animate-pulse border-alert bg-alert text-white' : 'border-alert/70 bg-alert/15 text-alert hover:bg-alert/30')}>
          <OctagonAlert size={12} />{estop ? <span>STOPPED<span className="hidden 2xl:inline"> · release</span></span> : 'E-STOP'}</button>
        <span className="h-4 w-px bg-line" />
        <span className="flex items-center gap-1.5" title="Dashboard link"><Dot color={connected ? 'var(--color-leaf)' : 'var(--color-alert)'} pulse={connected} />link</span>
        <span className="flex items-center gap-1.5" title={`Robot link: ${bridge?.mode ?? '—'}`}><Radio size={12} style={{ color: bridgeTone }} /><span className="mono hidden w-[96px] truncate lg:inline">{bridge?.ros_connected ? (real ? 'ROS 2 · real' : 'ROS 2 · Webots') : bridge?.mode === 'headless' ? 'headless twin' : bridge?.mode ?? '—'}</span></span>
        <span className="mono hidden w-[58px] items-center gap-1.5 md:flex" title="telemetry frames/s"><Satellite size={12} className="shrink-0 text-sky" />{rate} Hz</span>
        <span className="mono hidden w-[40px] items-center gap-1.5 md:flex" title="robots active / cap"><Activity size={12} className="shrink-0 text-leaf" />{active}/2</span>
        <span className={clsx('mono hidden w-[44px] items-center gap-1.5 2xl:flex', view !== 'ops' && view !== 'plan' && 'invisible')} title="map fps"><Gauge size={12} className={clsx('shrink-0', fps >= 55 ? 'text-leaf' : fps >= 30 ? 'text-sun' : 'text-alert')} />{fps}</span>
        <span className="mono hidden w-[76px] items-center gap-1.5 2xl:flex" title="telemetry rows this session"><Database size={12} className="shrink-0 text-fg-3" />{bridge?.telemetry ?? 0}</span>
        <span className="hidden w-[64px] text-right 2xl:inline"><WallClock /></span>
        {user && <>
          <span className="h-4 w-px bg-line" />
          <span className="flex items-center gap-1.5" title={`Signed in as ${user.username} (${user.role})`}><UserRound size={12} className="shrink-0 text-fg-3" /><span className="hidden max-w-[90px] truncate xl:inline">{user.username}</span><span className="chip bg-line text-fg-2">{user.role}</span></span>
          <button className="btn-ghost" title="Sign out" onClick={() => api.logout().then(() => location.reload())}><LogOut size={12} /></button>
        </>}
      </div>
    </header>
  )
}

/** Shown when the live link has been down for a few seconds: everything on screen is then old. */
export function LinkBanner() {
  const lostAt = useLive((s) => s.lostAt)
  const [shownFor, setShownFor] = useState<number | null>(null)
  useEffect(() => { if (!lostAt) return; const id = setTimeout(() => setShownFor(lostAt), 3000); return () => clearTimeout(id) }, [lostAt])
  if (!lostAt || shownFor !== lostAt) return null
  return (
    <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-alert/60 bg-alert/15 px-4 py-1.5 text-xs text-fg">
      <OctagonAlert size={13} className="shrink-0 text-alert" />
      <span><b>Live link lost</b> at {new Date(lostAt).toLocaleTimeString()}. Robot positions and states below are out of date. Reconnecting…</span>
    </div>
  )
}

function WallClock() {
  const [t, setT] = useState(() => new Date())
  useEffect(() => { const id = setInterval(() => setT(new Date()), 1000); return () => clearInterval(id) }, [])
  return <span className="mono text-fg-3" title="wall clock">{t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
}
