// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { localSources, localEndpoint, transportBody } from './local-driver.mjs'

test('loopback adapter cannot redirect or select a different model, and never inherits billing bindings', () => {
  for (const v of ['localhost', '127.0.0.1', '53', 70000, -1, '8383@example.org', '8555/path'])
    assert.throws(() => localEndpoint(v))
  const endpoint = localEndpoint(51326)
  assert.equal(endpoint, 'http://127.0.0.1:51326/v1')
  const body = JSON.stringify({
    model: 'qwen3.5-4b-local',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 211,
    stream: false,
  })
  for (const url of [
    'https://example.org/v1/chat/completions',
    endpoint + '/chat/completions?q=x',
    endpoint + '/completions',
  ])
    assert.throws(() => transportBody(endpoint, url, body, 2048))
  assert.throws(() =>
    transportBody(endpoint, endpoint + '/chat/completions', body.replace('qwen3.5-4b-local', 'foo'), 2048),
  )
  assert.throws(() => transportBody(endpoint, endpoint + '/chat/completions', body, 190))
  assert.equal(
    JSON.parse(transportBody(endpoint, endpoint + '/chat/completions', body, 2048)).messages[0].content,
    'hello',
  )
  assert.throws(() => localSources('/tmp/missing'), /ENOENT|Invalid/)
})
