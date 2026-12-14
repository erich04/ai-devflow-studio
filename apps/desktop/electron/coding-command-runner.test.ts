// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CodingCommandRunner } from './coding-command-runner'
import { codingDigest } from './coding-candidate-workspace'
import { codingShellPlan } from './coding-dependency-preparation'

const directories: string[] = []
it.runIf(process.platform === 'darwin')('restricts a command to its private read-only npm mirror and revokes it at exit', async ({ onTestFinished }) => {
  const sibling = createServer((_request, response) => response.end('sibling'))
  sibling.listen(0, '127.0.0.1')
  await once(sibling, 'listening')
  onTestFinished(() => { sibling.close(); sibling.closeAllConnections() })
  const address = sibling.address()
  if (!address || typeof address === 'string') throw new Error('Missing sibling listener')
  const siblingUrl = `http://127.0.0.1:${address.port}/`
  expect(await (await fetch(siblingUrl)).text()).toBe('sibling')
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-mirror-')); directories.push(root)
  const cwd = path.join(root, 'candidate')
  await mkdir(cwd)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const source = `
    const url = process.env.npm_config_registry
    const assert = require('node:assert/strict')
    async function run() {
      assert.equal((await fetch(url + '-/whoami')).status, 403)
      await assert.rejects(fetch(${JSON.stringify(siblingUrl)}))
      require('node:fs').writeFileSync('mirror.txt', url)
    }
    run().catch(e => { console.error(e); process.exitCode = 1 })
  `
  const job = await runner.start('registry', {
    executable: process.execPath, args: ['-e', source], timeoutMs: 10000,
    profile: { kind: 'os_sandbox', network: 'npm_registry' },
  }, cwd)
  const receipt = await runner.wait(job.id)
  expect(receipt.status, (await runner.read(job.id, 0, 1000)).output).toBe('passed')
  const url = await readFile(path.join(cwd, 'mirror.txt'), 'utf8')
  expect(JSON.stringify(receipt)).not.toContain(url)
  await expect(fetch(url)).rejects.toThrow()
})
it('executes an authorized real command, keeps paged output, and never reruns a completed command id', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const plan = { executable: process.execPath, args: ['-e', 'require("fs").appendFileSync("count.txt", "x");console.log("real output")'], timeoutMs: 5000, profile: { kind: 'trusted_local' as const } }
  const job = await runner.start('command-1', plan, root)
  expect((await runner.wait(job.id)).status).toBe('passed')
  expect((await runner.read(job.id, 0, 500)).output).toContain('real output')
  const reopened = new CodingCommandRunner(path.join(root, 'receipts'))
  expect((await reopened.start('command-1', plan, root)).status).toBe('passed')
  expect(await readFile(path.join(root, 'count.txt'), 'utf8')).toBe('x')
})
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

it('waits within one read for a real command to finish instead of spending model turns polling', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-read-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  try {
    await runner.start('slow', { executable: process.execPath, args: ['-e', 'setTimeout(()=>console.log("finished once"),250)'], timeoutMs: 5000, profile: { kind: 'trusted_local' } }, root)
    const result = await runner.read('slow', 0, 500, { waitMs: 2000 })
    expect(result.receipt.status).toBe('passed'); expect(result.output).toContain('finished once')
  } finally { await runner.cancelAll() }
})

it('bounds a command read and interrupts its wait without fabricating completion or restarting it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-read-abort-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  try {
    const command = await runner.start('slow', { executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 10000, profile: { kind: 'trusted_local' } }, root)
    expect((await runner.read('slow', 0, 500, { waitMs: 20 })).receipt.status).toBe('running')
    const controller = new AbortController(), reading = runner.read('slow', 0, 500, { waitMs: 10000, signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(runner.isActive('slow')).toBe(true); expect((await runner.get('slow'))!.pid).toBe(command.pid)
    await expect(runner.read('slow', 0, 500, { waitMs: 30001 })).rejects.toThrow('wait')
  } finally { await runner.cancelAll() }
})

