import type { CodingComparisonOffer, CodingTestComparison, CodingRegressionProof } from '@ai-devflow/shared'

const titles = {
  running: '正在对照运行新增测试',
  changed: '原版触发断言，修改版通过',
  unchanged: '两版都通过了新增测试',
  candidate_failed: '修改版仍有断言失败',
  inconclusive: '这次对照无法判断',
}
const partial = { passed: '通过', assertions: '断言失败', invalid: '未得到完整结果' }
const reasons = {
  unstable: '同一版本的两次结果不一致。请检查随机输入、时间依赖和共享状态。',
  different_cases: '两版执行的用例不同。请检查是否根据实现动态生成了测试。',
  invalid: '未获得完整的断言结果。请检查导入、运行环境、空文件、跳过的用例和异常退出。',
  unavailable: '容器或输入快照不可用。检查本机镜像和任务授权后可再试。',
  interrupted: '对照被中断，未获得完整结果。',
  timed_out: '有一次运行超时，未获得完整结果。',
}

function note(result: CodingTestComparison) {
  switch (result.status) {
    case 'running':
      return '将在断网只读容器中分别运行两次。可以单独停止对照，候选修改仍保留。'
    case 'changed':
      return '同一组用例能区分两版。请检查失败是否对应原问题，并继续独立验收。'
    case 'unchanged':
      return '这些用例可以检查已有行为，但没有重现原问题。建议退回并补一个会在原版失败的断言。'
    case 'candidate_failed':
      return '请核对实现和测试预期，确认出错原因后再交付。'
    case 'inconclusive':
      return reasons[result.reason]
  }
}

export function RegressionResult({
  result,
  stop,
}: {
  result: CodingTestComparison
  stop?: (() => void) | undefined
}) {
  return (
    <section className="native-regression" aria-label="新增测试对照" data-status={result.status}>
      <strong aria-live="polite">{titles[result.status]}</strong>
      {result.tests !== undefined && (
        <div className="regression-counts">
          <span>
            原版{' '}
            <b>
              {result.failedBefore} / {result.tests}
            </b>{' '}
            失败
          </span>
          <span>
            修改版{' '}
            <b>
              {result.failedAfter} / {result.tests}
            </b>{' '}
            失败
          </span>
          <span>各运行 2 次</span>
        </div>
      )}
      {result.firstPair && (
        <div className="regression-counts">
          <span>原版 {partial[result.firstPair.base]}</span>
          <span>修改版 {partial[result.firstPair.target]}</span>
          <span>各运行 1 次</span>
        </div>
      )}
      <p>{note(result)}</p>
      {!!result.locationsAfter?.length && (
        <div>
          修改版仍失败的用例位置<code>{result.locationsAfter.join('、')}</code>
        </div>
      )}
      <details>
        <summary>对照依据 · 修订 {result.revisionDigest.slice(0, 12)}</summary>
        <p>第 {result.attempts} 次对照，使用 Node 内置测试工具。仅运行下列新增文件。</p>
        {result.paths.map((p) => (
          <code key={p}>{p}</code>
        ))}
        {!!result.locationsBefore?.length && <p>原版失败的用例位置　{result.locationsBefore.join('、')}</p>}
        {(result.locationsBefore || result.locationsAfter) && (
          <p>每版最多显示 5 处用例声明位置，同一位置的参数化用例合并显示。</p>
        )}
        <code>{result.image}</code>
        {result.decision?.reason && <p>保留依据　{result.decision.reason}</p>}
      </details>
      {result.status === 'running' && stop && <button onClick={stop}>停止对照</button>}
    </section>
  )
}

export function RegressionOffer({
  offer,
  disabled,
  compare,
}: {
  offer: CodingComparisonOffer
  disabled: boolean
  compare: () => void
}) {
  return (
    <section className="native-regression" aria-label="在原版和修改版运行">
      <strong>新增测试能复现原问题吗？</strong>
      <p>
        用 <code>node --test</code> 在原版和修改版各跑最多两次。仅使用断网只读容器，不安装依赖。每次运行最多 15
        秒。
      </p>
      {offer.paths.map((p) => (
        <code key={p}>{p}</code>
      ))}
      <details>
        <summary>运行环境与适用范围</summary>
        <code>{offer.image}</code>
        <p>
          仅对照上述独立的 Node 测试。原版只加上这些测试文件。需要 Vitest、外部依赖或写入项目的测试可能无法运行。
        </p>
        <p>对照不会代替项目测试或独立验收。若结果无法证明行为变化，批准时需填写保留依据。</p>
      </details>
      <button disabled={disabled} onClick={compare}>
        对照运行新增测试
      </button>
    </section>
  )
}

export function RegressionProof({ proof, review }: { proof: CodingRegressionProof; review: boolean }) {
  return (
    <section aria-label="提交前回归对照" className="proposal-comparison">
      <strong>原版复现，候选版通过</strong>
      <p>
        两版各运行两次。{proof.controls} 项原有测试始终通过。新增 {proof.newTests} 项，其中 {proof.failedBefore}{' '}
        项在原版两次出现断言失败，在候选版全部通过。
      </p>
      <p className="meta">
        这是项目测试的结果。{review ? '仍需审批和独立验收。' : '交付状态以独立验收记录为准。'}
      </p>
      <details>
        <summary>
          查看 {{ node: 'Node', vitest: 'Vitest', unittest: 'unittest', minitest: 'Minitest' }[proof.runner]}{' '}
          对照摘要
        </summary>
        <small>测试用例</small>
        <p className="revision-digest">{proof.caseDigest}</p>
        <small>原版失败用例</small>
        <p className="revision-digest">{proof.failuresDigest}</p>
        <small>新增测试文件</small>
        <p className="revision-digest">{proof.selectionDigest}</p>
        <small>执行计划和报告器</small>
        <p className="revision-digest">{proof.commandDigest}</p>
      </details>
    </section>
  )
}
