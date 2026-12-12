import { useState } from 'react'
import { compileNodeAcceptanceBrief, isApplicationExit, type ApprovedCriteria } from '@ai-devflow/shared'

type Example = { argv: string; output: string; newline: boolean; exitCode: string; stderr: string; errorNewline: boolean }
type Choice = { kind: 'manual' | 'change' | 'regression'; suggest: boolean; required: string; examples: Example[] }
const empty: Example = { argv: '[]', output: '', newline: true, exitCode: '0', stderr: '', errorNewline: false }
const initial: Choice = { kind: 'manual', suggest: false, required: '', examples: [empty] }

function parseArguments(value: string, label: string): string[] {
  try {
    const argv: unknown = JSON.parse(value)
    if (Array.isArray(argv) && argv.every(item => typeof item === 'string')) return argv
  } catch { /* Describe the field without echoing its contents. */ }
  throw new Error(label + ' 参数需要是 JSON 字符串数组，例如 ["desktop"]。')
}

function requiredInputs(value: string, id: string) {
  if (!value.trim()) return {}
  return { requiredArgv: value.trim().split('\n').map((row, i) => parseArguments(row, id + '.' + (i + 1))) }
}

function parseExample(example: Example, label: string) {
  const exitCode = Number(example.exitCode)
  if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(example.exitCode) || !isApplicationExit(exitCode))
    throw new Error(label + ' 退出码需要是 0 到 124 的整数。')
  const argv = parseArguments(example.argv, label)
  const stdout = example.output + (example.newline ? '\n' : '')
  const stderr = example.stderr + (example.errorNewline ? '\n' : '')
  return { argv, after: { stdout, stderr, exitCode } }
}

function describe(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (/^AC-\d+([.]\d+)? (?:参数|退出码)需要/u.test(message)) return message
  if (/sensitive/u.test(message)) return '请先移除敏感值、密钥和本机路径。'
  if (/Duplicate|Too many/u.test(message)) return '参数不能重复，总共最多 24 个示例。'
  if (/one change|Invalid test brief$/u.test(message)) return '请选择 1 至 12 条标准，至少一条为需求变更。'
  if (/CLI input/u.test(message)) return '请说明命令行程序接收的参数和输出格式。'
  if (/Node acceptance/u.test(message)) return '请检查项目内相对路径。入口为 JS 文件，最多 32 个 JS 或 JSON 文件，不能重复。'
  return '请检查输入长度、路径与示例。参数最多 16 个，每个最多 2048 字节，两路输出各最多 8192 字节。'
}

