/**
 * Live state store. One WebSocket (/ws/telemetry) multiplexes throttled telemetry frames and
 * dashboard events. Telemetry is written into a mutable, render-free registry consumed by the
 * Altara canvas renderer at 60fps; only coarse state (status, battery) touches React.
 */
import { create } from 'zustand'
import { api } from '../lib/api'
import { worldApi } from '../lib/world'
import { useWorld } from './world'
import type { BridgeStatus, DockReading, FeedEvent, Incident, Mission, Robot, TelemetryFrame, Zone } from '../lib/types'

export interface TrackPoint { x: number; y: number; lat: number; lng: number; t: number }
export interface LiveRobot {
  id: string
  type: string
  // interpolation targets (lat/lng for the map, ENU metres for the 3D twin)
  lat: number; lng: number; x: number; y: number; z: number; heading: number; speed: number
  prevLat: number; prevLng: number; prevX: number; prevY: number; prevHeading: number
  tPrev: number; tNext: number
  battery: number; status: string; latency: number
  // machine readings, and motion worked out from one sample to the next (the sensor view)
  volts: number; motorTemp: number; cpu: number; accel: number; yawRate: number; tLast: number
  ref: { t: number; speed: number; heading: number }     // the sample the last motion was worked out from
  trail: TrackPoint[]
}

/** Render-free registry (not in React state) */
/** Real LiDAR scans by robot (robot frame), read by the twin's render loop; not React state. */
export const liveScans = new Map<string, { t: number; xyz: number[]; range: number; n: number }>()
export const liveRegistry = new Map<string, LiveRobot>()
/** Live bed-section state pushed by the backend ('section' messages), keyed by section id. */
export const sectionOverrides = new Map<string, Record<string, unknown>>()
/** Rendered bed state for the 3D twin ('field_state': [height, r, g, b, weeds] per section), what Webots draws too. */
export const fieldVisuals = new Map<string, number[]>()
export const fieldDirty = new Set<string>()
let cellVersion = 0
let fieldVersion = 0

function ingestTelemetry(f: TelemetryFrame) {
  if (f.lat == null || f.lng == null) return
  const now = performance.now()
  let r = liveRegistry.get(f.robot_id)
  const taken = f.stamp ? f.stamp * 1000 : Date.now()
  if (!r) {
    r = { id: f.robot_id, type: f.type ?? 'ugv', lat: f.lat, lng: f.lng, x: f.x, y: f.y, z: f.z, heading: f.heading, speed: f.speed,
      prevLat: f.lat, prevLng: f.lng, prevX: f.x, prevY: f.y, prevHeading: f.heading, tPrev: now, tNext: now + 200, battery: f.battery_pct,
      status: f.status, latency: f.latency_ms ?? 0, volts: f.battery_v, motorTemp: f.motor_temp_c, cpu: f.cpu_load, accel: 0, yawRate: 0, tLast: now, ref: { t: taken, speed: f.speed, heading: f.heading }, trail: [] }
    liveRegistry.set(f.robot_id, r)
  } else {
    const dt = (taken - r.ref.t) / 1000                  // between samples, not arrivals: the network bunches them up
    if (dt > 0.08 || dt < 0) {
      const k = dt > 2 || dt < 0 ? 0 : 1, turn = Math.atan2(Math.sin(f.heading - r.ref.heading), Math.cos(f.heading - r.ref.heading))
      r.accel += ((k * (f.speed - r.ref.speed)) / dt - r.accel) * 0.3; r.yawRate += ((k * turn) / dt - r.yawRate) * 0.3
      r.ref = { t: taken, speed: f.speed, heading: f.heading }
    }
    r.tLast = now; r.volts = f.battery_v; r.motorTemp = f.motor_temp_c; r.cpu = f.cpu_load
    r.prevLat = r.lat; r.prevLng = r.lng; r.prevX = r.x; r.prevY = r.y; r.prevHeading = r.heading
    r.tPrev = now; r.tNext = now + Math.min(400, Math.max(120, now - (r.tPrev || now)))
    r.lat = f.lat; r.lng = f.lng; r.x = f.x; r.y = f.y; r.z = f.z; r.heading = f.heading; r.speed = f.speed
    r.battery = f.battery_pct; r.status = f.status; r.latency = f.latency_ms ?? 0
    if (f.type) r.type = f.type
  }
  const last = r.trail[r.trail.length - 1]
  if (!last || Math.hypot(last.x - f.x, last.y - f.y) > 0.5) {
    r.trail.push({ x: f.x, y: f.y, lat: f.lat, lng: f.lng, t: now })
    if (r.trail.length > 400) r.trail.shift()
  }
}

