/** Keep-out and slow zones of the live farm: draw in the 3D twin, list, delete. */
import { useState } from 'react'
import { Ban, Gauge, Loader2, Trash2 } from 'lucide-react'
import { clsx } from 'clsx'
import { api } from '../lib/api'
import { useLive } from '../store/live'
import { useUI, type DrawPurpose } from '../store/ui'

export function ZonesPanel({ onDraw, className }: { onDraw: (purpose: DrawPurpose) => void; className?: string }) {
  const zones = useLive((s) => s.zones)
  const notify = useUI((s) => s.notify)
  const purpose = useUI((s) => s.drawPurpose)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const remove = async (id: string) => {
    setBusy(id)
    try { await api.deleteZone(id); notify('Zone removed', 'ok') } catch (e) { notify((e as Error).message, 'err') } finally { setBusy(null) }
  }
  const drawing = purpose !== 'boundary'
  return (
    <div className={clsx('pointer-events-auto absolute z-20 w-[240px] rounded-lg border border-line bg-panel/95 text-xs shadow-lg backdrop-blur', className ?? 'right-3 top-3')}>
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Ban size={13} className="text-alert" /><span className="font-medium">Zones</span>
        <span className="ml-auto text-fg-3">{zones.length ? `${zones.filter((z) => z.kind === 'keepout').length} keep-out · ${zones.filter((z) => z.kind === 'slow').length} slow` : 'none'}</span>
      </button>
      {open && (
        <div className="border-t border-line p-2">
          <p className="mb-2 text-[11px] text-fg-3">Ground robots never enter a keep-out; routes go round it. The drone may fly over it, but is never sent into it. A slow zone caps the speed inside it.</p>
          <div className="flex gap-1.5">
            <button className={clsx('btn flex-1 px-2 py-1', purpose === 'keepout' && 'btn-danger')} onClick={() => onDraw('keepout')}><Ban size={12} />Draw keep-out</button>
            <button className={clsx('btn flex-1 px-2 py-1', purpose === 'slow' && 'btn-primary')} onClick={() => onDraw('slow')}><Gauge size={12} />Draw slow zone</button>
          </div>
          {drawing && <p className="mt-1.5 text-[11px] text-sun">Click the corners on the ground; Enter or double-click to close, Esc to cancel.</p>}
          <ul className="mt-2 max-h-48 space-y-1 overflow-auto">
            {zones.map((z) => (
              <li key={z.id} className="flex items-center gap-2 rounded-md bg-panel-2/60 px-2 py-1">
                <span className={clsx('h-2 w-2 rounded-sm', z.kind === 'keepout' ? 'bg-alert' : 'bg-sun')} />
                <span className="truncate">{z.name}{z.kind === 'slow' && z.speed_mps ? ` · ${z.speed_mps} m/s` : ''}</span>
                <button className="ml-auto rounded p-0.5 text-fg-3 hover:bg-line hover:text-alert" aria-label={`Delete ${z.name}`} disabled={busy === z.id} onClick={() => remove(z.id)}>
                  {busy === z.id ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}</button>
              </li>))}
            {!zones.length && <li className="text-[11px] text-fg-3">No zones yet.</li>}
          </ul>
        </div>)}
    </div>
  )
}
