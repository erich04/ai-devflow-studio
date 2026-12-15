// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { guardedFetch, screenRequest, restrictiveSource } from './outbound.mjs'

const key = ['synthetic', 'credential', 'only'].join('-')
const endpoint = 'https://api.deepseek.com/chat/completions'
const source = 'packages/shared/src/clarification.ts'
const request = (messages: unknown[]) => JSON.stringify({ model: 'deepseek-flash', messages, stream: true })
const invokeTool = (name: string, args: unknown, id = 'call1') => ({
  role: 'assistant',
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
const reply = (content: string, id = 'call1') => ({ role: 'tool', tool_call_id: id, content })
const body = (text: string) => request([invokeTool('read_file', { path: source }), reply(text)])
const sent = (name: string, args: Record<string, unknown>, content: string) => {
  const wire = request([invokeTool(name, args), reply(content)])
  return JSON.parse(screenRequest(wire, key, path).body).messages.at(-1).content
}
const options = (text: string) => ({
  method: 'POST',
  body: body(text.startsWith('{') ? text : JSON.stringify({ path: source, content: text })),
  headers: { authorization: 'Bearer ' + key, 'x-debug': 'do-not-forward' },
})
const path = '/private/tmp/study/observations/repo-01-old/worker'
function harness() {
  const log: unknown[] = []
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response('ok'))
  return {
    fetcher,
    log,
    invoke: guardedFetch({ directory: path, key, fetcher, record: (x: unknown) => log.push(x) }),
  }
}
describe('external comparison transport', () => {
  it('applies filtering to the final request and keeps only credential and content type in headers', async () => {
    const { fetcher, invoke, log } = harness()
    const payload = JSON.stringify({
      path: 'packages/shared/src/clarification.ts',
      content:
        'return x\nconst apiKey = "fake_credential_xxx";\nme@office.invalid\n/Users/private-person/proj/foo.js',
    })
    await invoke(endpoint, options(payload))
    const [url, init] = fetcher.mock.calls[0]!
    const sent = String(init.body)
    expect(url).toBe(endpoint)
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + key)
    expect(new Headers(init.headers).get('x-debug')).toBeNull()
    expect(JSON.parse(JSON.parse(sent).messages.at(-1).content).content).toContain('return x')
    expect(sent).not.toMatch(/fake_credential|office\.invalid|private-person/)
    expect(log).toHaveLength(1)
    expect(JSON.stringify(log)).not.toMatch(/office|credential|return x|private-person|clarification/)
  })
  it.each([
    'https://api.deepseek.com.invalid/chat/completions',
    'https://api.deepseek.com/chat/completions?upload=1',
    'http://api.deepseek.com/chat/completions',
    'https://api.deepseek.com/user/balance',
  ])('rejects unexpected destinations or operations %s', async (url) => {
    const { invoke, fetcher } = harness()
    await expect(invoke(url, options('sample'))).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each([
    key,
    '-----BEGIN PRIVATE KEY-----',
    'https://example.invalid/?access_token=private',
    'a'.repeat(700000),
  ])('refuses a sensitive or excessive request before transmission %#', async (text) => {
    const { invoke, fetcher } = harness()
    await expect(invoke(endpoint, options(text))).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('does not forward the contents of unrelated files or nested secret data', () => {
    const file = JSON.stringify({ path: 'configs/.env.local', content: 'unrelated private config' })
    const candidate = JSON.stringify({
      path: source,
      content: 'const token = "test_value_abc";\nconst ok = true;',
    })
    expect(screenRequest(body(file), key, path).body).not.toContain('unrelated private config')
    expect(screenRequest(body(candidate), key, path).body).not.toContain('test_value_abc')
    expect(restrictiveSource('packages/shared/src/reviews.ts')).toBe(false)
    for (const name of [
      '.env',
      'docs/acceptance.md',
      '../../files/keys.ts',
      'app/.config',
      'apps/desktop/src/../secrets.ts',
      'apps/api/src/user-db.json',
    ])
      expect(restrictiveSource(name)).toBe(true)
  })
  it('applies the same rules to messages, tool arguments and reasoning without changing names or test identifiers', () => {
    const m = {
      role: 'assistant',
      content: '',
      reasoning_content: 'person@sample.invalid',
      tool_calls: [
        {
          id: 'x1',
          type: 'function',
          function: {
            name: 'apply_patch',
            arguments: JSON.stringify({ before: 'hello', after: 'token = "omit-this-secret"' }),
          },
        },
      ],
    }
    const cleaned = screenRequest(JSON.stringify({ model: 'deepseek-flash', messages: [m] }), key, path).body
    expect(cleaned).toContain('apply_patch')
    expect(cleaned).not.toMatch(/sample\.invalid|omit-this-secret/)
    expect(JSON.parse(JSON.parse(cleaned).messages[0].tool_calls[0].function.arguments).before).toBe('hello')
  })
  it('blocks a failed audit, missing authentication or alternate body', async () => {
    const { invoke, fetcher } = harness()
    await expect(invoke(endpoint, { ...options('sample'), headers: {} })).rejects.toThrow()
    await expect(invoke(endpoint, { ...options('sample'), body: '{}' })).rejects.toThrow()
    const fail = guardedFetch({
      directory: path,
      key,
      fetcher,
      record: () => {
        throw Error('disk')
      },
    })
    await expect(fail(endpoint, options('sample'))).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
})

it('protects the OpenCode path and tool outputs and preserves permitted source lines', () => {
  const root = path + '/run/worktrees/test/'
  expect(
    sent(
      'grep',
      {},
      'Found 2 matches\n' +
        root +
        'packages/shared/src/a.ts:\n  Line 2: source\n' +
        root +
        'docs/notes.md:\n  Line 2: unrelated',
    ),
  ).toContain('Line 2: source')
  expect(sent('grep', {}, 'Found 1 matches\n' + root + 'docs/notes.md:\n  Line 2: unrelated')).not.toContain(
    'unrelated',
  )
  expect(sent('read', { filePath: root + 'docs/local.md' }, '<content>omit me</content>')).not.toContain('omit me')
  expect(sent('bash', { command: 'printenv' }, 'omit me')).not.toContain('omit me')
  expect(sent('bash', { command: 'rg token packages/shared/src/a.ts' }, 'token = "omit me"')).not.toContain(
    'omit me',
  )
  expect(
    sent('bash', { command: 'corepack pnpm exec vitest run apps/desktop/src/foo.test.ts' }, '2 tests failed'),
  ).toBe('2 tests failed')
})

describe('provenance of model-visible excerpts', () => {
  const denied = 'unrelated document text'
  const root = path + '/run/worktrees/compare/'
  it.each(['read_history', 'read_evidence', 'read_source', 'unrecognized'])(
    'withholds arbitrary pages returned by %s',
    (name) => {
      expect(sent(name, { id: 'other', offset: 99 }, JSON.stringify({ content: denied }))).not.toContain(denied)
    },
  )
  it('requires an unambiguous earlier assistant call even when the reply looks like a source', () => {
    const content = JSON.stringify({ path: source, content: denied })
    const good = invokeTool('read_file', { path: source })
    for (const invalid of [
      [reply(content)],
      [reply(content), good],
      [good, reply(content, 'x')],
      [good, good, reply(content)],
      [good, reply(content), reply(content)],
      [{ ...good, role: 'user' }, reply(content)],
    ])
      expect(screenRequest(request(invalid), key, path).body).not.toContain(denied)
  })
  it('projects a successful retry onto its allowed path and bounded runtime state', () => {
    const run = (path: string, fields: object = {}) =>
      sent(
        'retry_last_write',
        { path, expectedHash: 'r:' + 'a'.repeat(12), contentRef: 'w:' + 'b'.repeat(16) },
        JSON.stringify({
          changedPaths: [path],
          nextPatch: { content: denied },
          devflowRuntimeState: {
            development: { next: 'repair_implementation', failure: 'duplicate_implementation', detail: denied },
            plan: denied,
          },
          ...fields,
        }),
      )
    expect(JSON.parse(run(source))).toEqual({
      changedPaths: [source],
      devflowRuntimeState: { development: { next: 'repair_implementation', failure: 'duplicate_implementation' } },
    })
    expect(run('docs/notes.md')).not.toContain('changedPaths')
    for (const fields of [
      { changedPaths: [source, 'docs/notes.md'] },
      { changedPaths: ['packages/shared/src/other.ts'] },
      { error: denied },
      { executed: false },
      { denied: true },
    ]) {
      const out = run(source, fields)
      expect(out).not.toContain('changedPaths')
      expect(out).not.toContain(denied)
    }
  })
  it('keeps only source results bound to the requested file or a structured search match', () => {
    for (const name of ['read_file', 'read_ranges', 'inspect_diff']) {
      expect(
        sent(name, { path: source }, JSON.stringify({ path: 'apps/desktop/src/a.ts', content: denied })),
      ).not.toContain(denied)
      expect(sent(name, { path: source }, denied)).not.toContain(denied)
      expect(sent(name, {}, JSON.stringify({ content: denied }))).not.toContain(denied)
      expect(
        sent(name, { path: source }, JSON.stringify({ path: source, hash: 'a'.repeat(64), content: 'ok' })),
      ).toContain('ok')
    }
    const filtered = sent(
      'search_text',
      { query: 'target' },
      JSON.stringify({
        matches: [{ path: source, text: 'expected' }, { text: denied }, { path: 'docs/notes.md', text: denied }],
      }),
    )
    expect(filtered).toContain('expected')
    expect(filtered).not.toContain(denied)
    expect(sent('search_text', {}, 'persisted-output\n' + denied)).not.toContain(denied)
  })
  it('keeps public logs only when the receipt can be linked to a visible test launch', () => {
    const log = JSON.stringify({ receipt: { id: 'job1' }, output: 'visible diagnostic' })
    const pair = (id: string) => [invokeTool('read_command', { id }, 'next'), reply(log, 'next')]
    const test = [invokeTool('run_test_plan', {}), reply(JSON.stringify({ id: 'job1', status: 'running' }))]
    expect(screenRequest(request([...test, ...pair('job1')]), key, path).body).toContain('visible diagnostic')
    const custom = [
      invokeTool('run_command', { executable: 'cat', args: ['other'] }),
      reply(JSON.stringify({ id: 'job1' })),
    ]
    for (const messages of [pair('job1'), [...test, ...pair('job2')], [...custom, ...pair('job1')]]) {
      expect(screenRequest(request(messages), key, path).body).not.toContain('visible diagnostic')
    }
  })
  it('claims no unknown OpenCode output as a source read or matched line', () => {
    for (const filePath of [
      'docs/a.md',
      root + 'docs/' + source,
      root + '../' + source,
      root + 'packages/shared/src/configs/prod.ts',
      root + 'apps/desktop/src/settings.local.ts',
    ]) {
      expect(sent('read', { filePath }, denied)).not.toContain(denied)
      expect(sent('read', { filePath }, '<content>' + denied + '</content>')).not.toContain(denied)
    }
    expect(sent('read', { filePath: root + source }, denied)).not.toContain(denied)
    expect(
      sent(
        'read',
        { filePath: root + source },
        '<path>' + root + 'docs/other.md</path>\n<content>' + denied + '</content>',
      ),
    ).not.toContain(denied)
    expect(
      sent('read', { filePath: root + source }, '<path>' + root + source + '</path>\n<content>ok</content>'),
    ).toContain('ok')
    expect(sent('grep', {}, denied)).not.toContain(denied)
    expect(
      sent('grep', {}, 'Found 1 matches\n' + root + source + ':\n  Line 2: allowed\n' + denied),
    ).not.toContain(denied)
  })
  it('checks every shell operand and allows only a single concrete source or a bounded test selection', () => {
    for (const command of [
      'cat docs/other ' + source,
      'rg -f docs/terms ' + source,
      'cat apps/desktop/src/config.ts',
      'tail -n 2 apps/desktop/src/credentials/x.ts',
      'cat apps/desktop/src/../a.ts',
      'sed -f docs/script ' + source,
      'corepack pnpm exec vitest run ../unknown.test.ts',
      'pnpm exec vitest run apps/desktop/src/a.test.ts --config docs/other.ts',
    ])
      expect(sent('bash', { command }, denied)).not.toContain(denied)
    for (const command of ['cat ' + source, 'head -n 20 ' + source, 'tail ' + source, 'rg phrase ' + source]) {
      expect(sent('bash', { command }, 'visible code')).toBe('visible code')
    }
  })
})

it('keeps scoped reference and symbol locations, excluding other roots, unrelated fields and mismatched sources', () => {
  const digest = 'd'.repeat(64)
  const here = { path: source, hash: digest, line: 3, column: 5, length: 9 }
  const other = { ...here, path: 'apps/api/src/server.ts' }
  const location = { ...here, isWriteAccess: true }
  const symbol = { ...here, name: 'visible', kind: 'function' }
  const format = (entry: unknown) =>
    JSON.stringify({
      available: true,
      revision: digest,
      languageService: 'typescript-5.9.3',
      nextOffset: 2,
      unsafe: 'discard-me',
      entries: [entry, { ...other, name: 'unrelated' }, { kind: 'other', value: 'discard-me' }],
    })
  const args = { path: source, expectedHash: digest, line: 3, column: 5 }
  for (const [tool, request, item] of [
    ['find_references', args, location],
    ['find_symbol', { query: 'visible' }, symbol],
  ] as const) {
    const out = sent(tool, request, format({ ...item, randomText: 'discard-me' }))
    expect(out).not.toMatch(/discard-me|unrelated|apps\/api/u)
    expect(JSON.parse(out)).toMatchObject({ revision: digest, nextOffset: 2, available: true, entries: [item] })
  }
  expect(sent('find_references', { ...args, path: other.path }, format(location))).not.toContain(source)
  expect(sent('find_references', { ...args, expectedHash: 'short' }, format(location))).not.toContain(source)
  expect(sent('find_references', args, format({ ...location, hash: 'b'.repeat(64) }))).not.toContain(source)
})

it('retains only bounded scheduling fields and known repair categories after the final symbol result', () => {
  const runtime = {
    steps: { usedBeforeThisCall: 9, remainingIncludingThisCall: 22, maximum: 31, extra: 'omit-state' },
    activeMilliseconds: { usedBeforeThisCall: 4900, remaining: 5100 },
    wallClock: { remainingMilliseconds: 4900, deadlineAt: 'omit-state' },
    acceptanceSchedule: { repairRoundsRemaining: 1, stepsUntilSubmissionTarget: 12, instruction: 'omit-state' },
    objectiveVersion: 2,
    candidateEditingGranted: true,
    development: {
      next: 'repair_behavior',
      failure: 'assertion',
      reads: 3,
      changedFiles: 1,
      repeats: 2,
      action: 'omit-state',
      experience: { path: 'apps/api/src/server.ts' },
    },
    plan: { nodes: ['omit-state'] },
  }
  const digest = 'a'.repeat(64)
  const value = (state: unknown, available = true) =>
    JSON.stringify({ available, revision: digest, entries: [], nextOffset: null, devflowRuntimeState: state })
  const approved = {
    steps: { usedBeforeThisCall: 9, remainingIncludingThisCall: 22, maximum: 31 },
    activeMilliseconds: { usedBeforeThisCall: 4900, remaining: 5100 },
    wallClock: { remainingMilliseconds: 4900 },
    objectiveVersion: 2,
    candidateEditingGranted: true,
    acceptanceSchedule: { repairRoundsRemaining: 1, stepsUntilSubmissionTarget: 12 },
    development: { next: 'repair_behavior', failure: 'assertion', reads: 3, changedFiles: 1, repeats: 2 },
  }
  for (const available of [true, false]) {
    const out = sent('find_symbol', { query: 'probe' }, value(runtime, available))
    expect.soft(JSON.parse(out).devflowRuntimeState).toEqual(approved)
    expect(out).not.toMatch(/omit-state|apps\/api/u)
  }
  const args = { path: source, expectedHash: digest, line: 4, column: 5 }
  expect.soft(JSON.parse(sent('find_references', args, value(runtime))).devflowRuntimeState).toEqual(approved)
  const bogus = {
    steps: { maximum: -1, remainingIncludingThisCall: 1.2 },
    development: { next: 'omit-state', failure: 'private' },
    candidateEditingGranted: 'omit-state',
  }
  expect(JSON.parse(sent('find_references', args, value(bogus)))).not.toHaveProperty('devflowRuntimeState')
  const wire = request([
    invokeTool('find_symbol', { query: 'probe' }),
    reply(value(runtime)),
    { role: 'user', content: 'continue' },
  ])
  expect(screenRequest(wire, key, path).body).not.toContain('devflowRuntimeState')
})
