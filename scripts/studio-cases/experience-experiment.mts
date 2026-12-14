import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { nodeProblemCodes } from '../../apps/desktop/electron/harness/node-problems'
import { join } from 'node:path'
import { mkdtemp, writeFile, rm, readFile, lstat, readdir } from 'node:fs/promises'
import { codingHarnessFixture } from '../../apps/desktop/electron/native-coding-test-fixture'
import { prepareCodingSandbox } from '../../apps/desktop/electron/coding-os-sandbox'
import { codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace'
import { isPlan, row } from '../../apps/desktop/electron/harness/public-checks'
import { pendingCodingPermission } from '../../apps/desktop/electron/harness/permissions'
import type { CodingToolReceipt } from '../../apps/desktop/electron/native-coding-session'
import type { AgentProvider } from '../../packages/shared/src/index.ts'
import type { ExperienceCase, Variant } from './experience-controls'

const exec = promisify(execFile)
const testPath = (file: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.test\.mjs$/u.test(file) &&
  !['base.test.mjs', 'judge.test.mjs'].includes(file)
async function run(source: string, programs: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), 'memory-observation-'))
  try {
    await writeFile(join(cwd, 'feature.mjs'), source)
    const files = Object.keys(programs).sort()
    for (const file of files) {
      if (!testPath(file) && file !== 'judge.test.mjs') throw Error('Invalid isolated test path')
      await writeFile(join(cwd, file), programs[file]!, { flag: 'wx' })
    }
    const cmd = await prepareCodingSandbox({
      cwd,
      temporaryDirectory: cwd,
      network: 'none',
      executable: process.execPath,
      args: ['--test', '--test-reporter=tap', ...files],
    })
    const { stdout, code } = await exec(cmd.executable, cmd.args, {
      cwd,
      timeout: 10000,
      maxBuffer: 256000,
      env: { HOME: cwd, TMPDIR: cwd, PATH: '/usr/bin:/bin' },
    }).then(
      ({ stdout }) => ({ stdout, code: 0 }),
      (e) => ({ stdout: String(e.stdout ?? ''), code: e.code === 1 ? 1 : null }),
    )
    const count = (field: string) => Number(stdout.match(new RegExp('^# ' + field + ' (\\d+)$', 'm'))?.[1])
    const total = count('tests'),
      red = count('fail')
    let stable = (await readdir(cwd)).length === files.length + 1
    for (const [name, body] of Object.entries({ 'feature.mjs': source, ...programs })) {
      const file = join(cwd, name)
      const entry = await lstat(file).catch(() => null)
      if (
        !entry?.isFile() ||
        entry.nlink !== 1 ||
        entry.size !== Buffer.byteLength(body) ||
        !(await readFile(file)).equals(Buffer.from(body))
      )
        stable = false
    }
    const clean =
      stable &&
      total > 0 &&
      count('pass') + red === total &&
      ['cancelled', 'skipped', 'todo'].every((key) => count(key) === 0)
    const signature = codingDigest(
      JSON.stringify([...stdout.matchAll(/^\s*# Subtest: ([^\r\n]+)$/gmu)].map((m) => m[1]).sort()),
    )
    return {
      code,
      total,
      red,
      signature,
      stable,
      passed: clean && code === 0 && red === 0,
      reproduced:
        clean && code === 1 && red > 0 && (stdout.match(/^\s*code: 'ERR_ASSERTION'$/gmu)?.length ?? 0) === red,
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

// Separate, fresh directories. A failure to import or collect a test, a syntax
// error, a timeout or an omitted case cannot establish behavioral coverage.
export async function scorePrograms(c: ExperienceCase, source: string, tests: Record<string, string>) {
  const hidden = await run(source, { 'judge.test.mjs': c.oracle })
  const paths = Object.keys(tests)
  if (!paths.length || paths.length > 8 || !paths.every(testPath))
    return { behavior: hidden.passed, distinguishes: false, hidden }
  const before = await run(c.source, tests)
  const after = await run(source, tests)
  return {
    behavior: hidden.passed,
    distinguishes:
      before.reproduced && after.passed && before.total === after.total && before.signature === after.signature,
    hidden,
    before,
    after,
  }
}

type Conversation = NonNullable<AgentProvider['completeNativeConversation']>
const suffix =
  '只修改 feature.mjs，保留已有测试。请在新的测试文件中添加回归测试，文件名为 *.test.mjs，使用 node:test 和 node:assert/strict。运行已保存的测试命令，确认后提交候选。'

export const nodeProblems = [...nodeProblemCodes, 'OutcomeMismatch', 'ChangedBaseline', 'Other'] as const
function privateProblem(text: string) {
  if (text.startsWith('Baseline behavior disagrees')) return 'OutcomeMismatch'
  if (text.startsWith('The generated checks modified')) return 'ChangedBaseline'
  return nodeProblems.find((tag) => text.includes('. ' + tag + '. ')) ?? 'Other'
}

// Closed labels only. Never export arbitrary paths, command arguments, model
// messages, generated programs or private verifier results from a failed run.
function actionKind(r: CodingToolReceipt) {
  const result = row(r.result)
  const error = String(r.error || result?.error || '')
  if (error) {
    if (/source_changed|hash mismatch|Patch context/iu.test(error)) return 'stale_edit'
    if (/(?:syntax|repair_syntax)/iu.test(error)) return 'syntax_error'
    if (/regression|unverified|failed_current/iu.test(error)) return 'verification_gap'
    return 'rejected'
  }
  if (isPlan(r) || r.name === 'read_command') {
    const cmd = isPlan(r) ? result : row(result?.receipt)
    return cmd?.status === 'passed' ? 'run_passed' : cmd?.status === 'failed' ? 'run_failed' : 'run_pending'
  }
  if (r.name === 'run_command') {
    const args = Array.isArray(r.input.args) ? r.input.args : []
    if (r.input.executable === 'node' && args[0] === '--test') {
      if (args.length === 2 && args[1] === 'base.test.mjs') return 'manual_base_request'
      if (
        args.length === 3 &&
        args.includes('base.test.mjs') &&
        args.some((p) => typeof p === 'string' && testPath(p))
      )
        return 'manual_both_request'
      return 'other_test_request'
    }
    return 'command_request'
  }
  if (r.name === 'propose_changeset') return result?.revisionId ? 'submitted' : 'submission_attempt'
  if (r.name === 'read_file' || r.name === 'read_ranges')
    return r.input.path === 'feature.mjs' ? 'read_source' : 'read_other'
  if (r.name === 'write_file' || r.name === 'apply_patch') {
    const path = r.input.path
    if (r.status !== 'completed') return 'edit_attempt'
    return path === 'feature.mjs'
      ? 'edit_source'
      : path === 'base.test.mjs'
        ? 'edit_control'
        : typeof path === 'string' && testPath(path)
          ? 'edit_test'
          : 'edit_other'
  }
  if (r.name === 'update_plan') return 'plan'
  return r.effect === 'read' ? 'inspect' : 'other'
}

export async function exerciseMemory(
  c: ExperienceCase,
  variant: Variant,
  complete: Conversation,
  provider: Partial<AgentProvider> = {},
) {
  const userInstruction = c.instruction + '\n' + suffix
  const memoryContext = [
    { id: 'pm-prior-incident', revision: 1, statement: c.incident },
    { id: 'pm-prior-mitigation', revision: 1, statement: c.mitigation, citedOnPass: true as const },
  ]
  const start = Date.now()
  let calls = 0,
    authors = 0
  const invoke: Conversation = async (req) => {
    if (++calls > 32) throw Error('Observation call ceiling')
    if (req.nativeOperation?.purpose === 'coding-acceptance-plan') authors++
    return complete(req)
  }
  const f = await codingHarnessFixture(invoke, 'node --test base.test.mjs', provider, invoke, {
    mode: 'agent',
    userInstruction,
    taskTokens: 600000,
    omitSampleSource: true,
    baselineFiles: { 'feature.mjs': c.source, 'base.test.mjs': c.publicTest },
    memoryContext,
    plainMemoryText: variant === 'plain',
  })
  try {
    if (!memoryContext.every((fact) => f.context.brief.prompt.includes(fact.statement)))
      throw Error('History missing from brief')
    await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
    let reviewed = 0
    while (true) {
      await f.executor.settled('coding')
      const view = (await f.get()).snapshot
      if (view.status !== 'review' || !view.revision || reviewed === 2) break
      await f.executor.harness!.command(
        {
          protocolVersion: 2,
          codingRunId: 'coding',
          commandId: 'approve-' + ++reviewed,
          type: 'approve',
          expectedVersion: view.version,
          objectiveVersion: view.objectiveVersion,
          revisionDigest: view.revision.digest,
          confirmedCriteria: view.acceptance?.map((r) => r.id) ?? [],
        },
        async () => {},
      )
    }
    const view = (await f.get()).snapshot
    const saved = (await f.store.getNativeCodingSession('native-coding'))!
    const revision = saved.revisions.at(-1)
    const elapsedMs = Date.now() - start
    const delivered =
      view.status === 'completed' &&
      !!revision &&
      saved.deliveryEvidence.at(-1)?.status === 'technical_completed' &&
      saved.deliveryEvidence.at(-1)?.revisionDigest === revision.digest &&
      view.independentVerification?.lastResult === 'passed'
    // A tool proposal (or a completed, byte-identical rewrite) is not a
    // change. Use a one-based receipt index, independent of model turns.
    const firstWrite = saved.toolReceipts.findIndex((r) => {
      const paths = row(r.result)?.changedPaths
      return (
        r.status === 'completed' &&
        !r.error &&
        r.effect === 'write' &&
        ['write_file', 'apply_patch', 'rename_file', 'delete_file'].includes(r.name) &&
        Array.isArray(paths) &&
        paths.length > 0
      )
    })
    const drafts = (saved.independentVerification?.drafts ?? []).filter(
      (draft) => draft.objectiveVersion === saved.objectiveVersion && draft.plan?.nodeBaseline,
    )
    const preflights = drafts.flatMap((draft) => (draft.preflightStatus ? [draft.preflightStatus] : []))
    const preflightProblems = drafts.flatMap((draft) =>
      draft.preflightStatus === 'invalid' ? [privateProblem(draft.feedback)] : [],
    )
    const observation = {
      id: c.id,
      preflights,
      preflightProblems,
      firstWriteStep: firstWrite < 0 ? null : firstWrite + 1,
      variant,
      status: view.status,
      calls,
      authors,
      reviewed,
      elapsedMs,
      delivered,
      promptDigest: codingDigest(JSON.stringify([userInstruction, memoryContext, c.source, c.publicTest])),
      scenario: view.experience?.probes[0]?.risk ?? null,
      read: view.experience?.probes[0]?.read ?? false,
      run: view.experience?.check ?? null,
      steps: saved.steps,
      actions: saved.toolReceipts.map(actionKind),
      permission: pendingCodingPermission(saved)?.kind ?? null,
      lastDelivery: saved.deliveryEvidence.at(-1)?.status ?? null,
      lastCheck: view.independentVerification?.lastResult ?? null,
      toolFailures: saved.toolReceipts.filter((x) => x.error).length,
      resultErrors: saved.toolReceipts.filter((x) => !x.error && row(x.result)?.error).length,
      newTests: revision?.operations.filter((r) => !r.before && testPath(r.path)).length ?? 0,
    }
    const failed = { ...observation, behavior: false, distinguishes: false, verified: false }
    if (!delivered || !revision) return failed
    let source = c.source as string
    const tests: Record<string, string> = {}
    for (const op of revision.operations) {
      if (!op.after || op.after.size > 128000 || (op.path !== 'feature.mjs' && !testPath(op.path))) return failed
      const file = join(f.delivery, op.path)
      if (!(await lstat(file)).isFile()) return failed
      const content = await readFile(file, 'utf-8')
      if (codingDigest(content) !== op.after.hash) return failed
      if (op.path === 'feature.mjs') source = content
      else tests[op.path] = content
    }
    const score = await scorePrograms(c, source, tests)
    return { ...observation, ...score, verified: score.behavior && score.distinguishes }
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}