it('preserves quoted arguments, spaces and operators in a saved shell test command', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow command quoting ')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const plan = codingShellPlan('node -e "require(\'fs\').writeFileSync(\'result with spaces.txt\', \'expected value\')" && node -e "process.exit(0)"', { kind: 'trusted_local' })
  try {
    const receipt = await runner.start('quoted-saved-test', plan, root)
    expect(await runner.wait(receipt.id), JSON.stringify(await runner.read(receipt.id))).toMatchObject({ status: 'passed', exitCode: 0 })
    expect(await readFile(path.join(root, 'result with spaces.txt'), 'utf8')).toBe('expected value')
  } finally { await runner.cancelAll() }
})

it('does not run the saved test when dependency preparation fails', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-preparation-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  await runner.start('prepare-failed', { executable: process.execPath, args: ['-e', 'require("fs").writeFileSync("must-not-exist", "bad")'], timeoutMs: 5000, profile: { kind: 'trusted_local' }, preparation: { executable: process.execPath, args: ['-e', 'console.log("install failure");process.exit(7)'], timeoutMs: 5000 } }, root)
  expect(await runner.wait('prepare-failed')).toMatchObject({ status: 'failed', preparationExitCode: 7, exitCode: 7 })
  await expect(readFile(path.join(root, 'must-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('waits for the actual process to stop before returning cancellation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-cancel-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const receipt = await runner.start('cancel', { executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 10000, profile: { kind: 'trusted_local' } }, root)
  await runner.cancelAll()
  expect(await runner.wait('cancel')).toMatchObject({ status: 'cancelled', exitCode: null })
  expect(runner.hasActiveCommands).toBe(false)
  if (receipt.pid) expect(() => process.kill(receipt.pid!, 0)).toThrow()
})

it('cancels only one owned command, preserves its outcome on replay and refuses an unauthenticated old worker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-selective-cancel-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const plan = { executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 15000, profile: { kind: 'trusted_local' as const } }
  try {
    const first = await runner.start('first', plan, root), second = await runner.start('second', plan, root)
    const reopened = new CodingCommandRunner(runner.root)
    await expect(reopened.cancel('second')).rejects.toThrow('reconcile')
    expect(process.kill(second.pid!, 0)).toBe(true)
    expect(await runner.cancel('first')).toMatchObject({ id: 'first', status: 'cancelled', exitCode: null })
    expect(() => process.kill(first.pid!, 0)).toThrow()
    expect(runner.isActive('second')).toBe(true)
    expect(await runner.cancel('first')).toMatchObject({ status: 'cancelled' })
    await expect(runner.cancel('absent')).rejects.toThrow('not found')
    await runner.start('later', { ...plan, args: ['-e', 'console.log("continued")'] }, root)
    expect((await runner.wait('later')).status).toBe('passed')
  } finally { await runner.cancelAll() }
})

it('cancels the actual command descendant as well as its worker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-tree-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  let commandPid: number | undefined
  try {
    const receipt = await runner.start('command-tree', { executable: process.execPath, args: ['-e', 'require("fs").writeFileSync("command.pid", String(process.pid));setInterval(()=>{},100)'], timeoutMs: 10000, profile: { kind: 'trusted_local' } }, root)
    await expect.poll(async () => { try { commandPid = Number(await readFile(path.join(root, 'command.pid'), 'utf8')); return Number.isSafeInteger(commandPid) } catch { return false } }).toBe(true)
    expect(commandPid).not.toBe(receipt.pid)
    await runner.cancelAll()
    expect((await runner.wait(receipt.id)).status).toBe('cancelled')
    expect(() => process.kill(commandPid!, 0)).toThrow()
  } finally {
    // Failed assertions must not leave a real command holding the test directory.
    if (commandPid) { try { process.kill(commandPid, 'SIGKILL') } catch {} }
    await runner.cancelAll()
  }
})

