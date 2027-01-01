/** Keeps the twin smooth on whatever graphics chip it runs on: starts at a level an integrated chip can hold,
 * drops a level when frames take too long and tries the next one up when there is time to spare. */
export interface Quality { name: string; pixelRatio: number; detail: number; shadow: number }

const LEVELS: Quality[] = [
  { name: 'low', pixelRatio: 0.8, detail: 0.5, shadow: 1024 },
  { name: 'medium', pixelRatio: 1, detail: 0.75, shadow: 1024 },
  { name: 'high', pixelRatio: 1.25, detail: 1, shadow: 2048 },
  { name: 'ultra', pixelRatio: 2, detail: 1.5, shadow: 4096 },
]
const SLOW = 27, GOOD = 45, PATIENCE = 3, TRUST = 8      // fps limits, and the seconds in a row before acting on them
const TRIAL = 10, COOL = 60, COOL_MAX = 1800             // seconds a higher level is on trial, and before one that failed is tried again

export class QualityGovernor {
  private level = 2
  private slow = 0
  private fast = 0
  private now = 0                                        // samples so far, one a second
  private skip = 4                                       // the first seconds of a scene are uploads and compiles, not its speed
  private trial = 0
  private peak = 0                                       // the display's refresh rate, as far as seen
  private retryAt = LEVELS.map(() => 0)
  private cool = LEVELS.map(() => COOL)
  get current() { return LEVELS[this.level] }

  /** Ignore the next `seconds` of samples (the tab was hidden, the scene was rebuilt). */
  pause(seconds: number) { this.skip = Math.max(this.skip, seconds); this.slow = this.fast = 0 }

  /** Feed the frame rate once a second; true when the level changed. */
  sample(fps: number): boolean {
    this.now++
    if (this.skip > 0) { this.skip--; return false }
    this.peak = Math.max(fps, this.peak * 0.998)
    if (this.trial > 0) this.trial--
    this.slow = fps < (this.trial > 0 ? GOOD : SLOW) ? this.slow + 1 : 0
    this.fast = fps >= Math.max(GOOD, this.peak * 0.93) ? this.fast + 1 : 0
    if (this.slow >= PATIENCE && this.level > 0) {       // too heavy, or the machine is busy: try again later, and less often each time it fails
      this.retryAt[this.level] = this.now + this.cool[this.level]
      this.cool[this.level] = Math.min(COOL_MAX, this.cool[this.level] * 2)
      return this.step(-1)
    }
    if (this.fast >= TRUST && this.level < LEVELS.length - 1 && this.now >= this.retryAt[this.level + 1]) { this.trial = TRIAL; return this.step(1) }
    return false
  }
  private step(by: number) { this.level += by; this.slow = this.fast = 0; this.skip = 1; if (by < 0) this.trial = 0; return true }
}
