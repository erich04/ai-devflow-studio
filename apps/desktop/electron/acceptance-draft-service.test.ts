// @vitest-environment node
import type { draftNodeAcceptance } from './acceptance-drafting'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { compileNodeAcceptancePlan } from '@ai-devflow/shared'
import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import { createAcceptanceDraftService, type DraftContext } from './acceptance-draft-service'

const exec = promisify(execFile)
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const image = 'node@sha256:' + 'e'.repeat(64)
const brief = {
  version: 1, entry: 'color.cjs', files: ['color.cjs'], contract: 'Return a color and newline.',
  criteria: [
    { id: 'AC-1', requirement: 'Return Green on desktop.', kind: 'change', examples: [{ argv: ['desktop'], after: 'Green\n' }] },
    { id: 'AC-2', requirement: 'Keep the Web default.', kind: 'regression', examples: [{ argv: ['web'], after: 'Blue\n' }] },
  ],
}
async function fixture(useContainer = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'df-test-draft-')))
  roots.push(root)
  const git = async (...args: string[]) => (await exec('git', ['-C', root, ...args])).stdout.trim()
  await git('init', '-q')
  const file = path.join(root, 'color.cjs')
  await writeFile(file, 'console.log("Blue")\n')
  await git('add', 'color.cjs')
  const commit = (title: string) => git('-c', 'user.name=Draft', '-c', 'user.email=developer@example.invalid', 'commit', '-qm', title)
  await commit('original')
  const base = await git('rev-parse', 'HEAD')
  const { run, artifacts, approval } = await acceptanceTraceFixture()
  const context: DraftContext = { run, artifacts, project: { id: run.projectId, path: root }, image: useContainer ? process.env.DEVFLOW_ACCEPTANCE_IMAGE : image }
  const preview = { type: 'prepare', runId: run.id, artifactId: approval.id, revisionDigest: approval.clarificationRevision!.revisionDigest, brief: JSON.stringify(brief) }
  const inspect = vi.fn(async () => true)
  const execute = vi.fn<typeof draftNodeAcceptance>(async () => { throw Error('should not run') })
  const service = createAcceptanceDraftService(async () => context, useContainer ? {} : { inspect, execute })
  const prepare = async () => {
    const result = await service(preview)
    if (result.type !== 'preview') throw Error('Expected preview')
    return result
  }
  return { context, git, commit, root, file, base, preview, service, prepare, inspect, execute }
}

it('previews exact approved inputs without executing code or echoing the project path', async () => {
  const f = await fixture()
  const result = await f.prepare()
  expect(result).toMatchObject({ source: 'head', baseCommitSha: f.base, imageDigest: 'e'.repeat(64), caseCount: 2 })
  expect(JSON.stringify(result)).not.toContain(f.root)
  expect(f.execute).not.toHaveBeenCalled()
  for (const data of [
    { cwd: '/tmp' }, { baseCommitSha: f.base }, { image }, { artifactId: 'other' },
    { revisionDigest: 'd'.repeat(64) }, { runId: 'other' },
    { brief: JSON.stringify({ ...brief, criteria: [{ ...brief.criteria[0], requirement: 'Not approved' }] }) },
    { brief: JSON.stringify({ ...brief, criteria: [{ ...brief.criteria[0], examples: undefined }] }) },
    { brief: JSON.stringify({ ...brief, files: ['../color.cjs'] }) },
    { brief: JSON.stringify({ ...brief, contract: 'Authorization: Bearer sk-' + 'S'.repeat(32) }) },
  ]) await expect(f.service({ ...f.preview, ...data })).rejects.toThrow()
  expect(f.execute).not.toHaveBeenCalled()
})

