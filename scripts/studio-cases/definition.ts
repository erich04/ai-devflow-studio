import type { Check } from '../benchmark/definition'

// An issue-sized seam in a real Studio module, not a held-out benchmark task.
export type StudioCase = {
  issue: number
  path: string
  objective: string
  baseline: string
  setup?: string
  checks: Check[]
}
