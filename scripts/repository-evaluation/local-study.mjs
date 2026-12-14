import { assertClosed, scoring, stateDigest } from './closure.mjs'
import { statfs, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { verifiedTrees } from './source-trees.mjs'
import { fileSha, readJson, replaySchedule } from './study.mjs'
import { model, generateLocalClient } from './local-driver.mjs'
import { withLoopback, settings, weights } from './local-server.mjs'
import { launch } from './local-launch.mjs'
import { contained, safeJson } from './workspace.mjs'

const save = (path, row) => writeFile(path, JSON.stringify(row, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
export const localAdapters = () =>
  Object.fromEntries(
    [
      'local-study',
      'local-driver',
      'local-launch',
      'source-trees',
      'fixture-ports',
      'local-child',
      'local-server',
      'study',
      'mac-host',
      'judge',
      'workspace',
      'grade',
      'suite',
      'candidate',
      'witness',
      'recovery',
      ...scoring,
    ].map((n) => [n, fileSha(fileURLToPath(new URL(n + '.mjs', import.meta.url)))]),
  )
const version = (binary) =>
  execFileSync(binary, ['--version'], {
    encoding: 'utf8',
    timeout: 15000,
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin:/bin',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
    },
  }).trim()
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
function verifyArchives(plan, { repository, sources, qualification, poolFile }) {
  if (
    !same(plan.trees, verifiedTrees({ repository, sources, oldSha: plan.oldSha, newSha: plan.newSha })) ||
    fileSha(poolFile) !== plan.poolDigest ||
    readJson(qualification).manifestDigest !== plan.poolDigest
  )
    throw Error('Evaluation source changed')
  return {
    holdout: fileSha(qualification),
    historical: fileSha(join(repository, 'docs/evaluation/native-coding-v3-qualification-20261011.json')),
    public: fileSha(join(repository, 'docs/evaluation/native-coding-v3-public-qualification-20261011.json')),
    operator: fileSha(join(repository, 'scripts/native-coding-batch-live.mjs')),
  }
}
function valid(input) {
  const plan = fileSha(join(input.study, 'study.json'))
  if (plan !== input.digest) throw Error('Untrusted trial plan')
  const p = readJson(join(input.study, 'study.json'))
  if (
    p.provider !== 'loopback' ||
    p.model !== model ||
    !same(p.gguf, weights) ||
    !same(settings, p.settings) ||
    p.closure !== 1 ||
    !same(p.runner, localAdapters()) ||
    !same(p.inputs, verifyArchives(p, input)) ||
    p.node !== process.version ||
    p.platform !== process.platform ||
    fileSha(input.executable) !== p.serverHash ||
    fileSha(p.opencodeBinary) !== p.opencodeHash ||
    !same(p.schedule, replaySchedule(p.tasks.slice(0, 10), p.tasks.slice(10))) ||
    p.schedule.length !== 123 ||
    fileSha(join(input.study, 'seed-map.json')) !== p.seedMapDigest
  )
    throw Error('Changed offline conditions')
  return p
}

// Local repeat studies use a prefix of the original balanced order. Resuming
// without an explicit limit must never extend the approved diagnostic sample.
export function localTrialLimit({ schedule, followup }, requested) {
  if (followup !== undefined && (typeof followup?.source !== 'string' || !/^[a-f0-9]{64}$/u.test(followup.source)))
    throw Error('Invalid local follow-up')
  const cap = followup === undefined ? schedule.length : followup.until
  if (
    !Number.isSafeInteger(cap) ||
    cap < 1 ||
    cap > schedule.length ||
    (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 1 || requested > cap))
  )
    throw Error('Outside the frozen local study')
  return requested ?? cap
}

export async function freezeLocal(config) {
  const { parent, parentDigest, study, sources, executable, wallMs = 420000 } = config
  const file = join(parent, 'study.json')
  if (
    fileSha(file) !== parentDigest ||
    process.env.DEVFLOW_NATIVE_EVALUATION_ROUND ||
    !Number.isSafeInteger(wallMs) ||
    wallMs < 60000 ||
    wallMs > 900000
  )
    throw Error('Local study requires an independent frozen protocol')
  const parentPlan = readJson(file)
  if (
    parentPlan.schedule.length !== 123 ||
    parentPlan.tasks.length !== 41 ||
    process.platform !== 'darwin' ||
    !same(parentPlan.schedule, replaySchedule(parentPlan.tasks.slice(0, 10), parentPlan.tasks.slice(10))) ||
    parentPlan.node !== process.version ||
    parentPlan.platform !== process.platform ||
    version(parentPlan.opencodeBinary) !== parentPlan.opencodeVersion ||
    fileSha(join(study, 'seed-map.json')) !== parentPlan.seedMapDigest
  )
    throw Error('Changed comparison inputs')
  localTrialLimit(parentPlan)
  const inputs = verifyArchives(parentPlan, config)
  const clients = {}
  for (const label of ['old', 'current']) {
    clients[label] = (await generateLocalClient(sources[label], join(study, 'client-' + label), sources.old)).files
  }
  const { calibration, settlement, ...shared } = parentPlan
  const limits = { ...parentPlan.limits, maxActiveMilliseconds: wallMs, maxOutputTokens: 16384 }
  const controls = {
    ...parentPlan.controls,
    operatorTemplate: parentPlan.oldSha,
    fixtures:
      'Only the two existing test suites with ephemeral TCP servers get three freshly allocated loopback ports. No external networking.',
    cache: 'Separate model server process per trial. Prompt reuse only inside the same trial.',
    wallLimit: wallMs + ' ms per model trial; no retry',
    unknown: 'Record interrupted inferences separately. Local calls have no vendor charges.',
  }
  const plan = {
    ...shared,
    inputs,
    controls,
    parentDigest,
    limits,
    model,
    provider: 'loopback',
    maxCny: 0,
    calibration: { chargedUpperBoundCny: 0 },
    gguf: weights,
    settings,
    clients,
    frozenAt: new Date().toISOString(),
    closure: 1,
    runner: localAdapters(),
    temperature: 0.2,
    randomSeed: 719,
    serverHash: fileSha(executable),
    opencodeHash: fileSha(shared.opencodeBinary),
  }
  await save(join(study, 'study.json'), plan)
  return fileSha(join(study, 'study.json'))
}

export async function runOffline(config) {
  const { study, repository, sources, digest, log } = config
  if (process.env.DEVFLOW_NATIVE_EVALUATION_ROUND) throw Error('Loopback study cannot join a funded round')
  const plan = valid(config)
  const until = localTrialLimit(plan, config.until)
  const { prepare } = await import(pathToFileURL(join(repository, 'scripts/native-coding-batch-live.mjs')))
  const seeds = readJson(join(study, 'seed-map.json'))
  await mkdir(join(study, 'observations'), { mode: 0o700, recursive: true })
  let consecutiveEmpty = 0
  for (const [index, item] of plan.schedule.entries()) {
    if (index >= until) break
    const { scopeId, taskId, variant, engine } = item
    const root = join(study, 'observations', taskId + '-' + variant),
      file = join(root, 'receipt.json'),
      directory = join(root, 'worker')
    if (existsSync(file)) {
      const prior = readJson(file)
      if (
        prior.digest !== digest ||
        prior.scopeId !== scopeId ||
        prior.result !== fileSha(join(directory, 'run/trial.json')) ||
        prior.ledger !== fileSha(join(directory, 'run/ledger.json'))
      )
        throw Error('Changed closed trial')
      await assertClosed(root, prior)
      continue
    }
    const disk = await statfs(study)
    if (disk.bavail * disk.bsize < 16 * 1024 ** 3) throw Error('Low temporary space')
    const task = plan.tasks.find((t) => t.id === taskId)
    if (!task || !/^[a-z0-9-]+$/u.test(task.id) || !/^[0-9a-f]{40}$/u.test(task.baseSha))
      throw Error('Untrusted repository')
    await mkdir(root, { mode: 0o700 })
    const baseline = await prepare(task, directory)
    const lockDigest = fileSha(join(baseline, 'pnpm-lock.yaml'))
    const seed = join(study, Object.hasOwn(seeds, lockDigest) ? 'seed-' + lockDigest : 'seed')
    if (fileSha(join(seed, 'bin/rg')) !== plan.rgDigest) throw Error('Changed repository search')
    const label = variant === 'old' ? 'old' : 'current'
    await withLoopback({ ...config, log: log + '.' + index }, async ({ port, key }) => {
      const input = {
        id: taskId,
        engine,
        port,
        repository: baseline,
        output: join(directory, 'run'),
        prompt: task.prompt,
        testCommand: task.testCommand,
        opencodeBinary: plan.opencodeBinary,
        ...plan.limits,
      }
      const source = sources[label],
        client = join(study, 'client-' + label, 'client.mts')
      await save(join(root, 'started.json'), { digest, ...item, index, time: new Date().toISOString() })
      console.log('start', index + 1, scopeId, new Date().toISOString())
      const outcome = await launch({
        input,
        key,
        directory,
        source,
        seed,
        lockDigest,
        client,
        files: plan.clients[label],
      })
      const run = await contained(directory, input.output),
        trialFile = await safeJson(run, join(run, 'trial.json'))
      const ledgerFile = await safeJson(run, join(run, 'ledger.json'))
      const trial = readJson(trialFile),
        ledger = readJson(ledgerFile)
      if (
        trial.id !== taskId ||
        trial.engine !== engine ||
        trial.model !== model ||
        trial.provider !== 'loopback' ||
        !Array.isArray(ledger.rows) ||
        ledger.rows.some(
          (r) => r.quote.model !== model || r.quote.providerId !== 'loopback-evaluation' || r.boundUsd !== 0,
        ) ||
        ledger.rows.length > plan.limits.maxCalls
      )
        throw Error('Mismatched local run')
      const unknown = ledger.rows.filter((r) => !r.settled || r.settlement?.state !== 'completed').length
      const charge = { tier: 'local', knownCostCny: 0, accountedCny: 0, reservedCny: 0 },
        calls = ledger.rows.length
      const receipt = {
        digest,
        index,
        ...item,
        closedAt: new Date().toISOString(),
        charge,
        accountedCny: 0,
        knownCostCny: 0,
        reservedCny: 0,
        calls,
        unknown,
        ledger: fileSha(ledgerFile),
        process: { code: outcome.code, signal: outcome.signal },
        result: fileSha(trialFile),
        stateDigest: await stateDigest(run, trial),
        status: trial.status,
        durationMs: trial.durationMs,
        claimedCompleted: trial.claimedCompleted,
        providerStatus: trial.providerUnavailable?.httpStatus ?? null,
      }
      await save(file, receipt)
      console.log(
        'closed',
        index + 1,
        scopeId,
        trial.status,
        calls,
        'incomplete',
        unknown,
        'time',
        trial.durationMs,
      )
      consecutiveEmpty = calls === unknown ? consecutiveEmpty + 1 : 0
      if (receipt.providerStatus || outcome.code !== 0 || !calls || consecutiveEmpty >= 2)
        throw Error('Inspect sealed run before proceeding')
    })
  }
}
