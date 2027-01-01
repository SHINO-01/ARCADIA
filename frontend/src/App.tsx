import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { FarmMap, type FarmMapHandle } from './components/FarmMap'
import { LinkBanner, NavRail, StatusBar } from './components/Shell'
import { VIEW_KEYS } from './lib/nav'
import { Onboarding } from './components/Onboarding'
import { Login } from './components/Login'
import type { Session } from './lib/types'
import { SandboxBar, WorldView } from './views/WorldView'
import { IncidentCard } from './panels/IncidentsPanel'
import { AlertsView, AnalyticsView, OpsView, PlanView, TwinView } from './views/views'
import { api } from './lib/api'
import { useLive } from './store/live'
import { useUI } from './store/ui'

export default function App() {
  const connect = useLive((s) => s.connect)
  const { view, setView, toast, dispatchArm, armDispatch, farm, selected, select, clearRoute, route, popRoutePoint, notify, mapSlot, onboarding, setOnboarding } = useUI()
  const [drawn, setDrawn] = useState<{ feature: GeoJSON.Feature<GeoJSON.Polygon>; areaM2: number } | null>(null)
  const [fps, setFps] = useState(0)
  const mapRef = useRef<FarmMapHandle>(null)
  const mainRef = useRef<HTMLElement>(null)
  const [rect, setRect] = useState<{ top: number; left: number; width: number; height: number } | null>(null)

  // identity: ask who we are; the login screen gates everything when the deployment requires it
  const [session, setSession] = useState<Session | null | 'error'>(null)
  const setUser = useUI((s) => s.setUser)
  useEffect(() => {
    let alive = true
    api.session().then((s) => { if (alive) { setSession(s); setUser(s.user) } }).catch(() => alive && setSession('error'))
    const expired = () => { setSession((s) => (s && s !== 'error' && s.auth_required ? { ...s, user: null } : s)); setUser(null) }
    window.addEventListener('arcadia:unauthorised', expired)
    return () => { alive = false; window.removeEventListener('arcadia:unauthorised', expired) }
  }, [setUser])
  const needsLogin = session === null || session === 'error' || (session.auth_required && !session.user)
  useEffect(() => { if (!needsLogin) return connect() }, [connect, needsLogin])

  // keyboard: 1-5 views, Esc, S stop, H dock, Backspace undo waypoint
  useEffect(() => {
    const order = (label: string, fn: (id: string) => Promise<unknown>) => Promise.all(selected.map(fn))
      .then(() => notify(`${label} → ${selected.join(', ')}`, 'ok')).catch((err) => notify(`${label} failed: ${(err as Error).message}`, 'err'))
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return   // browser shortcuts and held keys are not orders
      if (e.key === 'Escape') { if (dispatchArm) armDispatch(null); else if (route.length) clearRoute(); else select([]) }
      if (e.key in VIEW_KEYS) {
        const v = VIEW_KEYS[e.key]
        const live = useUI.getState().farms.find((f) => f.status === 'active')
        if (v === 'plan') setView(v)
        else if (live) { if (farm?.id !== live.id) useUI.getState().setFarm(live); setView(v) }
      }
      if (selected.length && view === 'ops') {
        if (e.key === 's' || e.key === 'S') order('Stop', api.stop)
        if (e.key === 'h' || e.key === 'H') order('Return to dock', api.returnHome)
        if (e.key === 'Backspace' && route.length) popRoutePoint()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dispatchArm, armDispatch, farm, selected, select, view, setView, route, clearRoute, popRoutePoint, notify])

  // Keep the single map instance glued to the active view placeholder (MapSlot).
  const mapVisible = view === 'plan' && !!mapSlot   // the satellite map only draws the field boundary; everything after is the 3D twin
  useEffect(() => {
    if (!mapSlot || !mainRef.current) { setRect(null); return }
    const sync = () => {
      const m = mainRef.current!.getBoundingClientRect(); const r = mapSlot.getBoundingClientRect()
      setRect({ top: r.top - m.top, left: r.left - m.left, width: r.width, height: r.height })
    }
    sync()
    const ro = new ResizeObserver(sync); ro.observe(mapSlot); ro.observe(mainRef.current)
    window.addEventListener('resize', sync)
    return () => { ro.disconnect(); window.removeEventListener('resize', sync) }
  }, [mapSlot, view])

  if (session === null) return <div className="flex h-full items-center justify-center bg-bg text-xs text-fg-3">Connecting…</div>
  if (session === 'error') return <div className="flex h-full items-center justify-center bg-bg text-xs text-alert">The API is not reachable. Is the stack running?</div>
  if (needsLogin) return <Login demo={!!session.demo_login} onLogin={(user) => { setSession({ ...session, user }); setUser(user) }} />
  return (
    <div className="flex h-full">
      <NavRail />
      <div className="flex min-w-0 flex-1 flex-col">
        <StatusBar fps={fps} />
        <LinkBanner />
        <SandboxBar />
        <main ref={mainRef} className="relative min-h-0 flex-1 bg-bg">
          {view === 'plan' && <PlanView drawn={drawn} onStartDraw={() => mapRef.current?.startDraw()} onClearDraw={() => { mapRef.current?.clearDraw(); setDrawn(null) }}
            onImported={(feature, areaM2) => { setDrawn({ feature, areaM2 }); mapRef.current?.showBoundary(feature) }} />}
          {view === 'world' && <WorldView />}
          {view === 'ops' && <OpsView />}
          {view === 'twin' && <TwinView />}
          {view === 'alerts' && <AlertsView />}
          {view === 'analytics' && <AnalyticsView />}
          {/* Single map instance positioned over the active view's MapSlot; never re-mounted */}
          <div className={clsx('absolute overflow-hidden rounded-lg', !mapVisible && 'pointer-events-none opacity-0')}
            style={rect && mapVisible ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height } : { top: 0, left: 0, width: 2, height: 2 }}>
            <FarmMap ref={mapRef} visible={mapVisible} onFps={setFps} onDrawn={(feature, areaM2) => {
              const purpose = useUI.getState().drawPurpose
              if (purpose === 'boundary') { setDrawn({ feature, areaM2 }); return }
              const n = useLive.getState().zones.filter((z) => z.kind === purpose).length + 1
              api.createZone({ kind: purpose, name: purpose === 'keepout' ? `Keep-out ${n}` : `Slow zone ${n}`, polygon: feature.geometry.coordinates[0], speed_mps: purpose === 'slow' ? 0.8 : undefined })
                .then(() => useUI.getState().notify(purpose === 'keepout' ? 'Keep-out zone added: routes now go round it' : 'Slow zone added (0.8 m/s)', 'ok'))
                .catch((e) => useUI.getState().notify((e as Error).message, 'err'))
              mapRef.current?.clearDraw(); useUI.getState().setDrawPurpose('boundary')
            }} />
            {view === 'plan' && onboarding && <Onboarding onClose={() => setOnboarding(false)}
              onLocate={(lng, lat) => mapRef.current?.flyTo(lng, lat, 15.5)}
              onDraw={() => { setOnboarding(false); mapRef.current?.startDraw() }} />}
            {view === 'ops' && <div className="pointer-events-none absolute right-12 top-3 z-20 rounded-md bg-bg/80 px-2 py-1 text-[10px] text-fg-3">click unit · ctrl+click multi · right-click move · shift+right-click waypoint</div>}
          </div>
        </main>
      </div>
      <IncidentCard />
      {toast && <div className={clsx('anim-slide-up absolute bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-md border px-3 py-2 text-xs shadow-xl',
        toast.kind === 'ok' && 'border-leaf-2 bg-panel text-leaf', toast.kind === 'err' && 'border-alert bg-panel text-alert', toast.kind === 'info' && 'border-line-2 bg-panel text-fg')}>{toast.msg}</div>}
    </div>
  )
}