it('enforces the preparation deadline independently of the following test allowance', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-phase-deadline-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  await runner.start('phase-deadline', { executable: process.execPath, args: ['-e', 'require("fs").writeFileSync("must-not-exist", "bad")'], timeoutMs: 5000, profile: { kind: 'trusted_local' }, preparation: { executable: process.execPath, args: ['-e', 'setTimeout(()=>{}, 1500)'], timeoutMs: 500 } }, root)
  expect(await runner.wait('phase-deadline')).toMatchObject({ status: 'timed_out', exitCode: null })
  await expect(readFile(path.join(root, 'must-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reconciles a surviving authenticated worker even when no logical writer lease remains', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-command-takeover-')); directories.push(root)
  const original = new CodingCommandRunner(path.join(root, 'receipts'))
  const started = await original.start('old-worker', { executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 30000, profile: { kind: 'trusted_local' } }, root)
  try {
    const replacement = new CodingCommandRunner(path.join(root, 'receipts'))
    const reconciled = await replacement.reconcile()
    expect(reconciled, JSON.stringify(await replacement.get('old-worker'))).toBe(true)
    await original.wait('old-worker')
    expect(['cancelled', 'failed']).toContain((await replacement.get('old-worker'))!.status)
    expect(() => process.kill(started.pid!, 0)).toThrow()
  } finally { await original.cancelAll() }
})

it('refuses a copied receipt or partial worker token without signalling the live worker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow 恢复 ')); directories.push(root)
  const original = new CodingCommandRunner(path.join(root, 'original receipts'))
  const copy = new CodingCommandRunner(path.join(root, 'other receipts'))
  const plan = { executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 30000, profile: { kind: 'trusted_local' as const } }
  const receipt = await original.start('managed', plan, root)
  const file = codingDigest(receipt.id) + '.json'
  try {
    await mkdir(copy.root)
    await writeFile(path.join(copy.root, file), JSON.stringify(receipt))
    expect(await copy.reconcile()).toBe(false)
    expect((await copy.get(receipt.id))?.error).toContain('authenticate')
    expect(process.kill(receipt.pid!, 0)).toBe(true)

    const replacement = new CodingCommandRunner(original.root)
    await writeFile(path.join(original.root, file), JSON.stringify({ ...receipt, workerToken: receipt.workerToken!.slice(0, 20) }))
    expect(await replacement.reconcile()).toBe(false)
    expect((await replacement.get(receipt.id))?.error).toContain('authenticate')
    expect(process.kill(receipt.pid!, 0)).toBe(true)

    await writeFile(path.join(original.root, file), JSON.stringify(receipt))
    expect(await replacement.reconcile()).toBe(true)
    await original.wait(receipt.id)
    expect(() => process.kill(receipt.pid!, 0)).toThrow()
  } finally { await original.cancelAll() }
})

it('keeps an installed stdio transport under the same durable process owner and cancels it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-stdio-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  const child = await runner.startStdio('mcp', process.execPath, ['-e', 'process.stdin.on("data", b => process.stdout.write(b));setInterval(()=>{},1000)'], root, { PATH: process.env.PATH })
  const response = new Promise<string>(resolve => child.stdout.once('data', bytes => resolve(String(bytes))))
  child.stdin.write('protocol-message\n')
  expect(await response).toBe('protocol-message\n')
  await runner.cancelAll()
  expect((await runner.wait('mcp')).status).toBe('cancelled')
  expect(() => process.kill(child.pid!, 0)).toThrow()
})

