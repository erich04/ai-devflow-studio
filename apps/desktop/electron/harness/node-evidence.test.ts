// @vitest-environment node
import { expect, it } from 'vitest'
import { nodeEvidencePaths } from './node-evidence'
import { codingDigest } from '../coding-candidate-workspace'

const files = {
  'app/read.test.mjs':
    "import {test} from 'node:test'\nimport {parse} from './read.ts'\ntest('parses',()=>parse())",
  'app/read.ts': "export {parse} from '../lib/parse.ts'",
  'lib/parse.ts': "import {flag} from './more.ts'\nexport function parse(){return flag}",
  'lib/more.ts': "import './parse.ts'\nexport const flag=true",
  'src/parse.ts': "throw Error('Unrelated')",
  'package.json': '{"type":"module"}',
  'private.env': 'PRIVATE',
}
async function evidence(
  changes: Record<string, string> = {},
  objective = 'Fix lib/parse.ts',
  command = 'node --test app/read.test.mjs',
) {
  const bytes = new Map<string, Buffer>()
  const reached: string[] = []
  const entries = Object.entries({ ...files, ...changes }).map(([path, content]) => {
    const hash = codingDigest(content)
    bytes.set(hash, Buffer.from(content))
    return { path, hash, size: Buffer.byteLength(content), mode: 0o644 }
  })
  const load = async (hash: string) => {
    reached.push(entries.find((entry) => entry.hash === hash)!.path)
    return bytes.get(hash)!
  }
  const picked = await nodeEvidencePaths(command, objective, entries, load)
  return { reached, picked }
}

it('uses the public suite and closed local imports for a named module, including cyclic re-exports', async () => {
  const names = ['app/read.test.mjs', 'app/read.ts', 'lib/parse.ts', 'lib/more.ts']
  expect(await evidence()).toEqual({ picked: names, reached: names })
  expect((await evidence({}, '修复 `lib/parse.ts` 并增加测试')).picked).toEqual(names)
})

it('keeps broad ranking on ambiguity, metadata, another component or non-static inputs', async () => {
  for (const objective of [
    'Fix a parser',
    'Fix src/parse.ts',
    'Fix app/read.ts and src/parse.ts',
    'Edit lib/parse.ts and package.json',
    'Filter lib/parse.tsx',
  ])
    expect((await evidence({}, objective)).picked).toBeUndefined()
  for (const file of [
    "import './missing.ts'",
    "import {x} from 'other'",
    'import(specifier)',
    'require(name)',
    "import '../.ssh/private.ts'",
    "import './payload.json'",
    '中文'.repeat(20000),
    'a\0b',
  ]) {
    const result = await evidence({ 'lib/parse.ts': file, '.ssh/private.ts': 'SECRET', 'lib/payload.json': '[]' })
    expect(result.picked).toBeUndefined()
    expect(result.reached).not.toContain('.ssh/private.ts')
  }
  for (const command of [
    'node --test *.mjs',
    'node --test app/read.test.mjs app/absent.test.mjs',
    'vitest run app/read.test.mjs',
  ])
    expect((await evidence({}, 'Fix lib/parse.ts', command)).picked).toBeUndefined()
})

it('never drops a later named criterion or follows an oversized import graph', async () => {
  expect((await evidence({}, 'Fix app/read.ts ' + '.'.repeat(2400) + ' and src/parse.ts')).picked).toBeUndefined()
  const graph = Object.fromEntries(
    Array.from({ length: 18 }, (_, i) => ['lib/f' + i + '.ts', 'export const n=' + i]),
  )
  expect(
    (
      await evidence({
        ...graph,
        'lib/parse.ts': Object.keys(graph)
          .map((p) => "import './" + p.slice(4) + "'")
          .join('\n'),
      })
    ).picked,
  ).toBeUndefined()
})