interface LiveState {
  connected: boolean
  lostAt: number | null              // when the live link dropped (null while connected)
  bridge: BridgeStatus | null
  fleet: Record<string, Robot>
  docks: Record<string, DockReading>
  energyHist: Record<string, number[]>
  incidents: Incident[]
  pendingModal: Incident | null
  missions: Mission[]
  feed: FeedEvent[]
  dispatchPaused: boolean
  chaosFlash: { robot_id: string; fault: string; t: number } | null
  cellVersion: number
  fieldVersion: number
  estop: boolean
  zones: Zone[]
  auditTick: number
  telemetryRate: number
  setFleet: (robots: Robot[]) => void
  setIncidents: (i: Incident[]) => void
  setMissions: (m: Mission[]) => void
  dismissModal: (id?: string) => void
  connect: () => () => void
}

let feedId = 0

/** The new-incident card only while its incident still waits for somebody (it may be handled on another screen). */
const stillOpen = (card: Incident | null, incidents: Incident[]) => (card && incidents.some((i) => i.id === card.id && i.state === 'open') ? card : null)
let rateCount = 0

export const useLive = create<LiveState>((set, get) => ({
  connected: false, lostAt: null, bridge: null, fleet: {}, docks: {}, energyHist: {}, incidents: [], pendingModal: null, missions: [], feed: [],
  dispatchPaused: false, chaosFlash: null, cellVersion: 0, fieldVersion: 0, estop: false, zones: [], auditTick: 0, telemetryRate: 0,
  setFleet: (robots) => set({ fleet: Object.fromEntries(robots.map((r) => [r.id, { ...get().fleet[r.id], ...r }])) }),
  setIncidents: (incidents) => set({ incidents }),
  setMissions: (missions) => set({ missions }),
  dismissModal: (id) => set((s) => (!id || s.pendingModal?.id === id ? { pendingModal: null } : s)),
  connect: () => {
    let ws: WebSocket | null = null
    let closed = false
    let retry = 1000
    const rateTimer = setInterval(() => { set({ telemetryRate: rateCount }); rateCount = 0 }, 1000)

    const pushFeed = (e: Omit<FeedEvent, 'id' | 't'>) =>
      set((s) => ({ feed: [{ id: ++feedId, t: Date.now(), ...e }, ...s.feed].slice(0, 120) }))

    const refetchField = () => worldApi.fieldState().then((s) => { for (const [id, v] of Object.entries(s)) { fieldVisuals.set(id, v); fieldDirty.add(id) } }).catch(() => {})
    const open = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws'
      ws = new WebSocket(`${proto}://${location.host}/ws/telemetry`)
      ws.onopen = () => {
        if (get().lostAt) refetchField()                    // bed updates are sent as changes only: catch up on what was missed
        set({ connected: true, lostAt: null }); retry = 1000
      }
      ws.onclose = (ev) => {
        set((s) => ({ connected: false, lostAt: s.lostAt ?? Date.now() }))
        const again = () => { if (!closed) setTimeout(open, (retry = Math.min(retry * 1.6, 10000))) }
        if (ev.code !== 4401) return again()
        // the session this socket was opened with has ended; after a password change the browser holds a new one
        api.session().then((s) => { if (s.user || !s.auth_required) again(); else { closed = true; window.dispatchEvent(new Event('arcadia:unauthorised')) } }).catch(again)
      }
      ws.onerror = () => ws?.close()
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data)
        switch (m.t) {
          case 'telemetry': rateCount++; ingestTelemetry(m as TelemetryFrame); break
          case 'snapshot': {
            const fleet = m.fleet as Record<string, Robot>
            set({ pendingModal: stillOpen(get().pendingModal, (m.incidents as Incident[]) ?? []), fleet, bridge: m.bridge, dispatchPaused: !!m.dispatch_paused, estop: !!m.estop, zones: (m.zones as Zone[]) ?? get().zones,
              // unresolved incidents as they are now; resolved ones already listed stay
              incidents: [...((m.incidents as Incident[]) ?? []), ...get().incidents.filter((i) => i.state === 'resolved')],
              docks: Object.fromEntries((m.energy as DockReading[]).map((d) => [d.slug, d])) })
            break
          }
          case 'fleet': set((s) => ({ fleet: { ...s.fleet, [m.robot.id]: { ...s.fleet[m.robot.id], ...m.robot } } })); break
          case 'fleet_reset': {
            liveRegistry.clear(); sectionOverrides.clear(); fieldVisuals.clear(); fieldDirty.clear()      // bed ids repeat from farm to farm
            set({ fleet: Object.fromEntries((m.robots as Robot[]).map((r) => [r.id, r])), feed: [], pendingModal: null, cellVersion: ++cellVersion })
            refetchField()
            break
          }
          case 'bridge': set({ bridge: m }); break
          case 'energy': set((s) => {
            const energyHist = { ...s.energyHist }
            for (const d of m.docks as DockReading[]) energyHist[d.slug] = [...(energyHist[d.slug] ?? []), d.generated_kw].slice(-60)
            return { docks: Object.fromEntries((m.docks as DockReading[]).map((d) => [d.slug, d])), energyHist }
          }); break
          case 'dispatch': set({ dispatchPaused: !!m.paused }); break
          case 'diagnostics': set((s) => {
            const fleet = { ...s.fleet }
            for (const [rid, diag] of Object.entries(m.robots as Record<string, Robot['diagnostics']>)) if (fleet[rid]) fleet[rid] = { ...fleet[rid], diagnostics: diag }
            return { fleet }
          }); break
          case 'section': {
            const { t: _t, id, ...rest } = m
            sectionOverrides.set(id, { ...(sectionOverrides.get(id) ?? {}), ...rest })
            cellVersion++
            set({ cellVersion })
            if (m.op === 'harvest' && m.kg) pushFeed({ kind: 'harvested', robot_id: m.by ?? null, section: id, severity: 'INFO', payload: { kg: m.kg, was: m.was } })
            break
          }
          case 'sections': {
            for (const it of m.items as Record<string, unknown>[]) {
              const { t: _t, id, ...rest } = it
              sectionOverrides.set(id as string, { ...(sectionOverrides.get(id as string) ?? {}), ...rest })
            }
            cellVersion++
            set({ cellVersion })
            useWorld.getState().apply(m)
            break
          }
          case 'estop': set({ estop: !!m.engaged }); pushFeed({ kind: m.engaged ? 'estop' : 'estop_release', robot_id: null, severity: m.engaged ? 'ERROR' : 'INFO', payload: { by: m.by } }); break
          case 'zones': set({ zones: (m.zones as Zone[]) ?? [] }); break
          case 'scan': liveScans.set(m.robot_id, { t: Date.now(), xyz: m.xyz, range: m.range, n: m.n }); break
          case 'audit': set((s) => ({ auditTick: s.auditTick + 1 })); break
          case 'field_state': {
            for (const [id, v] of Object.entries(m.s as Record<string, number[]>)) { fieldVisuals.set(id, v); fieldDirty.add(id) }
            fieldVersion++
            set({ fieldVersion })
            break
          }
          case 'sections_sync': { // the world switched timelines: every section's state and observation is replaced
            sectionOverrides.clear()
            for (const it of m.items as Record<string, unknown>[]) {
              const { id, ...rest } = it
              sectionOverrides.set(id as string, rest)
            }
            cellVersion++
            set({ cellVersion })
            break
          }
          case 'world': case 'world_day': case 'world_mode': case 'forecast': case 'analysis': useWorld.getState().apply(m); break
          case 'anomaly': pushFeed({ kind: 'anomaly', robot_id: null, severity: m.anomaly.severity === 'critical' ? 'ERROR' : 'WARN', payload: { title: m.anomaly.title } }); break
          case 'event': {
            const e = m.event
            if (e.kind !== 'section_observed' && e.kind !== 'section_seen') pushFeed({ kind: e.kind, robot_id: e.robot_id, section: e.section, severity: e.severity, payload: e.payload ?? {} })
            break
          }
          case 'mission': set((s) => {
            const idx = s.missions.findIndex((x) => x.id === m.id)
            const missions = [...s.missions]
            if (idx >= 0) missions[idx] = { ...missions[idx], status: m.status, result: m.result ?? missions[idx].result }
            else missions.unshift({ id: m.id, status: m.status, robot_id: m.robot_id, kind: m.kind ?? '?', farm_id: null, priority: 5,
              source: 'auto', target_section: null, waypoints: null, payload: null, result: null, created_at: new Date().toISOString(),
              dispatched_at: null, completed_at: null, note: null })
            return { missions: missions.slice(0, 80) }
          }); break
          case 'incident': {
            set((s) => {
              const idx = s.incidents.findIndex((x) => x.id === m.id)
              const incidents = [...s.incidents]
              const inc: Incident = idx >= 0 ? { ...incidents[idx], ...m } : { id: m.id, farm_id: null, robot_id: m.robot_id, kind: m.kind,
                severity: m.requires_tow ? 'ERROR' : 'WARN', state: m.state ?? 'open', title: m.title ?? m.kind, detail: m.detail ?? null,
                recovery_mission_id: m.recovery_mission_id ?? null, requires_tow: !!m.requires_tow, created_at: new Date().toISOString(),
                acknowledged_at: null, resolved_at: null }
              if (idx >= 0) incidents[idx] = inc; else incidents.unshift(inc)
              const pendingModal = idx < 0 && inc.state === 'open' ? inc : stillOpen(s.pendingModal, incidents)
              return { incidents, pendingModal }
            })
            if (m.state === 'open' || !m.state) pushFeed({ kind: 'incident', robot_id: m.robot_id, severity: 'ERROR', payload: { title: m.title, kind: m.kind } })
            break
          }
          case 'incident_resolved': set((s) => {      // without a robot id: the simulation restarted, all of them are closed
            const incidents = s.incidents.map((i) => (!m.robot_id || i.robot_id === m.robot_id) && i.state !== 'resolved' ? { ...i, state: 'resolved', resolved_at: new Date().toISOString() } : i)
            return { incidents, pendingModal: stillOpen(s.pendingModal, incidents) }
          }); break
          case 'chaos': set({ chaosFlash: { robot_id: m.robot_id, fault: m.fault, t: Date.now() } }); pushFeed({ kind: 'chaos_injected', robot_id: m.robot_id, severity: 'WARN', payload: { fault: m.fault, ...m.params } }); break
          default: break
        }
      }
    }
    open()
    const ping = setInterval(() => ws?.readyState === 1 && ws.send('{"t":"ping"}'), 15000)
    return () => { closed = true; clearInterval(ping); clearInterval(rateTimer); ws?.close() }
  },
}))