/** Stays in renderer memory. Never runs the model, writes a plan, or invokes a command. */
export function AcceptanceBriefEditor({ approval }: { approval: ApprovedCriteria }) {
  const [entry, setEntry] = useState('')
  const [files, setFiles] = useState('')
  const [contract, setContract] = useState('')
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [result, setResult] = useState<{ json: string; needsModel: boolean }>()
  const [error, setError] = useState('')
  function clear() {
    setResult(undefined)
    setError('')
  }
  function generate() {
    clear()
    try {
      const criteria = approval.items.flatMap(({ id, text }) => {
        const choice = choices[id]
        if (!choice || choice.kind === 'manual') return []
        const data = { id, requirement: text, kind: choice.kind }
        return [{ ...data, ...(choice.suggest ? requiredInputs(choice.required, id) : {
          examples: choice.examples.map((example, index) => parseExample(example, id + '.' + (index + 1))),
        }) }]
      })
      const brief = compileNodeAcceptanceBrief({
        version: 1, entry: entry.trim(), files: [entry.trim(), ...files.split('\n').map(f => f.trim()).filter(Boolean)],
        contract, criteria,
      })
      const json = JSON.stringify(brief, null, 2) + '\n'
      if (new TextEncoder().encode(json).length > 256 * 1024) return setError('简报过大，请控制在 256 KiB 以内。')
      setResult({ json, needsModel: criteria.some(row => !('examples' in row)) })
    } catch (err) {
      setError(describe(err))
    }
  }
  return <details className="acceptance-brief" onChangeCapture={clear}>
    <summary>起草 Node 命令行用例</summary>
    <div className="acceptance-fields">
      <p className="meta">仅在本页编辑，切换页面前请保存。适合无外部依赖、输出和退出码固定的程序。手工验收项不写入简报。</p>
      <div className="acceptance-target">
        <label>入口文件<input value={entry} maxLength={180} placeholder="src/color.cjs"
          onChange={event => setEntry(event.target.value)} spellCheck={false} /></label>
        <label>其他源文件<textarea rows={1} value={files} maxLength={6000} placeholder="选填，每行一个项目内相对路径"
          onChange={event => setFiles(event.target.value)} spellCheck={false} /></label>
      </div>
      <label>输入输出约定<textarea rows={2} value={contract} maxLength={4096} placeholder="输入平台名，输出一行颜色名称"
        onChange={event => setContract(event.target.value)} /></label>
      {approval.items.map(({ id, text }) => {
        const choice = choices[id] ?? initial
        const change = (patch: Partial<Choice>) => {
          clear()
          setChoices({ ...choices, [id]: { ...choice, ...patch } })
        }
        return <fieldset key={id}>
          <legend>{id} · {text}</legend>
          <select aria-label={id + ' 验收方式'} value={choice.kind}
            onChange={event => change({ kind: event.target.value as Choice['kind'] })}>
            <option value="manual">人工验收</option>
            <option value="change">需求变更 · 行为应改变</option>
            <option value="regression">回归 · 行为应保持</option>
          </select>
          {choice.kind !== 'manual' && <>
            <label className="acceptance-check"><input type="checkbox" aria-label={id + ' 留给模型起草'}
              checked={choice.suggest} onChange={event => change({ suggest: event.target.checked })} />留给模型起草</label>
            {choice.suggest ? <>
              <label>指定参数 · 每行一个 JSON 数组<textarea rows={2} maxLength={40000} spellCheck={false}
                aria-label={id + ' 指定参数'} placeholder={'["--unknown"]\n[""]'} value={choice.required}
                onChange={event => change({ required: event.target.value })} /></label>
              <p className="meta">留空由模型选择。填写后必须逐项覆盖。仅在另行运行联网命令时，才会发送约定、需起草的标准与指定参数。</p>
            </> : <>
              {choice.examples.map((example, index) => {
                const label = index ? id + '.' + (index + 1) : id
                const update = (patch: Partial<Example>) => change({
                  examples: choice.examples.map((row, i) => i === index ? { ...row, ...patch } : row),
                })
                return <div key={index} className="acceptance-example">
                  <label>参数 · JSON 数组<input aria-label={label + ' 参数'} value={example.argv} maxLength={40000}
                    placeholder='["desktop"]' onChange={event => update({ argv: event.target.value })} spellCheck={false} /></label>
                  <label>预期输出 · stdout<textarea aria-label={label + ' 预期输出'} rows={2} value={example.output} maxLength={8192}
                    onChange={event => update({ output: event.target.value })} spellCheck={false} /></label>
                  <div className="acceptance-controls">
                    <label className="acceptance-check"><input type="checkbox" aria-label={label + ' 末尾加换行'}
                      checked={example.newline} onChange={event => update({ newline: event.target.checked })} />末尾加换行</label>
                    {choice.examples.length > 1 && <button type="button" className="text-button" onClick={() =>
                      change({ examples: choice.examples.filter((_, i) => i !== index) })}>删除示例</button>}
                  </div>
                  <details className="acceptance-streams">
                    <summary>退出码 {example.exitCode || '待填'} · {example.stderr || example.errorNewline ? '有标准错误输出' : '标准错误为空'}</summary>
                    <div className="acceptance-target">
                      <label>预期退出码 · 0 到 124<input aria-label={label + ' 退出码'} inputMode="numeric" value={example.exitCode}
                        onChange={event => update({ exitCode: event.target.value })} /></label>
                      <label>标准错误 · stderr<textarea aria-label={label + ' 标准错误'} rows={2} value={example.stderr} maxLength={8192}
                        onChange={event => update({ stderr: event.target.value })} spellCheck={false} /></label>
                    </div>
                    <label className="acceptance-check"><input type="checkbox" aria-label={label + ' 错误末尾加换行'}
                      checked={example.errorNewline} onChange={event => update({ errorNewline: event.target.checked })} />错误末尾加换行</label>
                    <p className="meta">预期仅向 stderr 输出时，请清空 stdout 并取消它的末尾换行。</p>
                  </details>
                </div>
              })}
              {choice.examples.length < 24 && <button className="text-button" type="button"
                onClick={() => change({ examples: [...choice.examples, empty] })}>添加示例</button>}
            </>}
          </>}
        </fieldset>
      })}
      <button type="button" className="primary-button" onClick={generate}>生成测试简报</button>
      {error && <p role="alert">{error}</p>}
      {result && <div className="acceptance-fields">
        <p role="status">请核对后将下方文本另存为 brief.json。尚未写入文件或执行测试。</p>
        <textarea readOnly aria-label="brief.json" spellCheck={false} rows={8} value={result.json}
          onFocus={event => event.target.select()} />
        <p className="meta">在 DevFlow 源码库配置固定镜像 DEVFLOW_ACCEPTANCE_IMAGE，使用项目开始改动前的完整提交号生成草稿。</p>
        <code>corepack pnpm delivery:tests draft brief.json tests.draft.json &lt;项目目录&gt; &lt;基线提交&gt;{result.needsModel ? ' --deepseek' : ''}</code>
        {result.needsModel && <p className="meta">此命令会调用付费模型。仅在确认数据与预算授权后配置 DEEPSEEK_API_KEY 并执行。</p>}
        <p className="meta">人工复核草稿，保存为项目的 .devflow/acceptance.json，在编码前提交。测试阶段用离线容器比对基线和新版本。</p>
      </div>}
    </div>
  </details>
}
