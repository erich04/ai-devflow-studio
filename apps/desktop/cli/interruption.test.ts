// @vitest-environment node
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { interruptReservation } from './interrupt-fixture'

const run = promisify(execFile)
const built = process.env.DEVFLOW_TEST_BUILT_CLI === '1' && process.platform === 'darwin'

it.runIf(built).each(['SIGINT', 'SIGTERM', 'SIGKILL', 'before reservation', 'after reservation'] as const)(
  'recovers without replay or lost reservations on interruption (%s)',
  async (signal) => {
    const base = await mkdtemp(join(tmpdir(), 'devflow-interrupt-'))
    const repo = join(base, 'repo'),
      bundle = join(base, 'standalone')
    const cfg = {
      env: { DEVFLOW_HOME: join(base, 'state'), PATH: process.env.PATH, HOME: base, TMPDIR: process.env.TMPDIR },
      cwd: base,
      timeout: 20_000,
    }
    let inject: string[] = []
    function cli(...args: string[]) {
      const processRun = run(process.execPath, [...inject, join(bundle, 'devflow.mjs'), '--json', ...args], cfg)
      return {
        child: processRun.child,
        result: processRun.then(
          ({ stdout }) => ({ code: 0, signal: null, stdout }),
          (error: { code: number | null; signal: NodeJS.Signals | null; stdout: string }) => error,
        ),
      }
    }
    const early = signal === 'before reservation' || signal === 'after reservation'
    // Cover the acceptance worker (call 1) and root implementer (call 2).
    const interruptAt = signal === 'SIGTERM' || signal === 'after reservation' ? 2 : 1
    const dispatchedRoles: string[] = []
    let markSent!: () => void
    const dispatched = new Promise<void>((resolve) => {
      markSent = resolve
    })
    const server = createServer(async (req, res) => {
      let wire = ''
      for await (const chunk of req) wire += String(chunk)
      const planning = JSON.parse(wire).tools.some(
        (t: { function: { name: string } }) => t.function.name === 'submit_independent_checks',
      )
      dispatchedRoles.push(planning ? 'acceptance' : 'coding')
      if (!early && dispatchedRoles.length === interruptAt) {
        markSent()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'new-attempt',
          model: 'local-loopback',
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
                    id: 'turn-' + dispatchedRoles.length,
                    type: 'function',
                    function: planning
                      ? {
                          name: 'submit_independent_checks',
                          arguments: JSON.stringify({
                            checks: [
                              {
                                criterionId: 'objective',
                                baselineExpectation: 'fail',
                                body: "const {count}=await import('./count.mjs');check(count()===2)",
                              },
                            ],
                          }),
                        }
                      : {
                          name: 'report_blocked',
                          arguments: JSON.stringify({ reason: 'End of interrupted-request fixture' }),
                        },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      )
    })
    try {
      await cp(join(import.meta.dirname, '../dist-cli'), bundle, { recursive: true })
      await mkdir(repo)
      const git = (...args: string[]) => run('git', args, { cwd: repo })
      await git('init', '-b', 'main')
      await writeFile(join(repo, 'count.mjs'), 'export const count = () => 1\n')
      await writeFile(
        join(repo, 'count.test.mjs'),
        "import {count} from './count.mjs'\nimport assert from 'node:assert/strict'\nassert.equal(count(),1)\n",
      )
      await git('add', '.')
      await git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-m', 'Control')
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('No local endpoint')
      const boot = await cli(
        'run',
        '--repo',
        repo,
        '--task',
        'Return two from count. Include a separate test and run all saved tests.',
        '--model',
        'local-loopback',
        '--endpoint',
        'http://127.0.0.1:' + address.port + '/v1',
        '--no-install',
        '--max-calls',
        '3',
        '--language',
        'node',
      ).result
      expect(boot.code).toBe(0)
      const { id, version } = JSON.parse(boot.stdout)
      const command = (verb: string, v: number, ...args: string[]) =>
        cli(verb, '--run', id, '--version', String(v), ...args)
      const status = async () => JSON.parse((await cli('status', '--run', id).result).stdout)
      if (early) inject = await interruptReservation(base, interruptAt, signal === 'after reservation')
      const pending = command('authorize', version, '--include-new-tests')
      inject = []
      if (!early) {
        try {
          await Promise.race([
            dispatched,
            pending.result.then(() => {
              throw new Error('Authorizer stopped before dispatch')
            }),
          ])
          const running = await status()
          expect(running.status).toBe('running')
          expect((await command('recover', running.version).result).code).toBe(1)
        } finally {
          pending.child.kill(signal)
        }
      }
      const exit = await pending.result
      const hard = signal === 'SIGKILL' || early
      if (hard) expect(exit.signal).toBe('SIGKILL')
      else expect(exit.code).toBe(130)
      const before = await status()
      const unknown = {
        status: 'reconciling',
        pauseReason: 'model_delivery_unknown',
        usage: {
          calls: signal === 'before reservation' ? 0 : interruptAt,
          reserved: hard && signal !== 'before reservation' ? 1 : 0,
        },
      }
      expect(before.usage).toMatchObject(unknown.usage)
      if (!hard) expect(before).toMatchObject(unknown)
      const restored = await command('recover', before.version).result
      expect(restored.code).toBe(2)
      expect(JSON.parse(restored.stdout)).toMatchObject(unknown)
      const saved = await status()
      expect(saved).toMatchObject(unknown)
      expect((await command('resume', saved.version).result).code).toBe(1)
      expect((await command('retry-unknown', version).result).code).toBe(1)
      expect(dispatchedRoles).toHaveLength(early ? interruptAt - 1 : interruptAt)
      const retried = await command('retry-unknown', (await status()).version).result
      expect(retried.code).toBe(0)
      expect(JSON.parse(retried.stdout)).toMatchObject({
        status: 'paused',
        pauseReason: 'End of interrupted-request fixture',
        usage: { calls: signal === 'before reservation' ? 2 : 3, reserved: signal === 'SIGKILL' ? 1 : 0 },
      })
      expect(dispatchedRoles).toEqual(
        early ? ['acceptance', 'coding'] : ['acceptance', interruptAt === 1 ? 'acceptance' : 'coding', 'coding'],
      )
      expect((await git('status', '--short')).stdout).toBe('')
      if (signal === 'after reservation') {
        // A restored ledger must still contain the request acknowledged as unsent.
        const db = new DatabaseSync(join(base, 'state', 'runs', id, 'calls.sqlite'))
        try {
          expect(
            db.prepare("DELETE FROM attempts WHERE json_extract(body,'$.state')='not_sent'").run().changes,
          ).toBe(1)
        } finally {
          db.close()
        }
        expect((await cli('status', '--run', id).result).code).toBe(1)
      }
    } finally {
      server.closeAllConnections()
      server.close()
      await rm(base, { recursive: true, force: true })
    }
  },
  45_000,
)
