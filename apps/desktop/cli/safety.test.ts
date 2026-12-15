// @vitest-environment node
import { mkdtemp, mkdir, symlink, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { runCli } from './commands'
import { serializeResult } from './output'
import { controls, mutation } from './options'
import type { CodingHarnessSnapshot } from '@ai-devflow/shared'

it('preserves JSON boundaries and redacts literal credentials in nested text, including quoted values', () => {
  const value = {
    id: 'task',
    revision: {
      digest: 'a'.repeat(64),
      preview: 'Authorization: Bearer example-value',
      nested: ['hello', 'secret"words', 'pass\\word'],
    },
    children: [{ authorization: 'value' }],
  }
  const line = serializeResult(value, {
    DEVFLOW_LOCAL_TOKEN: 'secret"words',
    DEVFLOW_DEEPSEEK_API_KEY: 'pass\\word',
  })
  const copy = JSON.parse(line)
  expect(copy.revision.digest).toBe(value.revision.digest)
  expect(copy.revision.nested).toEqual(['hello', '[redacted]', '[redacted]'])
  expect(copy.children[0].authorization).toMatch(/redacted/i)
  expect(line).not.toContain('example-value')
  expect(line.split('\n')).toHaveLength(1)
})

it('prevents a redirected home creating data in the source tree even before checking Git', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cli-root-'))
  try {
    const repo = join(root, 'repo'),
      alias = join(root, 'alias')
    await mkdir(repo)
    await symlink(repo, alias)
    await expect(
      runCli(
        [
          'run',
          '--repo',
          repo,
          '--task',
          'check',
          '--language',
          'node',
          '--model',
          'fixture',
          '--endpoint',
          'http://127.0.0.1:31337/v1',
        ],
        { DEVFLOW_HOME: join(alias, 'deep', 'storage') },
      ),
    ).rejects.toThrow(/Separate/)
    expect(await readdir(repo)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
it('can record a reason for a specific review decision, never guesses one or bypasses stale approval', () => {
  const state = {
    version: 5,
    objectiveVersion: 2,
    codingRunId: 'coding',
    revision: { digest: 'a'.repeat(64) },
  } as CodingHarnessSnapshot
  const base = ['--run', 'id', '--version', '5', '--revision', 'a'.repeat(64)]
  const set = controls('approve', [...base, '--review-override', 'Investigated manually'])
  expect(mutation('approve', set, state)).toMatchObject({
    type: 'approve',
    reviewOverride: 'Investigated manually',
  })
  expect(mutation('approve', controls('approve', base), state)).not.toHaveProperty('reviewOverride')
  expect(() => mutation('approve', { ...set, version: '4' }, state)).toThrow(/Stale/)
  expect(() => mutation('approve', { ...set, 'review-override': ' ' }, state)).toThrow()
  expect(() => controls('reject', [...base, '--review-override', 'ignore'])).toThrow()
})

it('extends only root time and step limits at the selected task version', () => {
  const state = {
    version: 3,
    codingRunId: 'coding',
    objectiveVersion: 1,
    status: 'paused',
    pauseReason: 'task_limit',
    limits: { maxSteps: 80, maxActiveMilliseconds: 3600000 },
  } as CodingHarnessSnapshot
  const base = ['--run', 'r', '--version', '3']
  const extend = (...args: string[]) => mutation('extend', controls('extend', [...base, ...args]), state)
  expect(extend('--max-active-ms', '5400000')).toMatchObject({
    type: 'extend_limits',
    codingRunId: 'coding',
    expectedVersion: 3,
    maxSteps: 80,
    maxActiveMilliseconds: 5400000,
  })
  expect(extend('--max-steps', '120')).toMatchObject({ maxSteps: 120, maxActiveMilliseconds: 3600000 })
  expect(extend('--max-active-ms', '86400000', '--max-steps', '10000')).toMatchObject({
    maxSteps: 10000,
    maxActiveMilliseconds: 86400000,
  })
  for (const args of [
    [],
    ['--max-active-ms', '86400001'],
    ['--max-active-ms', '3600000'],
    ['--max-steps', '10001'],
    ['--max-steps', '0100'],
    ['--max-steps', '78', '--max-active-ms', '5400000'],
    ['--child', 'child', '--max-steps', '90'],
    ['--max-usd', '2'],
    ['--max-calls', '10'],
  ])
    expect(() => extend(...args)).toThrow()
  const flags = controls('extend', [...base, '--max-steps', '120'])
  expect(() => mutation('extend', flags, { ...state, version: 4 })).toThrow(/Stale/)
  expect(() => mutation('extend', flags, { ...state, pauseReason: 'authorization_expired' })).toThrow()
  expect(() => mutation('extend', flags, { ...state, status: 'review' })).toThrow()
})
