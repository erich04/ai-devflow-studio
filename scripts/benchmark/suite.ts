import { createHash } from 'node:crypto'
import type { IssueWorkload } from '../issue-workloads'
import { bugs } from './bugs'
import { features } from './features'
import { backend } from './backend'
import { testing } from './testing'
import { continuity } from './continuity'
import type { Case } from './definition'

export function allCases(): Case[] {
  return [...bugs, ...features, ...backend, ...testing, ...continuity]
}

export function benchmarkWorkload(id: string): IssueWorkload {
  const task = allCases().find((item) => item.id === id)
  if (!task) throw Error('Unknown benchmark case')
  const allowed = [...new Set(task.edits.map((e) => e.path))]
  return {
    id,
    source: task.origin,
    benchmark: task,
    objective:
      task.objective +
      ' Only edit ' +
      allowed.join(' and ') +
      '. Use Node.js 24 ESM, no dependencies. Preserve unrelated behavior.',
    files: { 'package.json': '{"private":true,"type":"module","scripts":{"test":"node --test"}}\n', ...task.files },
    edits: task.edits,
    allowed,
  }
}
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function freezeSuite() {
  return allCases().map(({ id, category, split, origin }) => {
    const workload = benchmarkWorkload(id)
    return { id, category, split, origin, workspace: digest(workload.files), fingerprint: digest(workload) }
  })
}
