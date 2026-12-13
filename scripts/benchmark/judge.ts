import { isDeepStrictEqual } from 'node:util'
import { applyEdits, type IssueFiles } from '../issue-workloads'
import type { Case } from './definition'

type Observation = { exit: number; stdout: string }
type Run = (argv: string[], snapshot?: IssueFiles) => Promise<Observation>

function testCount(tap: string, label: string) {
  const values = [...tap.matchAll(new RegExp('^# ' + label + ' (\\d+)$', 'gm'))]
  return values.length === 1 ? Number(values[0]![1]) : -1
}

function valid(result: Observation, failing: boolean) {
  const tap = result.stdout
  const tests = testCount(tap, 'tests'),
    failed = testCount(tap, 'fail')
  if (
    !tap.startsWith('TAP version ') ||
    tests < 1 ||
    testCount(tap, 'pass') + failed !== tests ||
    ['cancelled', 'skipped', 'todo'].some((k) => testCount(tap, k) !== 0)
  )
    return false
  if (!failing) return result.exit === 0 && failed === 0
  return result.exit === 1 && failed > 0 && (tap.match(/^\s+code: ['"]ERR_ASSERTION['"]$/gm)?.length ?? 0) === failed
}

export async function evaluateCase(
  task: Pick<Case, 'checks' | 'setup' | 'mutants'> & { edits?: Case['edits'] },
  files: IssueFiles,
  run: Run,
  check: (name: string, ok: boolean) => void,
) {
  if (task.mutants && task.edits) {
    const argv = ['--test', '--test-reporter=tap', task.edits[0]!.path]
    const clean = await run(argv)
    const control = valid(clean, false)
    check('original-tests', control)
    for (const bug of task.mutants) {
      const mutant = applyEdits(files, [bug])
      check(bug.label, control && valid(await run(argv, mutant), true))
    }
    return
  }
  // Throwing is distinct from returning null. One observation per labelled
  // behavior. Reference values are never interpolated into this program.
  const script = [
    'const throws = fn=>{try{fn();return false}catch{return true}}',
    task.setup,
    'const observations=[]',
    ...task.checks.map(
      ([, expression]) =>
        'try{observations.push({ok:true,value:await (' + expression + ')})}catch{observations.push({ok:false})}',
    ),
    'process.stdout.write(JSON.stringify(observations))',
  ].join(';\n')
  const observation = await run(['--input-type=module', '-e', script])
  let rows: unknown[] = []
  try {
    const parsed: unknown = JSON.parse(observation.stdout)
    if (!observation.exit && Array.isArray(parsed) && parsed.length === task.checks.length) rows = parsed
  } catch {
    // Malformed output cannot satisfy even a null expectation.
  }
  task.checks.forEach(([label, , expected], i) =>
    check(label, isDeepStrictEqual(rows[i], { ok: true, value: expected })),
  )
}
