import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { TestEnvironmentPreview } from '@ai-devflow/shared'

export type InspectTestEnvironment = (input: { projectId: string }) => Promise<TestEnvironmentPreview>

const planNotes = {
  absent: '当前提交未配置验收计划。需求批准后，可在任务的「材料与版本」中打开「验收标准与用例」，起草并复核用例。',
  git_unavailable: '无法确认基线。请打开有完整提交记录的 Git 仓库根目录。',
  uncommitted: '发现尚未提交的 .devflow/acceptance.json。请核对用例并先提交计划，再创建编码工作区。',
  changed: '验收计划或输入文件已变动。请检查清单与声明的文件是否仍然可读，确认计划和基线一致。',
  invalid: '无法读取已提交的验收计划。请核对 .devflow/acceptance.json 的格式和基线中的文件。',
}
const hash = (text: string) => <code title={text}>{text.slice(0, 12)}</code>

function ExecutionMode({ execution }: Pick<TestEnvironmentPreview, 'execution'>) {
  switch (execution.mode) {
    case 'trusted_local':
      return <p><strong>本机可信执行</strong> · 测试命令会直接运行在本机，只用于可信项目。</p>
    case 'invalid':
      return <p role="alert">宿主配置无法读取。请检查用户数据目录中的 native-coding-profile.json。</p>
    case 'container':
      return <p><strong>离线容器</strong> · 镜像 {hash(execution.imageDigest)} · {execution.available
        ? '已找到本地镜像' : '镜像不可用，请确认 Docker 已启动且已拉取指定摘要的镜像。'}</p>
    case 'os_sandbox':
      return <p><strong>离线系统沙箱</strong> · {execution.available ? '已找到沙箱程序，运行时会再次检查。' : '沙箱程序不可用，请检查宿主配置。'}</p>
  }
}

function Preview({ execution, plan }: TestEnvironmentPreview) {
  return <>
    <ExecutionMode execution={execution} />
    {plan.status === 'committed' ? <>
      <p><strong>{plan.criteria} 项验收标准</strong> · {plan.changes} 条变更 · {plan.regressions} 条回归</p>
      <p className="meta">当前提交 {hash(plan.baseCommitSha)} · 计划 {hash(plan.planDigest)}</p>
      {execution.mode !== 'container' && <>
        <p role="alert">这份计划的独立验收需要离线容器。请配置好执行环境后再刷新。</p>
        <details>
          <summary>查看容器配置要求</summary>
          <p>在宿主 native-coding-profile.json 设置 testExecution 为 container，并指定固定摘要的断网镜像。</p>
        </details>
      </>}
      <p className="meta">这里只预览当前提交。运行时以托管工作区的基线为准，DevFlow Native 还需授权离线容器和自动测试。</p>
    </> : <p className="meta">{planNotes[plan.status]}</p>}
  </>
}

export function TestEnvironmentPanel({ projectId, inspect }: { projectId: string; inspect: InspectTestEnvironment }) {
  const [version, setVersion] = useState(0)
  const [preview, setPreview] = useState<TestEnvironmentPreview | 'failed'>()
  useEffect(() => {
    let active = true
    void inspect({ projectId }).then(
      result => { if (active) setPreview(result) },
      () => { if (active) setPreview('failed') },
    )
    return () => { active = false }
  }, [projectId, inspect, version])
  return <section aria-label="测试环境预览" className="mini-card test-environment-preview">
    <div className="row">
      <strong>测试环境预览</strong>
      <button type="button" className="ghost-button" disabled={!preview} onClick={() => {
        setPreview(undefined)
        setVersion(previous => previous + 1)
      }}><RefreshCw size={14} />刷新测试环境</button>
    </div>
    <div aria-live="polite">
      {preview === 'failed' ? <p>暂时无法读取测试环境，请刷新重试。</p>
        : preview ? <Preview {...preview} /> : <p className="meta">正在读取宿主配置和当前提交…</p>}
    </div>
  </section>
}
