// @vitest-environment node
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { it, expect, vi } from 'vitest'
import { suite } from './suite.mjs'

vi.mock('./mac-host.mjs', () => ({ privateEnvironment: () => ({}), macPolicy: async () => () => '' }))
vi.mock('./workspace.mjs', () => ({
  materialize: async ({ destination }: { destination: string }) => mkdir(destination),
  safeJson: vi.fn(),
}))
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  spawn: (_name: string, args: string[], { cwd }: { cwd: string }) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const check = args.at(-1) === 'typecheck'
    setTimeout(
      () => {
        const alive = existsSync(cwd)
        child.stdout.end()
        child.stderr.end()
        child.emit('close', alive ? 0 : 9, null)
      },
      check ? 75 : 0,
    )
    return child
  },
}))
it('keeps the isolated repository available through the end of typecheck, then cleans the sandbox', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'control-lifecycle-'))
  try {
    const result = await suite({ directory, study: directory }, 'types', { typecheck: true })
    expect(result).toMatchObject({ code: 0, timedOut: false })
    expect(existsSync(join(directory, 'sandbox-types'))).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
