// @vitest-environment node
import { createServer } from 'node:http'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { cp, mkdtemp, readFile, writeFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasMinitest, installMinitestFixture } from '../electron/harness/test-fixtures/minitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { it, expect } from 'vitest'
import { runCli } from './commands'
import { interruptReservation } from './interrupt-fixture'
import { suiteCommand } from './suites'
import { codingDigest } from '../electron/coding-candidate-workspace'

const cases = [
  {
    language: 'node',
    file: 'value.mjs',
    start: 'export const value = 1\n',
    end: 'export const value = 2\n',
    test: 'value.test.mjs',
    body: "import {value} from './value.mjs'\nimport assert from 'node:assert/strict'\nassert.equal(value,2)\n",
    command: 'node --test value.test.mjs',
  },
  {
    language: 'python',
    file: 'clock.py',
    start: 'value = 1\n',
    end: 'value = 2\n',
    test: 'test_value.py',
    body: 'import clock, unittest\nclass ValueTest(unittest.TestCase):\n    def test_value(self): self.assertIsInstance(clock.value, int)\n',
    command: 'python3 -B -m unittest test_value.py',
  },
  {
    language: 'ruby',
    file: 'value.rb',
    start: 'VALUE = 1\n',
    end: 'VALUE = 2\n',
    test: 'test_value.rb',
    body: "require_relative 'value'\nraise unless VALUE == 2\n",
    command: suiteCommand('ruby', ['test_value.rb']),
  },
  ...(hasMinitest
    ? [
        {
          language: 'minitest',
          file: 'value.rb',
          start: 'VALUE = 1\n',
          end: 'VALUE = 2\n',
          test: 'test_value.rb',
          body: "require_relative 'value'\nclass ValueTest < Minitest::Test\n def test_value; assert_kind_of Integer, VALUE; end\nend\n",
          command: suiteCommand('minitest', ['test_value.rb']),
        },
      ]
    : []),
]
const run = promisify(execFile)
const executions = cases.flatMap((item) => {
  const fixture = { ...item, noInstall: item.language !== 'ruby' }
  return item.language === 'python' ? [fixture, { ...item, noInstall: false }] : [fixture]
})
it.skipIf(process.platform !== 'darwin').each(executions)(
  'executes and verifies a $language task through an isolated checkout, with explicit approval after a restart (noInstall=$noInstall)',
  async (item) => {
    const image = item.language === 'node' && process.env.DEVFLOW_TEST_CLI_IMAGE
    const proof = item.language === 'minitest' ? 'minitest' : item.language === 'python' ? 'unittest' : undefined
    const privateLanguage =
      item.language === 'node' ? undefined : item.language === 'minitest' ? 'ruby' : item.language
    const noInstall = !image && item.noInstall
    const privateRequests: string[] = []
    const visibleTools: string[][] = []
    const allowances: Array<{ remaining: number; state: unknown }> = []
    const generated =
      privateLanguage === 'python'
        ? {
            path: 'test_clock.py',
            content:
              'import unittest, clock\nclass Additional(unittest.TestCase):\n    def test_out_of_bounds(self):\n        with self.assertRaises(IndexError):\n            [10, 20][clock.value]\n',
          }
        : privateLanguage === 'ruby'
          ? {
              path: 'added_test.rb',
              content: proof
                ? "require_relative 'value'\nclass Additional < Minitest::Test\n def test_twice; assert_equal 4, VALUE * 2; end\nend\n"
                : "require_relative 'value'\nraise unless VALUE * 2 == 4\n",
            }
          : undefined
    const regression =
      "import {value} from './value.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fresh export',()=>assert.equal(value,2))\n"
    const root = await mkdtemp(join(tmpdir(), 'devflow-cli-'))
    const repo = join(root, 'project'),
      home = join(root, 'cli')
    await mkdir(repo)
    const git = (...args: string[]) => run('git', args, { cwd: repo })
    const fetches: string[] = []
    // A real HTTP response can be a completed dispatch without a billed model turn.
    const throttle = item.language === 'node' && !image
    const interrupt = throttle && process.env.DEVFLOW_TEST_BUILT_CLI === '1'
    let unbilled = 0
    const server = createServer(async (req, res) => {
      let wire = ''
      for await (const part of req) wire += String(part)
      const body = JSON.parse(wire)
      if (throttle && !unbilled) {
        unbilled++
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
        res.end('{}')
        return
      }
      const privatePlan = body.tools?.some(
        (t: { function: { name: string } }) => t.function.name === 'submit_independent_checks',
      )
      if (privatePlan) privateRequests.push(wire)
      else {
        visibleTools.push(body.tools.map((t: { function: { name: string } }) => t.function.name))
        const message = body.messages.at(-1).content
        const marker = '[DevFlow runtime state]\n'
        const state = message.includes(marker)
          ? JSON.parse(message.split(marker).at(-1))
          : JSON.parse(message).devflowRuntimeState
        allowances.push({
          remaining: 10 - fetches.length - unbilled - Number(interrupt),
          state: state?.modelCalls,
        })
      }
      const previous = body.messages.filter((m: { role: string }) => m.role === 'tool').length
      const reviewer = body.tools?.some(
        (t: { function: { name: string } }) => t.function.name === 'report_findings',
      )
      const action = reviewer
        ? previous
          ? 'report_findings'
          : 'inspect_diff'
        : privatePlan
          ? 'submit_independent_checks'
          : !previous
            ? 'read_file'
            : previous === 1 || ((image || generated) && previous === 2)
              ? 'write_file'
              : generated && previous === 3
                ? 'run_test_plan'
                : 'propose_changeset'
      const args = reviewer
        ? previous
          ? { summary: 'Read the value change.', verdict: 'ready', sources: [item.file] }
          : { path: item.file }
        : privatePlan
          ? {
              checks: [
                {
                  criterionId: 'objective',
                  // Force a private correction in the no-install Node task. The coder never sees this check.
                  baselineExpectation:
                    noInstall && !privateLanguage && privateRequests.length === 1 ? 'pass' : 'fail',
                  body:
                    item.language === 'python'
                      ? 'import clock\ncheck(clock.value == 2)'
                      : privateLanguage === 'ruby'
                        ? "require_relative 'value'\ncheck(VALUE == 2)"
                        : "const {value}=await import('./value.mjs');check(value===2)",
                },
              ],
            }
          : action === 'read_file'
            ? { path: item.file }
            : action === 'write_file'
              ? previous === 2
                ? { ...(generated ?? { path: 'added.test.mjs', content: regression }), expectedHash: '' }
                : { path: item.file, expectedHash: codingDigest(item.start), content: item.end }
              : action === 'run_test_plan'
                ? { waitMs: 9000 }
                : { summary: 'Update the exported value' }
      fetches.push(action)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'answer',
          model: body.model,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    type: 'function',
                    id: 'call-' + fetches.length,
                    function: { name: action, arguments: JSON.stringify(args) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }),
      )
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1'
      if (noInstall) {
        const manifest = { name: 'fixture', version: '1.0.0', scripts: { preinstall: 'exit 1' } }
        await writeFile(join(repo, 'package.json'), JSON.stringify(manifest))
        await writeFile(
          join(repo, 'package-lock.json'),
          JSON.stringify({
            name: manifest.name,
            version: manifest.version,
            lockfileVersion: 3,
            packages: { '': manifest },
          }),
        )
      }
      await writeFile(join(repo, item.file), item.start)
      await writeFile(join(repo, item.test), item.body)
      if (item.language === 'minitest') {
        await installMinitestFixture(repo)
        // Some installs include a read-only minitest/test_task.rb. Keep
        // every runtime file intact and put our own guard in the load path.
        await writeFile(join(repo, 'vendor/minitest/lib/test_devflow_helper.rb'), "raise 'loaded build helper'\n", {
          flag: 'wx',
        })
      }
      await git('init', '-b', 'main')
      await git('add', '.')
      await git('-c', 'user.name=CLI', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'start')
      const detached = process.env.DEVFLOW_TEST_BUILT_CLI === '1'
      const bundle = join(root, 'standalone')
      if (detached) await cp(join(import.meta.dirname, '../dist-cli'), bundle, { recursive: true })
      const env = { DEVFLOW_HOME: home, DEVFLOW_LOCAL_TOKEN: 'local-test-secret-never-log' }
      const call = async (args: string[]) => {
        if (!detached) return runCli(args, env)
        const { stdout } = await run(process.execPath, [join(bundle, 'devflow.mjs'), '--json', ...args], {
          cwd: root,
          env: { ...env, PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
        })
        return JSON.parse(stdout)
      }
      const cli = (...args: string[]) =>
        call(args) as Promise<{
          id: string
          status: string
          version: number
          codingRunId: string
          revision?: { digest: string; regression?: { runner: string } }
          detail?: { text: string }
          image?: string
          privateLanguage?: string
          noInstall?: true
          comparisonOffer?: { image: string; paths: string[] }
          testComparison?: { status: string }
          reviewOffer?: { maxCostUsd: number }
          peerReview?: { verdict: string }
          workspace: string
          delivery?: { status: string; publicTest?: { status: string } }
          independentVerification?: { lastResult: string }
        }>
      const initial = await cli(
        'run',
        '--repo',
        repo,
        '--task',
        generated
          ? 'Update the exported value to 2. Add a regression test in a new test file and run the saved tests.'
          : image
            ? 'Update the exported value to 2 and add a regression.'
            : 'Update the exported value in value.mjs to 2.',
        ...(image ? ['--image', image] : []),
        ...(noInstall ? ['--no-install'] : []),
        // Cover both CLI forms against the same execution and approval assertions.
        ...(detached ? ['--language', item.language] : ['--test', item.command]),
        '--model',
        'local-fixture',
        '--endpoint',
        endpoint,
        '--max-calls',
        '10',
      )
      expect(fetches).toEqual([])
      expect(initial.status).toBe('waiting_permission')
      if (item.language === 'minitest') expect(initial).toMatchObject({ execution: { testCommand: item.command } })
      expect(initial.privateLanguage).toBe(privateLanguage)
      expect(initial.noInstall).toBe(noInstall ? true : undefined)
      if (noInstall) {
        await expect(
          cli('authorize', '--run', initial.id, '--version', String(initial.version), '--registry'),
        ).rejects.toThrow()
        const file = join(home, 'runs', initial.id, 'run.json')
        const original = await readFile(file, 'utf8')
        await writeFile(file, JSON.stringify({ ...JSON.parse(original), noInstall: undefined }))
        await expect(cli('status', '--run', initial.id)).rejects.toThrow()
        await writeFile(file, original)
      }
      if (privateLanguage) {
        const file = join(home, 'runs', initial.id, 'run.json')
        const original = await readFile(file, 'utf8')
        await writeFile(
          file,
          JSON.stringify({
            ...JSON.parse(original),
            privateLanguage: privateLanguage === 'ruby' ? 'python' : 'ruby',
          }),
        )
        await expect(cli('status', '--run', initial.id)).rejects.toThrow()
        await writeFile(file, original)
      }
      if (image) {
        expect(initial.image).toBe(image)
        await expect(
          cli('authorize', '--run', initial.id, '--version', String(initial.version), '--registry'),
        ).rejects.toThrow()
        const file = join(home, 'runs', initial.id, 'run.json')
        const original = await readFile(file, 'utf8')
        await writeFile(file, JSON.stringify({ ...JSON.parse(original), image: 'node@sha256:' + 'a'.repeat(64) }))
        await expect(cli('status', '--run', initial.id)).rejects.toThrow()
        await writeFile(file, original)
      }
      const authorization = [
        'authorize',
        '--run',
        initial.id,
        '--version',
        String(initial.version),
        ...(generated ? ['--include-new-tests'] : []),
        ...(proof ? ['--verify-regression'] : []),
      ]
      // Interrupt the private planner between reservation and dispatch. Continue
      // through a throttle, review, approval and git apply --check on the export.
      async function restartPlanner() {
        const inject = await interruptReservation(root, 1, true)
        await expect(
          run(process.execPath, [...inject, join(bundle, 'devflow.mjs'), '--json', ...authorization], {
            cwd: root,
            env: { ...env, PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
          }),
        ).rejects.toMatchObject({ signal: 'SIGKILL' })
        const before = await cli('status', '--run', initial.id)
        expect(before).toMatchObject({ usage: { calls: 1, reserved: 1 } })
        const saved = await cli('recover', '--run', initial.id, '--version', String(before.version)).catch(
          (error: { code: number; stdout: string }) => {
            expect(error.code).toBe(2)
            return JSON.parse(error.stdout) as { status: string; version: number }
          },
        )
        expect(saved.status).toBe('reconciling')
        expect(fetches).toHaveLength(0)
        expect(unbilled).toBe(0)
        return cli('retry-unknown', '--run', initial.id, '--version', String(saved.version))
      }
      const review = await (interrupt ? restartPlanner() : cli(...authorization))
      expect(review.status, JSON.stringify({ review, fetches })).toBe('review')
      if (throttle) {
        expect(unbilled).toBe(1)
        expect(review).toMatchObject({
          usage: { calls: fetches.length + 1 + Number(interrupt), reserved: 0, accountedUsd: 0 },
        })
      }
      if (proof)
        expect(review.revision?.regression).toMatchObject({
          runner: proof,
          controls: 1,
          newTests: 1,
          failedBefore: 1,
          runs: 4,
        })
      expect(visibleTools.length).toBeGreaterThan(0)
      for (const { remaining, state } of allowances) {
        expect(state).toMatchObject({ maximum: 10, remainingIncludingThisCall: remaining })
      }
      for (const names of visibleTools) {
        expect(names).toEqual(
          expect.arrayContaining([
            'read_source',
            'list_skills',
            'read_skill',
            'run_test_plan',
            'propose_changeset',
          ]),
        )
        for (const unavailable of ['list_mcp', 'mcp_tools', 'call_mcp', 'web_search', 'fetch_document'])
          expect(names).not.toContain(unavailable)
      }
      if (noInstall && !privateLanguage) {
        expect(privateRequests).toHaveLength(2)
        expect(privateRequests[0]).toContain('baselineExpectation')
        expect(privateRequests[0]).toContain('value.test.mjs')
        expect(privateRequests[0]).not.toContain('preinstall')
        expect(privateRequests[1]).toContain('Baseline behavior disagrees')
        expect(privateRequests[1]).toContain('preinstall')
      }
      if (privateLanguage) {
        expect(privateRequests).toHaveLength(1)
        expect(privateRequests[0]).toContain(privateLanguage)
        expect(privateRequests[0]).toContain('baselineExpectation')
        expect(privateRequests[0]).not.toContain('async Node')
      }
      expect(review.revision?.digest).toMatch(/^[a-f0-9]{64}$/u)
      const dbPath = join(home, 'runs', initial.id, 'studio.sqlite')
      const previous = await stat(dbPath)
      const lock = new DatabaseSync(join(home, 'runs', initial.id, 'writer.sqlite'))
      lock.exec('BEGIN EXCLUSIVE')
      const restored = await cli(
        'status',
        '--run',
        initial.id,
        '--diff',
        item.file,
        '--revision',
        review.revision!.digest,
      ).finally(() => lock.close())
      expect((await stat(dbPath)).ino).toBe(previous.ino)
      expect(restored.detail?.text).toContain(item.end.trim())
      await expect(
        cli('status', '--run', initial.id, '--diff', item.file, '--revision', '0'.repeat(64)),
      ).rejects.toThrow()
      expect(restored.version).toBe(review.version)
      expect(JSON.stringify(restored)).not.toContain('local-test-secret-never-log')
      expect(fetches).toHaveLength(generated ? 6 : 5)
      const approve = (v: number, hash: string) =>
        cli('approve', '--run', initial.id, '--version', String(v), '--revision', hash)
      await expect(approve(initial.version, review.revision!.digest)).rejects.toThrow()
      await expect(approve(review.version, '0'.repeat(64))).rejects.toThrow()
      expect(await readFile(join(restored.workspace, item.file), 'utf8')).toBe(item.start)
      let version = review.version
      if (image) {
        expect(restored.comparisonOffer).toMatchObject({ image, paths: ['added.test.mjs'] })
        const result = await cli(
          'compare',
          '--run',
          initial.id,
          '--version',
          String(version),
          '--revision',
          review.revision!.digest,
        )
        expect(result.testComparison).toMatchObject({
          status: 'changed',
          revisionDigest: review.revision!.digest,
          tests: 1,
          failedBefore: 1,
          failedAfter: 0,
          attempts: 1,
        })
        expect(result.status).toBe('review')
        expect(fetches).toHaveLength(5)
        version = result.version
      } else if (item.language === 'node') {
        expect(review.reviewOffer?.maxCostUsd).toBe(0)
        const peer = await cli(
          'review',
          '--run',
          initial.id,
          '--version',
          String(version),
          '--revision',
          review.revision!.digest,
        )
        expect(peer.peerReview?.verdict).toBe('ready')
        version = peer.version
      }
      const exportPatch = (v: number, hash = review.revision!.digest) =>
        call(['patch', '--run', initial.id, '--version', String(v), '--revision', hash]) as Promise<{
          patch: string
          digest: string
          base: string
          files: number
          revision: string
        }>
      if (item.language === 'node') await expect(exportPatch(version)).rejects.toThrow()
      if (item.language === 'node' && !image) {
        // Exhaust the saved time allowance between the read-only peer review
        // and approval. Every following operation starts a fresh CLI runtime.
        const before = fetches.length
        const { createLocalStore } = await import('../electron/local-store')
        const { mutateNativeCodingSession } = await import('../electron/native-coding-session')
        const store = await createLocalStore({ dbPath })
        try {
          await mutateNativeCodingSession(store, 'native-' + review.codingRunId, (root) => {
            root.limits.maxActiveMilliseconds = 1
          })
        } finally {
          store.close()
        }
        const limited = await cli('status', '--run', initial.id)
        const held = await approve(limited.version, review.revision!.digest)
        expect(held).toMatchObject({
          status: 'paused',
          pauseReason: 'task_limit',
          development: { next: expect.any(String), changedFiles: 1 },
        })
        expect(await cli('status', '--run', initial.id)).toMatchObject({ development: { changedFiles: 1 } })
        const extend = (v: number) =>
          cli('extend', '--run', initial.id, '--version', String(v), '--max-active-ms', '3600000')
        await expect(extend(limited.version)).rejects.toThrow()
        const allowed = await extend(held.version)
        expect(allowed).toMatchObject({
          status: 'paused',
          limits: { maxActiveMilliseconds: 3600000 },
          maxCalls: 10,
          maxUsd: 0,
        })
        const next = await cli('resume', '--run', initial.id, '--version', String(allowed.version))
        expect(next).toMatchObject({ status: 'review', revision: { digest: review.revision!.digest } })
        expect(await readFile(join(next.workspace, item.file), 'utf8')).toBe(item.start)
        expect(fetches).toHaveLength(before)
        version = next.version
      }
      const final = await approve(version, review.revision!.digest)
      expect(final.status, JSON.stringify(final)).toBe('completed')
      expect(final.delivery).toMatchObject({ status: 'technical_completed', publicTest: { status: 'passed' } })
      expect(final.independentVerification?.lastResult).toBe('passed')
      expect(await readFile(join(final.workspace, item.file), 'utf8')).toBe(item.end)
      if (generated) expect(await readFile(join(final.workspace, generated.path), 'utf8')).toBe(generated.content)
      if (item.language === 'node') {
        await expect(exportPatch(version)).rejects.toThrow()
        await expect(exportPatch(final.version, 'd'.repeat(64))).rejects.toThrow()
        const ledgerPath = join(home, 'runs', initial.id, 'calls.sqlite')
        await rename(ledgerPath, ledgerPath + '.saved')
        const calls = fetches.length
        await expect(cli('resume', '--run', initial.id, '--version', String(final.version))).rejects.toThrow()
        await expect(exportPatch(final.version)).rejects.toThrow()
        await expect(stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(fetches).toHaveLength(calls)
        await rename(ledgerPath + '.saved', ledgerPath)
        // An earlier but structurally valid copy from the same run must not
        // erase dispatches recorded by Studio, even for read-only commands.
        await cp(ledgerPath, ledgerPath + '.saved')
        const stale = new DatabaseSync(ledgerPath)
        try {
          expect(stale.prepare('DELETE FROM attempts').run().changes).toBeGreaterThan(0)
        } finally {
          stale.close()
        }
        await expect(cli('status', '--run', initial.id)).rejects.toThrow()
        await expect(exportPatch(final.version)).rejects.toThrow()
        await expect(cli('resume', '--run', initial.id, '--version', String(final.version))).rejects.toThrow()
        expect(fetches).toHaveLength(calls)
        await rename(ledgerPath + '.saved', ledgerPath)
        const ready = await exportPatch(final.version)
        expect(ready.base).toBe((await git('rev-parse', 'HEAD')).stdout.trim())
        expect(ready.revision).toBe(review.revision!.digest)
        expect(ready.digest).toBe(codingDigest(await readFile(ready.patch)))
        expect((await stat(ready.patch)).mode & 0o777).toBe(0o600)
        await git('apply', '--check', ready.patch)
        expect((await git('status', '--porcelain')).stdout).toBe('')
        expect(await exportPatch(final.version)).toEqual(ready)
        await writeFile(ready.patch, 'unrelated local note')
        await expect(exportPatch(final.version)).rejects.toThrow()
        expect(await readFile(ready.patch, 'utf8')).toBe('unrelated local note')
        await rm(ready.patch)
        await writeFile(join(final.workspace, item.file), 'post-review edit')
        await expect(exportPatch(final.version)).rejects.toThrow()
        await expect(stat(ready.patch)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(await readFile(join(repo, item.file), 'utf8')).toBe(item.start)
      expect((await git('status', '--porcelain')).stdout).toBe('')
    } finally {
      server.closeAllConnections()
      server.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000,
)

it('rejects accidental transmission, unsafe scope and guessed approvals before running Git', async () => {
  for (const extra of [
    ['--image', 'node:latest'],
    ['--endpoint', 'https://remote.invalid/v1'],
    ['--endpoint', 'http://127.0.0.1@remote.invalid:77/'],
    ['--endpoint', 'http://localhost:8888/'],
    ['--token', 'unused'],
    ['--provider', 'deepseek'],
    ['--max-calls', '1e3'],
    ['--squad', 's', '--agent', 'a'],
  ]) {
    await expect(
      runCli(['run', '--repo', '.', '--task', 'task', '--test', 'node --test', '--model', 'local', ...extra], {}),
    ).rejects.toThrow()
  }
  await expect(runCli(['approve', '--run', '../elsewhere'], {})).rejects.toThrow()
})

// This also runs against a copy of the built package outside the monorepo.
// A child asks for clarification in one process. The next process must use the
// stored role snapshot even after the local skill catalogue has changed.
it.skipIf(process.platform !== 'darwin')(
  'resumes a Squad child, merges a real regression and requires a current read-only verification',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'squad-cli-'))
    const repo = join(root, 'project'),
      home = join(root, 'cli'),
      bundle = join(root, 'standalone')
    const git = (...args: string[]) => run('git', args, { cwd: repo })
    const start = 'export const value = 1\n',
      end = 'export const value = 2\n',
      paths = ['issue.test.mjs']
    const body =
      "import { value } from './value.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('returns 2 for a fresh consumer', () => assert.equal(value, 2))\n"
    const request = { title: 'Check value', prompt: 'Inspect value.mjs', maxTokens: 350000, maxCostUsd: 0 }
    const actions: string[] = [],
      leaks: string[] = []
    const server = createServer(async (req, res) => {
      let wire = ''
      for await (const part of req) wire += String(part)
      const input = JSON.parse(wire)
      const privatePlan = input.tools.some(
        (t: { function: { name: string } }) => t.function.name === 'submit_independent_checks',
      )
      const role = privatePlan
        ? 'private'
        : wire.includes('CHECK-ONLY')
          ? 'verifier'
          : wire.includes('WRITE-ONLY')
            ? 'writer'
            : wire.includes('LEAD-ONLY')
              ? 'lead'
              : 'unknown'
      const results = input.messages
        .filter((m: { role: string }) => m.role === 'tool')
        .map((m: { content: string }) => JSON.parse(m.content))
      const present = actions.filter((action) => action.startsWith(role + ':')).length
      if (role === 'lead' && (!wire.includes('maxCostUsd=0') || !wire.includes('maxTokens')))
        leaks.push('missing local budget guidance')
      if (
        wire.includes('NEW-INSTRUCTIONS') ||
        wire.includes('CLI-ORIGINAL-SKILL') !== (role === 'writer') ||
        wire.includes('LEAD-ONLY') !== (role === 'lead')
      )
        leaks.push(role)
      function reply(name: string, args: unknown) {
        actions.push(role + ':' + name)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'response',
            model: input.model,
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      type: 'function',
                      id: 'call-' + actions.length,
                      function: { name, arguments: JSON.stringify(args) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
        )
      }
      if (privatePlan)
        return reply('submit_independent_checks', {
          checks: [
            {
              criterionId: 'objective',
              baselineExpectation: 'fail',
              body: "const fs=await import('node:fs/promises');check((await fs.readFile('value.mjs','utf8')).includes('2'));",
            },
          ],
        })
      if (role === 'writer') {
        if (present === 0) return reply('request_user_input', { text: 'What value must the test require?' })
        if (present === 1) return reply('write_file', { path: paths[0], expectedHash: '', content: body })
        return reply('propose_changeset', { summary: 'Cover new behavior' })
      }
      if (role === 'verifier') {
        if (present === 0) return reply('read_file', { path: 'value.mjs' })
        return reply('report_findings', { summary: 'The new value is 2.', sources: ['value.mjs'] })
      }
      switch (present) {
        case 0:
          return reply('read_file', { path: 'value.mjs' })
        case 1:
          return reply('write_file', { path: 'value.mjs', expectedHash: codingDigest(start), content: end })
        case 2:
          return reply('delegate_task', { ...request, role: 'test_author', paths, mode: 'isolated_coding' })
        case 3:
          return reply('await_task', { codingRunId: results[2]?.codingRunId })
        case 4:
          if (!results[3]?.revision) return reply('await_task', { codingRunId: results[2]?.codingRunId })
      }
      const writer = results[2]
      const revision = results.find((r: { revision?: { id: string } }) => r.revision?.id)?.revision
      const verifier = results.find((r: { baseDigest?: unknown }) => r.baseDigest && r !== writer)
      if (!actions.includes('lead:merge_task'))
        return reply('merge_task', {
          codingRunId: writer?.codingRunId,
          childChangeSetId: revision?.id,
          expectedParentRevision: writer?.baseDigest,
        })
      if (!actions.includes('lead:delegate_task') || !verifier)
        return reply('delegate_task', { ...request, role: 'verifier', paths: [], mode: 'read_only' })
      if (actions.at(-1) === 'lead:delegate_task' || !results.slice(results.indexOf(verifier) + 1).length)
        return reply('await_task', { codingRunId: verifier?.codingRunId })
      if (!actions.includes('lead:run_test_plan')) return reply('run_test_plan', { waitMs: 10000 })
      return reply('propose_changeset', { summary: 'Set value to 2 and cover the regression' })
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1'
      await mkdir(repo)
      await writeFile(join(repo, 'value.mjs'), start)
      await writeFile(
        join(repo, 'value.test.mjs'),
        "import {value} from './value.mjs'\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('positive',()=>assert.ok(value>0))\n",
      )
      await git('init', '-b', 'main')
      await git('add', '.')
      await git('-c', 'user.name=CLI', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'start')
      const detached = process.env.DEVFLOW_TEST_BUILT_CLI === '1'
      if (detached) await cp(join(import.meta.dirname, '../dist-cli'), bundle, { recursive: true })
      const env = { DEVFLOW_HOME: home, DEVFLOW_LOCAL_TOKEN: 'local-test-secret-never-log' }
      type Result = {
        digest?: string
        id: string
        status: string
        version: number
        selection?: { digest: string }
        question?: { id: string }
        children: Array<{ id: string; state: string; status: string }>
        pauseReason?: string
        workspace: string
        revision?: {
          digest: string
          regression?: { runner: string; controls: number; newTests: number; failedBefore: number; runs: number }
        }
        delivery?: { status: string }
      }
      const cli = async (...args: string[]): Promise<Result> => {
        if (!detached) return (await runCli(args, env)) as Result
        const { stdout } = await run(process.execPath, [join(bundle, 'devflow.mjs'), '--json', ...args], {
          cwd: root,
          env: { ...env, PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
          timeout: 25000,
        })
        return JSON.parse(stdout)
      }
      async function put(kind: string, entry: unknown, expected?: string) {
        const src = join(root, 'input')
        await writeFile(src, typeof entry === 'string' ? entry : JSON.stringify(entry))
        return cli(kind, 'put', '--file', src, ...(expected ? ['--expect', expected] : []))
      }
      const header = '---\nname: repro\ndescription: Add a regression\n---\n'
      const skill = await put('skill', header + 'CLI-ORIGINAL-SKILL')
      await put('agent', { name: 'lead', role: 'lead', instructions: 'LEAD-ONLY', skills: [] })
      await put('agent', { name: 'writer', role: 'test_author', instructions: 'WRITE-ONLY', skills: ['repro'] })
      await put('agent', { name: 'check', role: 'verifier', instructions: 'CHECK-ONLY', skills: [] })
      await put('squad', {
        name: 'pair',
        lead: 'lead',
        members: [
          { agent: 'writer', paths, required: true },
          { agent: 'check', paths: [], required: true },
        ],
      })
      const waiting = await cli(
        'run',
        '--repo',
        repo,
        '--task',
        'Update the exported value to 2 and add a regression.',
        '--language',
        'node',
        '--model',
        'local-fixture',
        '--endpoint',
        endpoint,
        '--squad',
        'pair',
        '--execute',
        '--no-install',
        '--include-new-tests',
        '--verify-regression',
        '--max-calls',
        '24',
      )
      const brief = (r: Result) => JSON.stringify({ actions, reason: r.pauseReason, children: r.children })
      expect(waiting.status, brief(waiting)).toBe('waiting_task')
      const child = waiting.children[0]!.id
      const target = ['--run', waiting.id, '--child', child]
      const question = await cli('status', ...target)
      expect(question.status, brief(question)).toBe('waiting_input')
      expect(skill.digest).toMatch(/^[a-f0-9]{64}$/u)
      await put('skill', header + 'NEW-INSTRUCTIONS', skill.digest!)
      const answer = await cli(
        'reply',
        ...target,
        '--version',
        String(question.version),
        '--question',
        question.question!.id,
        '--text',
        'A fresh consumer must observe 2.',
      )
      expect(answer.selection?.digest).toBe(waiting.selection?.digest)
      const review = await cli('status', '--run', waiting.id)
      expect(review.status, brief(review)).toBe('review')
      expect(review.revision?.regression).toMatchObject({
        runner: 'node',
        controls: 1,
        newTests: 1,
        failedBefore: 1,
        runs: 4,
      })
      expect(leaks).toEqual([])
      expect(review.children.map((c) => c.state)).toEqual(['included', 'included'])
      const approved = await cli(
        'approve',
        '--run',
        waiting.id,
        '--version',
        String(review.version),
        '--revision',
        review.revision!.digest,
      )
      expect(approved.status, brief(approved)).toBe('completed')
      expect(approved.delivery?.status).toBe('technical_completed')
      expect(await readFile(join(approved.workspace, paths[0]!), 'utf8')).toBe(body)
      expect(await readFile(join(approved.workspace, 'value.mjs'), 'utf8')).toBe(end)
      expect((await git('status', '--porcelain')).stdout).toBe('')
    } finally {
      server.closeAllConnections()
      server.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  80000,
)

it.runIf(process.env.DEVFLOW_TEST_BUILT_CLI === '1')(
  'runs the detached executable directly and verifies every bundled byte against its manifest',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'devflow-detached-'))
    const standalone = join(folder, 'portable')
    try {
      await cp(join(import.meta.dirname, '../dist-cli'), standalone, { recursive: true })
      const { stdout } = await promisify(execFile)(join(standalone, 'devflow.mjs'), ['--help'], {
        cwd: folder,
        env: { PATH: process.env.PATH, HOME: folder },
      })
      expect(JSON.parse(stdout).help[0]).toContain('devflow run')
      const quickstart = await readFile(join(standalone, 'README.md'), 'utf8')
      expect(quickstart).toContain('shasum -a 256 -c SHA256SUMS')
      expect(quickstart).toContain('DEVFLOW_HOME')
      expect(quickstart).toContain('waiting_permission')
      for (const word of [
        '--allow-remote',
        '--max-usd',
        '--include-new-tests',
        '--verify-regression',
        '--json',
        'DEVFLOW_HOME',
        'waiting_permission',
        'reconciling',
      ])
        expect(stdout).toContain(word)
      const invalid = async (argv: string[]) => {
        try {
          await promisify(execFile)(join(standalone, 'devflow.mjs'), ['--json', ...argv], {
            cwd: folder,
            env: { PATH: process.env.PATH, HOME: folder },
          })
        } catch (error) {
          const result = error as { code: number; stderr: string; stdout: string }
          expect(result.code).toBe(1)
          expect(result.stdout).toBe('')
          expect(result.stderr).not.toContain('SENSITIVE_VALUE')
          return JSON.parse(result.stderr).error
        }
        throw Error('Expected a rejected invocation')
      }
      expect(
        await invalid([
          'run',
          '--model',
          'demo',
          '--endpoint',
          'http://127.0.0.1:3333/v1',
          '--task',
          'SENSITIVE_VALUE',
        ]),
      ).toMatch(/--test.*--language/)
      expect(await invalid(['run', '--model', 'demo', '--endpoint', 'http://SENSITIVE_VALUE/v1'])).toMatch(
        /127\.0\.0\.1/,
      )
      expect(await invalid(['run', '--incorrect', 'SENSITIVE_VALUE'])).toMatch(/option/i)
      expect(await invalid(['run', '--provider', 'deepseek', '--model', 'deepseek-flash'])).toMatch(
        /--allow-remote/,
      )
      expect(await invalid(['run', '--model', 'demo', '--model', 'SENSITIVE_VALUE'])).toMatch(/Duplicate/)
      expect(await invalid(['list', '--SENSITIVE_VALUE'])).toMatch(/option/i)
      const { readdir } = await import('node:fs/promises')
      const files = await readdir(standalone, { recursive: true, withFileTypes: true })
      const manifest = (await readFile(join(standalone, 'SHA256SUMS'), 'utf8')).trimEnd().split('\n')
      const expected = await Promise.all(
        files
          .filter((f) => f.isFile() && f.name !== 'SHA256SUMS')
          .map(async (file) => {
            const full = join(file.parentPath, file.name)
            return codingDigest(await readFile(full)) + '  ' + full.slice(standalone.length + 1)
          }),
      )
      expect(manifest.sort()).toEqual(expected.sort())
      expect(files.filter((f) => f.isSymbolicLink())).toHaveLength(0)

      // Neither the boot script nor the worker may rely on ancestor node_modules.
      const { Worker } = await import('node:worker_threads')
      const standard = await readFile(join(standalone, 'typescript-es2022.d.ts'), 'utf8')
      async function preview(input: { source: string; baseline?: string; preserveShape?: boolean }) {
        const worker = new Worker(join(standalone, 'type-preview-worker.mjs'), {
          workerData: { ...input, standard },
          execArgv: [],
          env: {},
        })
        try {
          const [result] = await once(worker, 'message')
          return result
        } finally {
          await worker.terminate()
        }
      }
      expect(await preview({ source: 'export function count(xs: string[]) {return xs[0].length}' })).toEqual([
        { code: 2532, line: 1, column: 45 },
      ])
      expect(await preview({
        source: 'export function order() { return { cost: 1 } }',
        baseline: 'export function order() { return { item: { cost: 1 } } }',
        preserveShape: true,
      })).toEqual({ line: 1, column: 34, added: 1, removed: 1 })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
  20000,
)
