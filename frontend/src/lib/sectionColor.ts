/** Colour of a bed section for a map layer (shared by the 2D map and the 3D twin). */
import { CROP_COLORS } from './types'
import { STAGE_COLORS } from './world'

export const UNSEEN = '#3a4741'

export function sectionColor(layer: string, p: Record<string, unknown>): string {
  if (layer === 'plan' || layer === 'crop') return CROP_COLORS[String(p.crop)] ?? '#888'
  if (layer === 'moisture') return p.moisture == null ? UNSEEN : ramp(Number(p.moisture), ['#8a6a3d', '#c9a96a', '#5fade8', '#1d5fd1'])
  if (layer === 'health') return p.health == null ? UNSEEN : ramp(Number(p.health), ['#f06464', '#e2b44a', '#5fd68e'])
  if (layer === 'ndvi') return p.ndvi == null ? UNSEEN : ramp(Number(p.ndvi), ['#8a6a3d', '#c9b46a', '#7fc45a', '#1f7a3c'])
  if (layer === 'yield') return p.yield_est == null ? UNSEEN : ramp(Math.min(1, Number(p.yield_est) / 14), ['#4b3a26', '#c9a640', '#e2b44a', '#fff1b8'])
  return STAGE_COLORS[String(p.state)] ?? '#6b5a3e'
}

export function ramp(v: number, stops: string[]): string {
  const t = Math.max(0, Math.min(1, v)) * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(t))
  const k = t - i
  const a = hex(stops[i]), b = hex(stops[i + 1])
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`
}

function hex(h: string) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)] }
