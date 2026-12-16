import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  compileNodeAcceptanceBrief, proposeNodeExamples, resolveApprovedCriteria,
  type Artifact, type LocalProject, type WorkflowRun,
} from '@ai-devflow/shared'
import { draftNodeAcceptance } from './acceptance-drafting'
import { inspectPinnedTestImage } from './coding-command-runner'
import { isGitWorkingTreeRoot } from './git-repository-boundary'

export type DraftContext = {
  run: WorkflowRun
  artifacts: readonly Artifact[]
  project: Pick<LocalProject, 'id' | 'path'>
  workspaceBase?: string
  image: string | undefined
  actorKey?: string
}

type Prepare = { type: 'prepare'; runId: string; artifactId: string; revisionDigest: string; brief: string }
type Request = Prepare | { type: 'run' | 'cancel'; ticket: string }
export type DraftPreview = {
  type: 'preview'; ticket: string; source: 'head' | 'workspace'; baseCommitSha: string; imageDigest: string; caseCount: number
}
export type DraftResult = { type: 'draft'; json: string; baseCommitSha: string; planDigest: string }
export type DraftAcceptanceCases = (request: Request) => Promise<DraftPreview | DraftResult | { type: 'cancelled' }>

const exec = promisify(execFile)
const invalid = '请检查测试简报，核对已批准的验收标准并填写每一组参数和预期结果。'
const stale = '审批材料、项目或执行环境已变化，请重新核对。'
const unavailable = '请检查 Docker，并配置本机已有、固定摘要的断网 Node 镜像。仍可下载简报。'
const failure = '无法生成草稿。请检查基线中的文件、运行环境和预期结果。'
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

function parse(payload: unknown): Request {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error(invalid)
  const x = payload as Record<string, unknown>
  if ((x.type === 'run' || x.type === 'cancel') && Object.keys(x).length === 2 &&
      typeof x.ticket === 'string' && x.ticket.length === 36) return { type: x.type, ticket: x.ticket }
  if (x.type !== 'prepare' || Object.keys(x).length !== 5 ||
      typeof x.runId !== 'string' || !x.runId.trim() || x.runId.length > 256 ||
      typeof x.artifactId !== 'string' || !x.artifactId.trim() || x.artifactId.length > 256 ||
      typeof x.revisionDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(x.revisionDigest) ||
      typeof x.brief !== 'string' || Buffer.byteLength(x.brief) > 256 * 1024) throw Error(invalid)
  return { type: x.type, runId: x.runId, artifactId: x.artifactId, revisionDigest: x.revisionDigest, brief: x.brief }
}

async function validate(request: Prepare, context: DraftContext) {
  const { project, run, artifacts, workspaceBase, image } = context
  const approved = await resolveApprovedCriteria(run, artifacts)
  if (!approved || project.id !== run.projectId || request.runId !== run.id ||
      approved.artifactId !== request.artifactId || approved.revisionDigest !== request.revisionDigest) throw Error(stale)
  const brief = await (async () => {
    try {
      const value = compileNodeAcceptanceBrief(JSON.parse(request.brief))
      const examples = await proposeNodeExamples(value)
      if (examples.criteria.some(row => !approved.items.some(item => item.id === row.id && item.text === row.requirement))) throw Error()
      return { value, count: examples.criteria.reduce((sum, row) => sum + row.examples.length, 0) }
    } catch { throw Error(invalid) }
  })()
  if (!image || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image)) throw Error(unavailable)
  const cwd = await realpath(project.path).catch(() => '')
  if (!cwd || !(await isGitWorkingTreeRoot(cwd))) throw Error('请选择本机 Git 仓库的根目录。')
  const baseCommitSha = workspaceBase ?? await exec('git', ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD^{commit}'],
    { cwd, timeout: 5000, maxBuffer: 1024, windowsHide: true }).then(({ stdout }) => stdout.trim(), () => '')
  if (!commitPattern.test(baseCommitSha)) throw Error('无法确定任务的基线提交，请先核对项目历史。')
  const source = workspaceBase ? 'workspace' as const : 'head' as const
  const identity = JSON.stringify([project.id, cwd, run.id, approved.artifactId, approved.revisionDigest,
    source, baseCommitSha, image, context.actorKey])
  return { cwd, image, source, baseCommitSha, identity, brief: brief.value, caseCount: brief.count }
}

/** The renderer cannot select a checkout, image or arbitrary command. One reviewed
 * request per window. Consuming the ticket cannot write evidence or advance a gate. */
export function createAcceptanceDraftService(
  load: (runId: string) => Promise<DraftContext>,
  ports: { inspect?: (image: string) => Promise<unknown>; execute?: typeof draftNodeAcceptance } = {},
) {
  let prepared: { request: Prepare; ticket: string; identity: string } | undefined
  let active: { ticket: string; controller: AbortController } | undefined
  let generation = 0
  async function resolve(request: Prepare) {
    const context = await load(request.runId).catch(() => { throw Error(stale) })
    return validate(request, context)
  }
  async function handle(raw: unknown): ReturnType<DraftAcceptanceCases> {
    const input = parse(raw)
    if (input.type === 'cancel') {
      if (input.ticket === prepared?.ticket) prepared = undefined
      if (input.ticket === active?.ticket) active.controller.abort()
      return { type: 'cancelled' }
    }
    if (active) throw Error('正在核对另一份草稿，请等待或先停止该次检查。')
    if (input.type === 'prepare') {
      const version = ++generation
      prepared = undefined
      const { identity, source, image, caseCount, baseCommitSha } = await resolve(input)
      await (ports.inspect ?? inspectPinnedTestImage)(image).catch(() => { throw Error(unavailable) })
      if (version !== generation) throw Error(stale)
      const ticket = randomUUID()
      prepared = { request: input, identity, ticket }
      return { type: 'preview', ticket, source, baseCommitSha, imageDigest: image.slice(-64), caseCount }
    }
    if (input.ticket !== prepared?.ticket) throw Error(stale)
    const { request, identity } = prepared
    prepared = undefined
    const controller = new AbortController()
    active = { ticket: input.ticket, controller }
    try {
      const current = await resolve(request)
      if (current.identity !== identity) throw Error(stale)
      const { cwd, image, baseCommitSha } = current
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)])
      if (signal.aborted) return { type: 'cancelled' }
      const result = await (ports.execute ?? draftNodeAcceptance)(current.brief,
        { cwd, image, baseCommitSha, signal }).catch(error => {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : ''
        const mismatch = /^(AC-\d+\.\d+) does not demonstrate the requested (change|regression) against this baseline$/u.exec(message)
        if (mismatch) throw Error(mismatch[1] + (mismatch[2] === 'change'
          ? ' 与基线表现相同，请检查旧版能否复现问题，或将这条标为回归。'
          : ' 与基线表现不同，请核对回归预期。'))
        if (/sensitive/u.test(message)) throw Error('基线返回了疑似敏感内容，未生成草稿。')
        throw Error(failure)
      })
      if (!result || controller.signal.aborted) return { type: 'cancelled' }
      if ((await resolve(request)).identity !== identity) throw Error(stale)
      if (controller.signal.aborted) return { type: 'cancelled' }
      return { type: 'draft', json: JSON.stringify(result.draft, null, 2) + '\n', planDigest: result.planDigest, baseCommitSha }
    } finally { active = undefined }
  }
  return Object.assign(handle, { dispose() { generation++; prepared = undefined; active?.controller.abort() } })
}
