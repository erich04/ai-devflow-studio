/** A checkout transfers ownership once. There is intentionally no return operation. */
export class Standby<T> {
  private readonly idle = new Map<T, number>()
  private readonly retired = new Set<T>()
  private pending: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(private readonly size: number, private readonly ttlMs: number,
    private readonly create: () => Promise<T>, private readonly dispose: (item: T) => Promise<void>) {}

  private async maintain() {
    for (const [item, deadline] of this.idle) {
      if (deadline <= performance.now()) { this.idle.delete(item); this.retired.add(item) }
    }
    for (const item of this.retired) {
      await this.dispose(item)
      this.retired.delete(item)
    }
    // Bound one pass even when consumers drain the pool during replenishment.
    const missing = this.size - this.idle.size
    for (let i = 0; i < missing && !this.closed; i++) {
      const start = performance.now()
      this.idle.set(await this.create(), start + this.ttlMs)
    }
  }

  fill() {
    if (this.pending) return this.pending
    clearTimeout(this.timer)
    this.pending = this.maintain().finally(() => {
      this.pending = undefined
      if (this.closed) return
      const deadline = Math.min(...this.idle.values(), performance.now() + this.ttlMs)
      const delay = this.idle.size < this.size ? 1000 : Math.max(100, deadline - performance.now())
      this.timer = setTimeout(() => this.refill(), delay)
      this.timer.unref()
    })
    return this.pending
  }
  private refill() {
    // An unavailable spare should not interrupt a running lease. Retry on the next pass.
    void this.fill().catch(() => {})
  }
  take() {
    if (this.closed) return
    for (const [item, deadline] of this.idle) {
      this.idle.delete(item)
      if (deadline <= performance.now()) { this.retired.add(item); continue }
      this.refill()
      return item
    }
    this.refill()
    return undefined
  }
  async close() {
    this.closed = true
    clearTimeout(this.timer)
    await this.pending?.catch(() => {})
    for (const item of this.idle.keys()) this.retired.add(item)
    this.idle.clear()
    const results = await Promise.allSettled([...this.retired].map(async item => {
      await this.dispose(item)
      this.retired.delete(item)
    }))
    const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : [])
    if (errors.length) throw new AggregateError(errors, 'Standby cleanup failed')
  }
}
