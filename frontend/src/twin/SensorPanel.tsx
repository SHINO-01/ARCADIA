/** The readings beside the sensor view: which sensors are drawn, a top-down scope and the numbers, for the robot being followed.
 * Each row says where its numbers come from: 'live' (sent by the robot's own sensor), 'telemetry' or 'simulated'. */
import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { useLive, liveRegistry } from '../store/live'
import { PROX_RANGE, RobotSensors } from './sensors/robot'
import { SENSORS, tooClose, type SensorId, type SensorSuite } from './sensors/suite'

type Source = 'live' | 'telemetry' | 'simulated'
interface Row { label: string; source: Source; text: string; note?: string; tone?: 'warn' | 'bad' }
const deg = (r: number) => `${((r * 180) / Math.PI).toFixed(1).replace(/^-(0\.0)$/, '$1')}°`
const SIDE = ['ahead', 'ahead left', 'left', 'behind left', 'behind', 'behind right', 'right', 'ahead right']
const side = (a: number) => SIDE[((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8]

/** `pose`: where the robot is drawn now, for its attitude on the slope. */
export function SensorPanel({ suite, robotId, pose, shown, onToggle, compact, className }: { suite: () => SensorSuite | null; robotId: string; pose: (id: string) => { x: number; y: number; z: number; heading: number } | null; shown: Record<SensorId, boolean>; onToggle: (id: SensorId) => void; compact?: boolean; className?: string }) {
  const size = compact ? 132 : 180
  const scope = useRef<HTMLCanvasElement>(null), horizon = useRef<HTMLCanvasElement>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [silent, setSilent] = useState(false)                 // no reading at all since this robot was picked
  const robot = useLive((s) => s.fleet[robotId])
  const name = robot?.name ?? robotId
  const fault = (robot?.fault as { fault?: string } | null | undefined)?.fault ?? null

  useEffect(() => {
    let n = 0
    const since = performance.now()
    for (const c of [scope.current, horizon.current]) c?.getContext('2d')?.clearRect(0, 0, c.width, c.height)      // the last robot's picture
    const tick = () => {
      const s = suite(), q = s?.of(robotId), r = liveRegistry.get(robotId), at = pose(robotId)
      if (!s || !q || !r || !at) { setRows([]); setSilent(performance.now() - since > 4000); return }
      const ratio = Math.min(2, window.devicePixelRatio || 1), ctx = fit(scope.current, size, size, ratio)
      if (ctx) s.drawScope(ctx, robotId, size)
      const lean = q.attitude(r, at), hz = fit(horizon.current, 44, 44, ratio)
      if (hz) drawHorizon(hz, lean.roll, lean.pitch, 44)
      if (n++ % 3) return                                        // the numbers change four times a second, so they can be read
      const now = performance.now()
      if (RobotSensors.lost(r, now)) { setRows([{ label: 'Link', source: 'telemetry', tone: 'bad', text: `no data for ${Math.round((now - r.tLast) / 1000)} s` }]); return }
      const close = q.prox.reduce<{ azimuth: number; distance: number } | null>((a, p) => (p.distance !== null && (!a || p.distance < a.distance) ? { azimuth: p.azimuth, distance: p.distance } : a), null)
      const echo = q.echoes.reduce((a, e) => Math.min(a, e.range), Infinity), moving = q.echoes.filter((e) => e.moving).length
      const crop = s.cropReadings(), docks = Object.values(useLive.getState().docks), dock = docks[0]
      setRows([
        { label: 'LiDAR', source: q.lidarLive ? 'live' : 'simulated', text: `${(q.pointRate / 1000).toFixed(1)}k pts/s`, note: q.nearest === null ? 'nothing raised' : `nearest ${q.nearest.toFixed(1)} m` },
        { label: 'Radar', source: 'simulated', text: `${q.echoes.length} echo${q.echoes.length === 1 ? '' : 'es'}`, note: q.echoes.length ? `nearest ${echo.toFixed(1)} m${moving ? ` · ${moving} moving` : ''}` : 'clear ahead', tone: moving ? 'warn' : undefined },
        { label: 'Proximity', source: 'simulated', text: close ? `${close.distance.toFixed(2)} m` : 'clear', note: close ? side(close.azimuth) : undefined, tone: close && tooClose(close.distance, q.aerial ? PROX_RANGE.air : PROX_RANGE.ground) ? 'bad' : undefined },
        ...(q.aerial ? [{ label: 'Altimeter', source: 'simulated' as const, text: `${(q.altitude ?? 0).toFixed(1)} m` }] : []),
        { label: 'Position', source: 'telemetry', text: `${r.lat.toFixed(6)}, ${r.lng.toFixed(6)}`, note: fault === 'sensor_glitch' ? 'faulty: may be off' : undefined, tone: fault === 'sensor_glitch' ? 'bad' : undefined },
        { label: 'Motion', source: 'telemetry', text: `${r.speed.toFixed(2)} m/s`, note: `${((Math.round(90 - (r.heading * 180) / Math.PI) % 360) + 360) % 360}° · turn ${deg(r.yawRate)}/s` },
        { label: 'Attitude', source: 'simulated', text: `roll ${deg(lean.roll)}`, note: `pitch ${deg(lean.pitch)}` },
        { label: 'Machine', source: 'telemetry', text: `${r.volts > 0 ? `${r.volts.toFixed(1)} V · ` : ''}${Math.round(r.battery)}%`, note: [r.motorTemp > 0 && `motor ${r.motorTemp.toFixed(0)}°`, r.cpu > 0 && `cpu ${Math.round(r.cpu * 100)}%`].filter(Boolean).join(' · ') || undefined /* robots without these sensors send 0 */, tone: r.motorTemp > 88 || r.battery < 15 ? 'bad' : undefined },
        ...(r.latency > 300 ? [{ label: 'Link', source: 'telemetry' as const, text: `${Math.round(r.latency)} ms behind`, tone: 'warn' as const }] : []),
        { label: 'Crop', source: 'telemetry', text: crop.beds ? `NDVI ${crop.mean.toFixed(2)}` : 'no readings', note: crop.beds ? `${crop.beds} beds read` : undefined },
        ...(dock ? [{ label: 'Dock', source: 'simulated' as const, text: `sun ${Math.round(dock.irradiance * 100)}%`, note: `wind ${dock.wind_ms.toFixed(1)} m/s` }] : []),
      ])
    }
    tick()
    const t = setInterval(tick, 85)
    return () => clearInterval(t)
  }, [suite, robotId, pose, fault, size])

  return (
    <div className={clsx('scroll absolute right-2 top-12 z-10 w-[236px] overflow-y-auto rounded-md border border-line bg-bg/85 p-2.5 text-[10px]', className)}>
      <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Sensors shown">
        {SENSORS.map((s) => <button key={s.id} title={s.title} aria-pressed={shown[s.id]} onClick={() => onToggle(s.id)}
          className={clsx('flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5', shown[s.id] ? 'bg-line text-fg' : 'text-fg-3 hover:bg-line')}>
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: shown[s.id] ? s.colour : 'transparent', boxShadow: `inset 0 0 0 1px ${s.colour}` }} />{s.label}</button>)}
      </div>
      <canvas ref={scope} style={{ width: size, height: size }} className="mx-auto block" aria-label={`Top-down sensor scope of ${name}`} />
      <div className="mt-1.5 space-y-1 text-fg-3">
        <div title="LiDAR points: height above the ground">
          <div className="h-1 rounded-full" style={{ background: 'linear-gradient(90deg, #266680, #4dcce6 25%, #73e085 50%, #f2c757 75%, #f58552)' }} />
          <div className="flex justify-between"><span>ground</span><span>0.5</span><span>1.6</span><span>4.5</span><span>10 m</span></div>
        </div>
        <div className="flex justify-between" title="Radar echoes: speed along the beam">{[['#f07a5a', 'closing'], ['#c9d3cc', 'still'], ['#5fade8', 'moving away']].map(([c, t]) => <span key={t} className="flex items-center gap-1"><span className="h-1.5 w-1.5 rotate-45" style={{ boxShadow: `0 0 0 1px ${c}` }} />{t}</span>)}</div>
      </div>
      <div className="mb-1 mt-2 flex items-center justify-between gap-2"><span className="truncate text-[11px] font-semibold text-fg">{name}</span><canvas ref={horizon} style={{ width: 44, height: 44 }} className="shrink-0" aria-hidden /></div>
      <dl className="space-y-1">
        {rows.map((r) => <div key={r.label} className="grid grid-cols-[56px_1fr] gap-x-2">
          <dt className="text-fg-2">{r.label}</dt>
          <dd className="min-w-0 text-right"><span className={clsx('num', r.tone === 'bad' ? 'text-alert' : r.tone === 'warn' ? 'text-sun' : 'text-fg')}>{r.text}</span>
            <div className="flex justify-end text-fg-3">{r.note && <><span className="min-w-0 truncate" title={r.note}>{r.note}</span><span className="shrink-0 whitespace-pre"> · </span></>}<span className={clsx('shrink-0', r.source === 'live' && 'text-leaf')}>{r.source}</span></div></dd>
        </div>)}
        {!rows.length && <div className="text-fg-3">{silent ? 'No telemetry from this robot.' : 'Waiting for the first readings…'}</div>}
      </dl>
    </div>
  )
}

