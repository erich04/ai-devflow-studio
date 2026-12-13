import type { ExecutionCompute } from '@ai-devflow/shared'
import type { SandboxMeasurement } from '../sandbox/sandbox-provider'

/** A single attempt includes baseline, candidate and repair checks in separate containers. */
export class AttemptMeter {
  private readonly started = performance.now()
  private acquireStart = 0
  private acquireMs: number | null = null
  private containers = 0
  private measured = 0
  private cpuUsec = 0
  private peak = 0

  acquiring() { this.acquireStart = performance.now() }
  acquired() { this.acquireMs = Math.round(performance.now() - this.acquireStart) }

  record = (sample: SandboxMeasurement | null) => {
    this.containers++
    if (!sample) return
    this.measured++
    this.cpuUsec += sample.cpuUsec
    this.peak = Math.max(this.peak, sample.memoryPeakBytes)
  }

  finish(startMode: ExecutionCompute['startMode']): ExecutionCompute {
    return { startMode, acquireMs: this.acquireMs, elapsedMs: Math.round(performance.now() - this.started),
      containers: this.containers, measured: this.measured,
      cpuUsec: this.measured ? this.cpuUsec : null, memoryPeakBytes: this.measured ? this.peak : null }
  }
}