it('redacts before public paging, including an assignment that straddles a failure excerpt', async () => {
  const { codingCommandFeedback } = await import('./coding-command-feedback')
  const root = await mkdtemp(path.join(os.tmpdir(), 'df-cmd-private-')); directories.push(root)
  const runner = new CodingCommandRunner(path.join(root,'receipts'))
  const payload = [
    "console.log('start')",
    "console.log('DEMO_API_KEY=' + 'privateSuffix'.repeat(1400))",
    "console.log('AC2 failed 顾客🚢')",
    "process.exitCode = 1",
  ].join('\n')
  await runner.start('redact', { executable:process.execPath,args:['-e',payload],timeoutMs:5000,profile:{kind:'trusted_local'} }, root)
  const receipt = await runner.wait('redact')
  const feedback = await codingCommandFeedback(runner, receipt)
  expect(JSON.stringify(feedback).includes('privateSuffix')).toBe(false)
  expect(JSON.stringify(feedback)).toContain('AC2 failed')
  const raw = await runner.read('redact', 2050, 50)
  expect(raw.output).toContain('privateSuffix')
  let page = await runner.read('redact', 0, 3, { publicLog: true })
  let output = page.output
  for (let i = 0; i < 100 && page.nextOffset !== null; i++) {
    page = await runner.read('redact', page.nextOffset, 3, { publicLog: true })
    output += page.output
  }
  expect(page.nextOffset).toBeNull()
  expect(output).toBe('start\n[REDACTED:env_secret_assignment]\nAC2 failed 顾客🚢\n')
  expect(page.visibleBytes).toBe(Buffer.byteLength(output))
})


it.runIf(process.platform === 'darwin')(
  'stages a host-supplied offline kit only for a new frozen install in the networkless sandbox',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'df-kit-'))
    directories.push(root)
    const cwd = path.join(root, 'repo')
    await mkdir(cwd)
    const seen: string[] = []
    const runner = new CodingCommandRunner(path.join(root, 'runs'), undefined, async (directory) => {
      seen.push(directory)
      throw Error('No kit for this lock')
    })
    const profile = { kind: 'os_sandbox', network: 'none' } as const
    const install = codingShellPlan(
      'corepack pnpm install --frozen-lockfile --store-dir .cache/devflow-pnpm-store --verify-store-integrity',
      profile,
    )
    const run = { ...codingShellPlan('true', profile), corepackHome: '.cache/devflow-corepack' as const }
    for (const [id, plan] of Object.entries({
      test: run,
      trusted: { ...run, profile: { kind: 'trusted_local' } as const },
      other: { ...run, preparation: codingShellPlan('true', profile) },
    })) {
      await runner.start(id, plan, cwd)
      expect((await runner.wait(id)).status).toBe('passed')
    }
    expect(seen).toEqual([])
    const blocked = { ...install, corepackHome: run.corepackHome }
    const sentinel = new AbortController()
    const noInstall = new CodingCommandRunner(path.join(root, 'blocked'), undefined, async (directory) => {
      seen.push(directory)
      sentinel.abort()
    })
    const guarded = { ...run, preparation: { ...install, executable: '/bin/sh' } }
    await expect(noInstall.start('preparation', guarded, cwd, sentinel.signal)).rejects.toThrow()
    await expect(runner.start('install', blocked, cwd)).rejects.toThrow(/No kit for this lock/)
    expect(seen).toEqual([cwd, cwd])
    expect(await runner.get('install')).toBeUndefined()
  },
  20000,
)


it('checks the exact argv of each launch including host verification and preparation, before either runs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-policy-'))
  directories.push(root)
  const allowed = { executable: process.execPath, args: ['--help'], timeoutMs: 5000 }
  const denied = { executable: process.execPath, args: ['--version'], timeoutMs: 5000 }
  const rules = [
    { prefix: [process.execPath], decision: 'allow' as const },
    { prefix: [process.execPath, '--version'], decision: 'deny' as const },
  ]
  const runner = new CodingCommandRunner(path.join(root, 'commands'), undefined, undefined, rules)
  const profile = { kind: 'trusted_local' as const }
  for (const [idx, plan] of [
    { ...denied, profile },
    { ...allowed, preparation: denied, profile },
    { ...denied, preparation: allowed, profile },
  ].entries()) {
    const id = 'denied-' + idx
    await expect(runner.start(id, plan, root)).rejects.toThrow('conflicts with a deny rule')
    expect(await runner.get(id)).toBeFalsy()
  }
  const job = await runner.start('allow', { ...allowed, profile }, root)
  expect((await runner.wait(job.id)).status).toBe('passed')
})
