/** A fault's parameters in words: {"torque_spike_nm": 73.2} -> "torque spike 73.2 nm". */
const UNITS = new Set(['nm', 'ms', 's', 'm', 'pct', 'c', 'v', 'a'])
export function faultText(params: unknown): string {
  if (!params || typeof params !== 'object') return ''
  return Object.entries(params as Record<string, unknown>).map(([k, v]) => {
    const words = k.split('_'), unit = words.length > 1 && UNITS.has(words[words.length - 1]) ? words.pop()! : ''
    const value = typeof v === 'object' ? JSON.stringify(v) : String(v).replaceAll('_', ' ')
    return `${words.join(' ')} ${value}${unit === 'pct' ? '%' : unit && ` ${unit}`}`
  }).join(', ')
}
