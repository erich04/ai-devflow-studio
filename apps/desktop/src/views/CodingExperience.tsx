import type { CodingHarnessSnapshot } from '@ai-devflow/shared'

type Experience = NonNullable<CodingHarnessSnapshot['experience']>
const scenarios: Record<Experience['probes'][number]['risk'], string> = {
  out_of_order: '旧请求晚返回',
  duplicate_effect: '重复提交',
  scope_mixup: '不同用户或项目的数据混用',
  revoked: '撤权后仍能写入',
  retry_limit: '重试没有按时停止',
  disposal: '退出后仍收到回调',
  symbol_regression: '需求点名的函数曾有故障记录',
}
const checks: Record<Experience['check'], string> = {
  not_run: '还没有新增测试的执行记录。',
  added: '测试文件已改动，尚未确认命令覆盖了新文件。',
  pending: '已启动测试，结果有待核对。',
  baseline_failed: '仅加入新测试后，原版命令报告断言失败。',
  failed: '本次候选测试命令未通过。',
  passed: '候选命令通过，尚无同一组新增测试在原版上的失败记录。',
  same_tests_passed: '同一组新增测试加入原版后，命令报告断言失败。修改后命令通过。',
  inconsistent: '相同版本重跑时，同一组测试既有失败也有通过。暂时无法确认修复。',
  stale: '候选内容有变化，旧测试结果不能确认本次修改。',
}
export function CodingExperience({
  data,
  completed,
  active,
  inspect,
  children,
}: {
  data: Experience
  completed: boolean
  active: string | undefined
  inspect: (id: string) => void
  children?: import('react').ReactNode
}) {
  const proof = data.check === 'same_tests_passed' ? data.proof : undefined
  return (
    <section className="native-experience" data-status={data.check} aria-label="历史经验与本次核对">
      <h4>历史经验与本次核对</h4>
      {data.probes.map((p) => (
        <details key={p.risk}>
          <summary>
            {scenarios[p.risk]} · {p.read ? '已读相关代码' : '相关代码待核对'}
          </summary>
          {p.observedPath && (
            <p>
              已读文件 <code>{p.observedPath}</code>
            </p>
          )}
          <p>
            {[p.incident && '有故障记录', p.mitigation && '有处理经验'].filter(Boolean).join('，')}。{p.experiment}
          </p>
          {p.citedOnPass && <p>通过独立验收的历史版本曾引用同类风险的记录，仍需在当前代码中复核。</p>}
          {p.citedOnPass && p.regressionOnPass && (
            <p>同类风险有四轮回归对照记录。请核对当时的测试是否覆盖这次需求。</p>
          )}
        </details>
      ))}
      {data.selectedTests?.length ? (
        <p>
          上次追加给测试命令的文件{' '}
          {data.selectedTests.map((path) => (
            <code key={path}>{path}</code>
          ))}
        </p>
      ) : null}
      <p>
        <strong>{checks[data.check]}</strong>
        {completed ? '最终结论见验收记录。' : '仍需独立验收。'}
      </p>
      {proof && (
        <div className="native-experience-records">
          <button type="button" aria-pressed={active === proof.before} onClick={() => inspect(proof.before)}>
            查看原版失败记录
          </button>
          <button type="button" aria-pressed={active === proof.after} onClick={() => inspect(proof.after)}>
            查看修改后通过记录
          </button>
        </div>
      )}
      {children}
      {!completed && <p>{data.action}</p>}
    </section>
  )
}
