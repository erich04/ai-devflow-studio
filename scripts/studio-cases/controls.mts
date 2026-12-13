import assert from 'node:assert/strict'
import { studioIssues } from './catalog.ts'
import { studioControls } from './controls.ts'
import { judgeIssue } from '../issue-judge.ts'

for (const n of studioIssues()) {
  const { task, baseline, reviewed, mutants } = await studioControls(n)
  const original = await judgeIssue(task, baseline)
  const final = await judgeIssue(task, reviewed)
  assert(original.failed.length > 0, 'Baseline accepted for ' + n)
  assert.deepEqual(final.failed, [], 'Reviewed module rejected for ' + n + ': ' + final.failed.join(','))
  const rejected = []
  for (const { label, files } of mutants) {
    const control = await judgeIssue(task, files)
    assert(control.failed.length > 0 && control.passed.length > 0, 'Mutant control failed for ' + n + ' ' + label)
    rejected.push({ label, digest: control.hash, failed: control.failed })
  }
  console.log(
    JSON.stringify({ issue: n, original: original.hash, reviewed: final.hash, passed: final.passed, rejected }),
  )
}
