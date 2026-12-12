import type { TestEvidence, WorkflowRun } from './domain'
import { parseTestFailureLocations } from './test-failure-locations'
import { redactSensitiveText } from './redaction'

/** Historical links only. No caller may use a link to pass a Gate, choose
 * a delivery or override the recorded status of either test. */
export type VerifiedRepair = {
  runId: string
  projectId: string
  nodeId: string
  codingRunId: string
  failedId: string
  rerunId: string
  changeSetId: string
  decisionId: string
  digest: string
  paths: string[]
  changedTestInputs: boolean
}

const safeId = (id: string) => /^[\w.:-]{1,160}$/u.test(id) && redactSensitiveText(id).value === id
const safePath = (name: string) =>
  /^[\p{L}\p{N}_@.-]+(?:\/[\p{L}\p{N}_@.-]+)*$/u.test(name) &&
  name.length < 180 &&
  !/(?:^|\/)\.|secret|credentials|token=|\.pem$|\.key$/iu.test(name) &&
  redactSensitiveText(name).value === name

// stdout and stderr are untrusted and often contain secrets, absolute paths,
// or arbitrary assertions. Emit fixed classifications and relative frames only.
export function failureDiagnostic(test: TestEvidence) {
  if (test.status === 'timed_out') return '执行超时'
  if (!test.redacted || test.codingVerification) return '仅保留状态'
  const text = test.stderr.slice(-16000) + '\n' + test.stdout.slice(-16000)
  const code = /\bERR_ASSERTION\b/u.test(text)
    ? 'ERR_ASSERTION'
    : text.match(
        /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|TS\d{4,5})\b/u,
      )?.[0]
  const operator = text.match(
    /^\s*operator:\s*['"]?(deepStrictEqual|strictEqual|notStrictEqual|deepEqual|equal|ok|match|throws)['"]?\s*$/mu,
  )?.[1]
  // Stored stack frames replace the workspace prefix before they reach
  // this reader. Recover only the relative suffix of that exact marker.
  const frames = text.replaceAll('<workspace>/', ' ')
  const location = parseTestFailureLocations(frames, { workspaceRoots: test.cwd ? [test.cwd] : [] })
    .filter((frame) => safePath(frame.path))
    .slice(0, 2)
    .map((frame) => frame.path + ':' + frame.line)
  return [code ?? '未识别错误类型', operator, ...location].filter(Boolean).join(' · ')
}

export function verificationHistory(
  run: WorkflowRun,
  tests: TestEvidence[],
  repairs: VerifiedRepair[] = [],
  codingRunId?: string,
) {
  const scoped = tests.filter((test) => test.runId === run.id && test.projectId === run.projectId)
  const failures = scoped
    .filter((test) => test.status === 'failed' || test.status === 'timed_out')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  if (!failures.length) return []
  const rows = failures.slice(0, 10).map((failed) => {
    const prefix =
      '- ' + (safeId(failed.id) ? failed.id : '历史测试') + ' · ' + failed.status + ' · ' + failureDiagnostic(failed)
    const candidates = repairs.filter(
      (repair) =>
        repair.failedId === failed.id &&
        repair.runId === run.id &&
        repair.projectId === run.projectId &&
        repair.nodeId === failed.nodeId &&
        (!codingRunId || repair.codingRunId === codingRunId),
    )
    const [link] = candidates
    const reruns = scoped.filter((test) => test.id === link?.rerunId)
    const rerun = reruns[0]
    if (
      candidates.length !== 1 ||
      !link ||
      !rerun ||
      reruns.length !== 1 ||
      rerun.status !== 'passed' ||
      rerun.exitCode !== 0 ||
      rerun.nodeId !== failed.nodeId ||
      rerun.command !== failed.command ||
      rerun.cwd !== failed.cwd ||
      !(Date.parse(rerun.createdAt) >= Date.parse(failed.createdAt)) ||
      scoped.filter((test) => test.id === failed.id).length !== 1 ||
      ![link.changeSetId, link.decisionId, link.codingRunId, failed.id, rerun.id].every(safeId) ||
      !/^[a-f0-9]{64}$/u.test(link.digest)
    )
      return prefix + ' · 未关联已批准的修复和复验'
    const paths = link.paths.filter(safePath).slice(0, 6).join(', ')
    return (
      prefix +
      ' → 修复 ' +
      link.changeSetId +
      ' · SHA-256 ' +
      link.digest +
      ' · 审批 ' +
      link.decisionId +
      (paths ? ' · ' + paths : '') +
      (link.changedTestInputs ? ' · 更改了测试输入，需复核断言是否弱化' : '') +
      ' → 复验 ' +
      rerun.id +
      ' · passed'
    )
  })
  return [
    '## 历史失败及处置',
    '仅供审阅，交付结论仍以目标提交的验证为准。',
    ...rows,
    ...(failures.length > rows.length
      ? ['另有 ' + (failures.length - rows.length) + ' 条较早失败，请查看任务记录。']
      : []),
    '',
  ]
}