/** Size a canvas for the screen's pixels and hand out a context that draws in CSS pixels. */
function fit(c: HTMLCanvasElement | null, w: number, h: number, ratio: number) {
  if (!c) return null
  const W = Math.round(w * ratio), H = Math.round(h * ratio)
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H }
  const ctx = c.getContext('2d')
  ctx?.setTransform(ratio, 0, 0, ratio, 0, 0)
  return ctx
}

/** An artificial horizon; the slopes of a flat farm are small, so the line moves three times as far as the robot leans. */
function drawHorizon(ctx: CanvasRenderingContext2D, roll: number, pitch: number, size: number) {
  const m = size / 2, r = m - 2
  ctx.clearRect(0, 0, size, size)
  ctx.save()
  ctx.beginPath(); ctx.arc(m, m, r, 0, Math.PI * 2); ctx.clip()
  ctx.fillStyle = '#16303a'; ctx.fillRect(0, 0, size, size)
  ctx.translate(m, m); ctx.rotate(-Math.max(-1, Math.min(1, roll * 3)))
  const y = Math.max(-r, Math.min(r, pitch * 3 * r))
  ctx.fillStyle = '#3a3222'; ctx.fillRect(-size, y, size * 2, size * 2)
  ctx.strokeStyle = '#e8efe9'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(-size, y); ctx.lineTo(size, y); ctx.stroke()
  ctx.restore()
  ctx.strokeStyle = '#e2b44a'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(m - 11, m); ctx.lineTo(m - 4, m); ctx.moveTo(m + 4, m); ctx.lineTo(m + 11, m); ctx.stroke()
  ctx.strokeStyle = '#2b3c34'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(m, m, r, 0, Math.PI * 2); ctx.stroke()
}
