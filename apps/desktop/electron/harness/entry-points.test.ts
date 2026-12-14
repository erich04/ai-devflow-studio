// @vitest-environment node
import { it, expect } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { publicEntryPoints } from './entry-points'

function workspace(files: Record<string, string>) {
  const entries = Object.entries(files).map(([path, body]) => ({
    path,
    mode: 0o644,
    size: Buffer.byteLength(body),
    hash: codingDigest(body),
  }))
  const reads: string[] = []
  return {
    reads,
    files: entries,
    async blob(hash: string) {
      const path = entries.find((e) => e.hash === hash)!.path
      reads.push(path)
      return Buffer.from(files[path]!)
    },
  }
}
const command = 'corepack pnpm exec vitest run src/order.test.ts'
const data = {
  'src/order.test.ts': `import {helper} from './setup'
 import type {Order} from '../types'
 import {check} from './internal'
 import {cancel as revoke,save} from './orders.js'
 import {unsafe} from '../../outside'
 // import {ignore} from './comment'
 it('allows cancellation',()=>{expect(revoke()).toBe(true)})`,
  'src/orders.ts':
    '// copied private body NEVER_EMIT\nexport const save=()=>1\nexport function cancel(){return false}',
  'types.ts': 'export type Order=string',
  'src/setup.ts': 'export function helper(){}',
  'src/internal.ts': 'export function check(){}',
  'src/comment.ts': 'export const ignore=true',
  'outside.ts': 'export const unsafe=true',
}
const allow = (path: string) => {
  if (path === 'src/internal.ts') throw Error('Excluded')
}
it('finds verified import and declaration lines first without exposing a copied source, exclusions or a type-only edge', async () => {
  const fs = workspace(data)
  const value = await publicEntryPoints(
    fs,
    allow,
    command,
    'Make cancel work on saved orders.',
    new AbortController().signal,
  )
  expect(value?.links[0]).toEqual({
    test: 'src/order.test.ts',
    importLine: 4,
    path: 'src/orders.ts',
    symbol: 'cancel',
    line: 3,
  })
  expect(JSON.stringify(value)).not.toMatch(/NEVER_EMIT|check|internal|types|outside|comment/)
  expect(fs.reads).not.toContain('src/internal.ts')
  expect(fs.reads).not.toContain('types.ts')
})
it('skips nonliteral commands, invalid imports and blocked suites, never running repository code', async () => {
  const fs = workspace(data),
    signal = new AbortController().signal
  for (const text of [
    'npm test',
    command + ' --watch',
    command + '; echo hello',
    command.replace('src', '../src'),
  ]) {
    expect(await publicEntryPoints(fs, allow, text, 'check', signal)).toBeUndefined()
  }
  expect(
    await publicEntryPoints(
      fs,
      () => {
        throw Error('excluded')
      },
      command,
      'check',
      signal,
    ),
  ).toBeUndefined()
  expect(fs.reads).toHaveLength(0)
  const missing = workspace({
    'src/order.test.ts': "import {ghost} from './orders'",
    'src/orders.ts': 'export const active=true',
  })
  expect(await publicEntryPoints(missing, allow, command, 'ghost', signal)).toBeUndefined()
})
