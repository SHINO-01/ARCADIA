import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Truck, Wrench, X } from 'lucide-react'
import { api } from '../lib/api'
import { faultText } from '../lib/fault'
import { useLive } from '../store/live'
import { useUI } from '../store/ui'
import { Chip, Panel } from '../components/ui'
import { fmt } from '../lib/format'
import type { Incident } from '../lib/types'

const STATE_TONE: Record<string, 'neutral' | 'ok' | 'warn' | 'bad' | 'info'> = { open: 'bad', acknowledged: 'warn', recovering: 'info', resolved: 'neutral' }

export function IncidentsPanel() {
  const incidents = useLive((s) => s.incidents)
  const setIncidents = useLive((s) => s.setIncidents)
  const notify = useUI((s) => s.notify)
  useEffect(() => { api.incidents().then(setIncidents).catch(() => {}) }, [setIncidents])
  const open = incidents.filter((i) => i.state !== 'resolved')
  const resolved = incidents.filter((i) => i.state === 'resolved').slice(0, 10)
  return (
    <Panel title={<span className="flex items-center gap-1.5"><AlertTriangle size={12} />Maintenance &amp; alerts</span>}
      right={open.length > 0 ? <Chip tone="bad">{open.length} open</Chip> : <Chip tone="ok">all clear</Chip>} bodyClass="p-2">
      {open.length === 0 && <p className="px-1 py-2 text-xs text-fg-3">No active incidents. The Chaos Engine injects faults on its configured interval.</p>}
      <ul className="space-y-1.5">
        {open.map((i) => <IncidentRow key={i.id} i={i} notify={notify} />)}
      </ul>
      {resolved.length > 0 && <>
        <div className="mt-3 mb-1 px-1 text-[10px] uppercase tracking-wide text-fg-3">Resolved</div>
        <ul className="space-y-0.5">{resolved.map((i) => (
          <li key={i.id} className="flex items-center gap-2 px-1 py-0.5 text-[11px] text-fg-2"><Check size={11} className="text-leaf" /><span className="mono text-fg-3">{i.robot_id}</span><span className="truncate">{i.title}</span><span className="mono ml-auto text-fg-3">{i.resolved_at ? fmt.time(i.resolved_at) : ''}</span></li>
        ))}</ul>
      </>}
    </Panel>
  )
}

export function IncidentRow({ i, notify }: { i: Incident; notify: (m: string, k?: 'ok' | 'err' | 'info') => void }) {
  return (
    <li className="rounded-md border border-line bg-panel-2/40 p-2 text-xs">
      <div className="flex items-center gap-2">
        <Chip tone={STATE_TONE[i.state] ?? 'neutral'}>{i.state}</Chip>
        <span className="mono text-fg-3">{i.robot_id}</span>
        <span className="font-semibold">{i.kind}</span>
        {i.requires_tow && <Chip tone="warn"><Truck size={10} />tow</Chip>}
        <span className="mono ml-auto text-[10px] text-fg-3">{fmt.time(i.created_at)}</span>
      </div>
      <div className="mt-1 text-fg-2">{i.title}</div>
      {i.detail && <div className="mono mt-1 truncate text-[10px] text-fg-3">{faultText((i.detail as { params?: unknown }).params ?? i.detail)}</div>}
      {i.state !== 'resolved' && i.state !== 'recovering' && (
        <div className="mt-2 flex gap-1.5">
          {i.state === 'open' && <button className="btn" onClick={() => api.ackIncident(i.id).then(() => notify('Acknowledged', 'ok')).catch((e) => notify(e.message, 'err'))}><Check size={12} />ack</button>}
          <button className="btn btn-primary" onClick={() => api.recoverIncident(i.id).then(() => notify(i.requires_tow ? 'Logistics AGV dispatched for tow recovery' : 'Remote subsystem reset issued', 'ok')).catch((e) => notify(e.message, 'err'))}>
            {i.requires_tow ? <><Truck size={12} />dispatch tow</> : <><Wrench size={12} />remote reset</>}
          </button>
        </div>
      )}
      {i.state === 'recovering' && <div className="mt-1.5 text-[10px] text-sky">Recovery protocol running{i.recovery_mission_id ? ` · mission ${fmt.short(i.recovery_mission_id)}` : ''}</div>}
    </li>
  )
}

/** New-incident card. It never covers the emergency stop or takes the pointer away from the map, and it
 *  stays until the order went through or the operator puts it aside. */
export function IncidentCard() {
  const inc = useLive((s) => s.pendingModal)
  const dismiss = useLive((s) => s.dismissModal)
  const waiting = useLive((s) => s.incidents.filter((i) => i.state === 'open').length)
  const notify = useUI((s) => s.notify)
  const setView = useUI((s) => s.setView)
  const view = useUI((s) => s.view)
  const [busy, setBusy] = useState(false)
  if (!inc) return null
  const others = Math.max(0, waiting - 1)
  const act = async (recover: boolean) => {
    setBusy(true)
    try {
      if (recover) { await api.recoverIncident(inc.id); notify(inc.requires_tow ? 'Logistics AGV dispatched: towing to the repair station' : 'Remote reset issued', 'ok') }
      else await api.ackIncident(inc.id)
      dismiss(inc.id)                                        // a newer incident may have taken the card meanwhile
    } catch (e) { notify((e as Error).message, 'err') } finally { setBusy(false) }
  }
  return (
    <div role="alertdialog" aria-label={`Incident: ${inc.title}`} className="anim-slide-up absolute right-4 top-14 z-40 w-[340px] rounded-lg border border-alert/60 bg-panel p-3 shadow-2xl">
      <div className="flex items-center gap-2 text-[11px] text-alert"><AlertTriangle size={13} />New incident · {inc.severity.toLowerCase()}
        <button className="btn-ghost ml-auto" title="Put aside (it stays in Alerts)" aria-label="Put aside" onClick={() => dismiss(inc.id)}><X size={13} /></button></div>
      <div className="mt-1 text-sm font-semibold">{inc.title}</div>
      <div className="mono mt-0.5 text-[11px] text-fg-3">{inc.robot_id} · {inc.kind}</div>
      <p className="mt-2 text-xs text-fg-2">
        {inc.requires_tow ? 'The unit is stranded. The logistics AGV can fetch it and bring it to the repair station.' : inc.kind === 'geofence' ? 'The unit stopped inside a keep-out zone. A remote reset lets it drive out again; it does not lift the zone.' : 'The unit is degraded but mobile. A remote reset clears the fault without a tow.'}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
        {others > 0 && view !== 'alerts' && <button className="btn-ghost mr-auto text-[11px] text-fg-2" onClick={() => { dismiss(); setView('alerts') }}>{others} more open</button>}
        <button className="btn" disabled={busy} onClick={() => act(false)}><Check size={12} />Acknowledge</button>
        <button className={inc.requires_tow ? 'btn btn-danger' : 'btn btn-primary'} disabled={busy} onClick={() => act(true)}>{inc.requires_tow ? <><Truck size={12} />Dispatch tow</> : <><Wrench size={12} />Remote reset</>}</button>
      </div>
    </div>
  )
}
