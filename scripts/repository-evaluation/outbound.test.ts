// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { guardedFetch, screenRequest, restrictiveSource } from './outbound.mjs'

const key = ['synthetic', 'credential', 'only'].join('-')
const endpoint = 'https://api.deepseek.com/chat/completions'
const body = (text: string, role = 'tool') =>
  JSON.stringify({ model: 'deepseek-flash', messages: [{ role, content: text }], stream: true })
const options = (text: string) => ({
  method: 'POST',
  body: body(text),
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
    expect(JSON.parse(JSON.parse(sent).messages[0].content).content).toContain('return x')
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
      path: 'apps/desktop/electron/x.ts',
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
  const sent = (name: string, args: Record<string, unknown>, content: string) => {
    const request = JSON.stringify({
      model: 'deepseek-flash',
      messages: [
        {
          role: 'assistant',
          tool_calls: [{ id: 'call1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        { role: 'tool', tool_call_id: 'call1', content },
      ],
    })
    return JSON.parse(screenRequest(request, key, path).body).messages[1].content
  }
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
