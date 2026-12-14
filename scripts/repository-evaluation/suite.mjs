import { fixturePorts } from './fixture-ports.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, cp, lstat, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { privateEnvironment, macPolicy } from './mac-host.mjs'
import { readJson, fileSha } from './study.mjs'
import { safeJson, materialize } from './workspace.mjs'
import { summarizeSuite } from './judge.mjs'

function run({ args, root, env, policy, log }) {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(log, { flags: 'wx', mode: 0o600 })
    const child = spawn('/usr/bin/sandbox-exec', ['-p', policy, 'corepack', 'pnpm', ...args], {
      cwd: join(root, 'repo'),
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [child.stdout, child.stderr]) stream.pipe(output, { end: false })
    let timedOut = false
    const stop = () => {
      if (child.pid > 1)
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') reject(error)
        }
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, 300000)
    output.once('error', (error) => {
      stop()
      reject(error)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      output.end()
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      output.end(() => resolve({ code, signal, timedOut, digest: fileSha(log) }))
    })
  })
}

export async function archive(base, repository, task) {
  if (!/^[a-f0-9]{40}$/u.test(task.baseSha)) throw Error('Invalid base revision')
  await mkdir(base)
  const tar = base + '.tar'
  execFileSync('git', ['archive', '--format=tar', '--output=' + tar, task.baseSha], { cwd: repository })
  execFileSync('/usr/bin/tar', ['-xf', tar, '-C', base])
  await rm(tar)
}
const testPath = (file) =>
  /^(?:packages|apps|scripts|tests)\/[a-zA-Z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) &&
  !file.split('/').some((p) => p === '..' || p === '.' || p === '')
async function putReference(task, repository, destination) {
  if (!/^[a-f0-9]{40}$/u.test(task.referenceSha)) throw Error('Invalid reference commit')
  for (const path of task.acceptanceTests) {
    if (!testPath(path)) throw Error('Invalid suite path')
    const data = execFileSync('git', ['show', task.referenceSha + ':' + path], {
      cwd: repository,
      maxBuffer: 16 * 1024 * 1024,
    })
    await mkdir(dirname(join(destination, path)), { recursive: true })
    await writeFile(join(destination, path), data)
  }
}

// Each suite runs on its own checkout and HOME under Seatbelt. Nothing written by a test is reused.
export async function suite(context, name, options) {
  const { directory, task, study, repository, source } = context
  if (!/^[a-z-]+$/u.test(name)) throw Error('Invalid suite name')
  const root = join(directory, 'sandbox-' + name),
    destination = join(root, 'repo'),
    seed = join(study, 'seed')
  await mkdir(root, { mode: 0o700 })
  try {
    const fixtures = await fixturePorts(options.files?.join(' '))
    const env = privateEnvironment(root, seed, '', fixtures),
      policy = (await macPolicy(seed, source, fixtures))(root, null)
    await materialize({ ...context, destination, sources: options.sources, tests: options.tests })
    if (options.reference) await putReference(task, repository, destination)
    const invoke = (suffix, args) => run({ args, root, env, policy, log: join(directory, name + suffix + '.log') })
    const install = await invoke('-install', ['install', '--frozen-lockfile', '--ignore-scripts', '--offline'])
    if (install.code !== 0 || install.timedOut) return { passed: false, error: 'install', install }
    if (options.typecheck) return await invoke('', ['typecheck'])
    if (!options.files?.length || !options.files.every(testPath))
      return { passed: false, error: 'invalid_test_path' }
    const nonce = 'report-' + randomUUID() + '.json',
      reportFile = join(destination, nonce)
    const result = await invoke('', [
      'exec',
      'vitest',
      'run',
      ...options.files,
      '--reporter=json',
      '--outputFile',
      nonce,
    ])
    let report, reportDigest
    try {
      const file = await safeJson(destination, reportFile)
      report = readJson(file)
      await cp(file, join(directory, name + '.json'), { force: false, errorOnExist: true })
      reportDigest = fileSha(file)
    } catch {
      return { ...result, passed: false, error: 'no_readable_report' }
    }
    return { ...summarizeSuite(result, report), reportDigest, logDigest: result.digest }
  } finally {
    // Only the temporary verification tree. All logs, delivery and independent reports stay outside.
    if ((await lstat(root)).isDirectory()) await rm(root, { recursive: true, force: true })
  }
}

export async function runRegressionPair(context, files) {
  const run = (sources) => suite(context, sources ? 'after' : 'before', { sources, tests: true, files })
  const before = await run(false)
  const after = await run(true)
  return { before, after }
}
