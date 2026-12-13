import { spawn, execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { contained, compareTrees, deliveryPath, safeJson } from './workspace.mjs'
import { model, generateLocalClient } from './local-driver.mjs'
import { launch } from './local-launch.mjs'
import { privateEnvironment } from './mac-host.mjs'
import { sha, readJson, fileSha } from './study.mjs'
import { faultCases, localFaultSources } from './fault-adapter.mjs'

function classify(result) {
  if (result.passed) return 'unknown_replay'
  if (/time.?out|wall-time limit/i.test(result.failure)) return 'time_limit'
  if (/expected review|settled|Worker.*exit/i.test(result.failure)) return 'not_ready'
  return 'assertion'
}
const limits = { roundId: 'local-fault', maxCalls: 48, maxCostUsd: 100, maxOutputTokens: 16384 }
const save = (path, bytes) => writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
export async function writeFaultOperator(source, directory) {
  const { client, files } = await generateLocalClient(source, directory)
  const additional = localFaultSources(source)
  for (const [name, bytes] of Object.entries(additional)) {
    const file = name + (name === 'worker' ? '.mts' : '.mjs')
    await save(join(directory, file), bytes)
    files[name] = sha(bytes)
  }
  return { client, files }
}

async function checkedCommand(source, root, args, { cwd }) {
  await contained(root, cwd)
  const { prepareCodingSandbox } = await import(
    pathToFileURL(join(source, 'apps/desktop/electron/coding-os-sandbox.ts')).href
  )
  const command = await prepareCodingSandbox({
    executable: process.execPath,
    args,
    cwd,
    temporaryDirectory: cwd,
    network: 'none',
  })
  await promisify(execFile)(command.executable, command.args, {
    cwd,
    timeout: 12000,
    maxBuffer: 262144,
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', HOME: cwd, TMPDIR: cwd },
  })
}

export function localUsage(file, maximum) {
  const { rows } = readJson(file)
  if (
    !Array.isArray(rows) ||
    rows.length > maximum ||
    !rows.length ||
    rows.some(
      (r) =>
        r.quote.model !== model ||
        r.quote.providerId !== 'loopback-evaluation' ||
        r.boundUsd !== 0 ||
        ![0, null].includes(r.costUsd),
    ) ||
    new Set(rows.map((r) => r.quote.id)).size !== rows.length
  )
    throw Error('Fault run lacks matching local requests')
  return {
    calls: rows.length,
    unknown: rows.filter((r) => !r.settled || r.settlement?.state !== 'completed').length,
  }
}

export async function exerciseFault({ id, directory, client, source, revision, seed, target }) {
  if (!faultCases.includes(id) || id.startsWith('deep-')) throw Error('Unknown interactive case')
  const output = join(directory, 'operator')
  const meter = join(output, 'local-meter.json')
  const records = () => (existsSync(meter) ? readJson(meter).rows : [])
  const budget = {
    limits,
    records,
    summary: () => ({ canStartCall: records().length < limits.maxCalls }),
    scopeUsage: () => ({ calls: records().length }),
    close() {},
  }
  const env = privateEnvironment(directory, seed)
  const { execute } = await import(pathToFileURL(join(dirname(client), 'scenarios.mjs')).href)
  const worker = join(dirname(client), 'worker.mts')
  const [result] = await execute({
    output,
    revision,
    scenarioList: id,
    budget,
    checkedCommand: (args, options) => checkedCommand(source, output, args, options),
    startWorker: (folder, selected, mode) => {
      if (folder !== output || selected !== id || !['new', 'recovered', 'completed-restart'].includes(mode))
        throw Error('Unexpected worker')
      const child = spawn(process.execPath, ['--import', 'tsx', worker, join(output, id + '.json'), mode], {
        cwd: source,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ ...target, limits }))
      return child
    },
  })
  const ledger = await safeJson(output, meter)
  const usage = localUsage(ledger, limits.maxCalls)
  const passed =
    result.passed && (id !== 'unknown' || (result.evidence?.unknownAttemptsRetained === true && usage.unknown > 0))
  return {
    id,
    ...usage,
    passed,
    stop: passed ? null : classify(result),
    durationMs: result.durationMs,
    ledger: fileSha(ledger),
    record: fileSha(await safeJson(output, join(output, 'results.json'))),
  }
}

export async function exerciseDeep({ id, directory, client, files, source, seed, target, opencodeBinary }) {
  if (!faultCases.includes(id) || !id.startsWith('deep-')) throw Error('Unknown deep case')
  const deep = await import(pathToFileURL(join(dirname(client), 'deep.mjs')).href)
  const worker = join(directory, 'worker'),
    repository = join(worker, 'baseline')
  await mkdir(repository, { recursive: true, mode: 0o700 })
  for (const [name, value] of Object.entries(deep.files)) {
    const dest = join(repository, name)
    await mkdir(dirname(dest), { recursive: true })
    await save(dest, value)
  }
  const env = { PATH: '/usr/bin:/bin', HOME: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Evaluation'],
    ['config', 'user.email', 'eval@example.invalid'],
    ['add', '.'],
    ['commit', '-m', 'Frozen deep investigation fixture'],
  ])
    execFileSync('git', args, { cwd: repository, env, stdio: 'ignore' })
  const independent = async (cwd) => {
    try {
      await checkedCommand(source, directory, ['--input-type=module', '-e', deep.independent], { cwd })
      return true
    } catch (error) {
      if (error.code === 1 && /ERR_ASSERTION/u.test(error.stderr)) return false
      throw error
    }
  }
  if (await independent(repository)) throw Error('Deep oracle failed to detect original regression')
  const input = {
    id: 'deep-investigation',
    engine: id.slice(5),
    repository,
    port: target.port,
    output: join(worker, 'run'),
    prompt: deep.prompt,
    testCommand: 'node --test app.test.js',
    maxCalls: 192,
    maxSteps: 80,
    maxOutputTokens: 16384,
    maxActiveMilliseconds: 420000,
    maxCostUsd: 100,
    opencodeBinary,
  }
  const outcome = await launch({ directory: worker, source, seed, key: target.key, input, files, client })
  const run = await contained(worker, input.output)
  const file = await safeJson(run, join(run, 'trial.json'))
  const trial = readJson(file)
  if (
    outcome.code !== 0 ||
    trial.id !== input.id ||
    trial.engine !== input.engine ||
    trial.model !== model ||
    trial.provider !== 'loopback'
  )
    throw Error('Unclosed deep investigation')
  const meter = await safeJson(run, join(run, 'ledger.json'))
  const workspace = await deliveryPath(run, trial)
  const paths = workspace ? await compareTrees(repository, workspace) : []
  const expected = Object.keys(deep.files).filter(
    (p) => ['app.js', 'config.js'].includes(p) || p.endsWith('/calculate.js'),
  )
  const scope =
    expected.every((p) => paths.some((d) => d.path === p && d.kind === 'modified')) &&
    paths.every((d) => expected.includes(d.path))
  let verified = false
  if (workspace && scope && trial.claimedCompleted) {
    try {
      verified = await independent(workspace)
    } catch (error) {
      if (!Number.isInteger(error.code) || error.killed) throw error
    }
    if (JSON.stringify(paths) !== JSON.stringify(await compareTrees(repository, workspace))) verified = false
  }
  return {
    id,
    ...localUsage(meter, 192),
    passed: verified,
    stop: verified ? null : !trial.claimedCompleted ? 'not_ready' : !scope ? 'scope' : 'assertion',
    durationMs: trial.durationMs,
    ledger: fileSha(meter),
    record: fileSha(file),
  }
}
