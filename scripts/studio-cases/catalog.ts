import assert from 'node:assert/strict'
import type { IssueWorkload } from '../issue-workloads'
import type { StudioCase } from './definition'
import { issue317 } from './case-317'

import { issue315 } from './case-315'
import { issue318 } from './case-318'
import { issue321 } from './case-321'
import { issue322 } from './case-322'
import { issue323 } from './case-323'
import { issue324 } from './case-324'
import { issue277 } from './case-277'
import { issue326 } from './case-326'
import { issue332 } from './case-332'
import { issue313 } from './case-313'
import { issue325 } from './case-325'
const cases: StudioCase[] = [
  issue325,
  issue313,
  issue332,
  issue326,
  issue277,
  issue324,
  issue323,
  issue322,
  issue321,
  issue318,
  issue315,
  issue317,
]
export const studioIssues = () => cases.map((c) => c.issue)
export function studioContract(issue: number): string {
  const row = cases.find(c => c.issue === issue)
  assert(row, 'Unknown Studio case')
  return row.objective
}
export function studioWorkload(issue: number): IssueWorkload {
  const c = cases.find((row) => row.issue === issue)
  assert(c && /^(?:apps|packages)\/(?:[\w-]+\/)+[\w-]+\.ts$/.test(c.path), 'Unknown Studio case')
  return {
    id: 'studio-' + issue,
    issue,
    source: c.path,
    objective:
      'Implement the requested Studio issue slice only in ' +
      c.path +
      '. Keep TypeScript strict, ESM and free of dependencies. ' +
      c.objective,
    files: {
      'package.json': '{"type":"module","private":true,"scripts":{"test":"node --test"}}\n',
      [c.path]: c.baseline,
    },
    allowed: [c.path],
    edits: [],
    studio: {
      checks: c.checks,
      setup: 'const m=await import(' + JSON.stringify('./' + c.path) + ');\n' + (c.setup ?? ''),
    },
  }
}
