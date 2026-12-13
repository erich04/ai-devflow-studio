// @vitest-environment node
import { test, expect } from 'vitest'
import { relayPorts } from './mac-host.mjs'

test('a managed server can reach only its preselected local relay, while version probes stay offline', () => {
  const env = (baseURL: string) => [
    'OPENCODE_CONFIG_CONTENT=' + JSON.stringify({ provider: { a: { options: { baseURL } } } }),
  ]
  const args = ['/opt/homebrew/bin/opencode', 'serve', '--hostname', '127.0.0.1', '--port', '52315']
  const baseURL = 'http://127.0.0.1:54523/v1'
  expect(relayPorts(args, env(baseURL))).toEqual({ listener: 52315, relay: 54523 })
  expect(relayPorts([args[0], '--version'], [])).toBeUndefined()
  for (const location of [
    'https://example.org/v1',
    'http://127.0.0.1:1/v1',
    'http://localhost:3456/v1',
    baseURL + '/bad',
  ])
    expect(() => relayPorts(args, env(location))).toThrow()
  expect(() => relayPorts([...args.slice(0, -1), '65536'], env(baseURL))).toThrow()
  expect(() => relayPorts(args, [])).toThrow()
})
