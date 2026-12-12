import type { TestExecutionReceipt } from '@ai-devflow/shared'

const outcomes = { passed: '独立验收已通过', failed: '独立验收未通过', baseline_mismatch: '基线不符，已停止验收', unavailable: '独立验收无法完成' }
const before = { matched: '符合预期', mismatch: '不符', not_run: '未执行或中断' }
const after = { passed: '通过', failed: '未通过', not_run: '未执行或中断' }

export function TestExecutionDetails({ execution }: { execution: TestExecutionReceipt | undefined }) {
  if (!execution) return null
  const proof = execution.acceptance
  const label = execution.mode === 'container' ? '离线容器' : '离线系统沙箱'
  const passed = proof?.cases.filter(item => item.candidate === 'passed').length
  const hash = (text: string) => <code title={text}>{text.replace(/^sha256:/u, '').slice(0, 12)}</code>
  return <details className="test-execution-details" open={!!proof && proof.status !== 'passed'}>
    <summary>{label}{proof ? ' · ' + outcomes[proof.status] + ' · ' + passed + '/' + proof.cases.length : ' · 查看测试环境'}</summary>
    <p className="meta">源码快照 {hash(execution.snapshotDigest)} · 命令 {hash(execution.planDigest)}
      {execution.imageDigest && <> · 镜像 {hash(execution.imageDigest)}</>}
      {execution.sandbox && <> · {execution.sandbox.backend} {hash(execution.sandbox.policyDigest)}</>}</p>
    {proof && <>
      <p className="meta">基线提交 {hash(proof.baseCommitSha)} · 验收计划 {hash(proof.planDigest)} · 被测文件 {hash(proof.candidateDigest)}</p>
      <ul>{proof.cases.map(item => <li key={item.id}>
        <code>{item.id}</code> · {item.kind === 'change' ? '需求变更' : '回归'} · 基线{before[item.baseline]} · 新版本{after[item.candidate]}
      </li>)}</ul>
    </>}
  </details>
}