it('rechecks approval, image, baseline and project at execution time and consumes a review only once', async () => {
  const f = await fixture()
  const start = (ticket: string) => f.service({ type: 'run', ticket })
  const one = await f.prepare()
  await f.service({ type: 'cancel', ticket: one.ticket })
  await expect(start(one.ticket)).rejects.toThrow(/重新核对/)
  const two = await f.prepare()
  f.context.image = 'node@sha256:' + 'a'.repeat(64)
  await expect(start(two.ticket)).rejects.toThrow(/重新核对/)
  const three = await f.prepare()
  await writeFile(f.file, 'console.log("Changed")\n')
  await f.git('add', 'color.cjs')
  await f.commit('updated')
  await expect(start(three.ticket)).rejects.toThrow(/重新核对/)
  const four = await f.prepare()
  f.context.run.nodes.find(node => node.kind === 'gate' && node.stage === 'clarify')!.status = 'pending'
  await expect(start(four.ticket)).rejects.toThrow()
  expect(f.execute).not.toHaveBeenCalled()
})

it('keeps container and Git failures private and refuses to use an unpinned image or host commands', async () => {
  const f = await fixture()
  const prepared = await f.prepare()
  const run = { type: 'run', ticket: prepared.ticket }
  f.execute.mockRejectedValueOnce(Error(f.root + '/private/path'))
  await expect(f.service(run)).rejects.toThrow(/无法生成草稿/)
  await expect(f.service(run)).rejects.toThrow(/重新核对/)
  expect(f.execute).toHaveBeenCalledTimes(1)
  f.context.image = 'node:latest'
  await expect(f.prepare()).rejects.toThrow(/镜像/)
  f.context.image = image
  f.inspect.mockRejectedValueOnce(Error('/private/path'))
  await expect(f.prepare()).rejects.toThrow(/镜像/)
  expect(f.execute).toHaveBeenCalledTimes(1)
})

it.runIf(process.env.DEVFLOW_ACCEPTANCE_IMAGE)('reads only the approved Git base in real offline containers and creates an executable draft without changing files', async () => {
  const f = await fixture(true)
  await writeFile(f.file, 'console.log("Green")\n')
  await f.git('add', 'color.cjs')
  await f.commit('current')
  f.context.workspaceBase = f.base
  await writeFile(f.file, 'throw Error("uncommitted local change")\n')
  const status = await f.git('status', '--porcelain')
  const review = await f.prepare()
  expect(review).toMatchObject({ source: 'workspace', baseCommitSha: f.base })
  const result = await f.service({ type: 'run', ticket: review.ticket })
  if (result.type !== 'draft') throw Error('Expected a draft')
  expect(compileNodeAcceptancePlan(JSON.parse(result.json)).cases.map(c => [c.id, c.kind])).toEqual([['AC-1.1', 'change'], ['AC-2.1', 'regression']])
  expect(result.baseCommitSha).toBe(f.base)
  expect(await f.git('status', '--porcelain')).toBe(status)
  await expect(f.service({ type: 'run', ticket: review.ticket })).rejects.toThrow()
}, 45_000)

it('discards a result if the actor changes in flight and never replays a consumed ticket', async () => {
  const f = await fixture()
  f.context.actorKey = 'first'
  f.execute.mockImplementationOnce(async () => {
    f.context.actorKey = 'second'
    // Only used to make sure a late result never reaches the renderer.
    return {} as Awaited<ReturnType<typeof draftNodeAcceptance>>
  })
  const { ticket } = await f.prepare()
  await expect(f.service({ type: 'run', ticket })).rejects.toThrow('重新核对')
  await expect(f.service({ type: 'run', ticket })).rejects.toThrow('重新核对')
  expect(f.execute).toHaveBeenCalledTimes(1)
})

it.each(['cancel', 'dispose'])('stops a running container on %s and drops its late result', async mode => {
  const f = await fixture()
  const { ticket } = await f.prepare()
  f.execute.mockImplementationOnce(async (_, options) => {
    await new Promise<void>(done => options.signal.addEventListener('abort', () => done(), { once: true }))
    return {} as Awaited<ReturnType<typeof draftNodeAcceptance>>
  })
  const work = f.service({ type: 'run', ticket })
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1))
  await expect(f.prepare()).rejects.toThrow('正在核对')
  if (mode === 'cancel') await f.service({ type: 'cancel', ticket })
  else f.service.dispose()
  expect(await work).toEqual({ type: 'cancelled' })
})
