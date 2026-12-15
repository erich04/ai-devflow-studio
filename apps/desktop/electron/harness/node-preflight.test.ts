// @vitest-environment node
import { expect, it } from 'vitest'
import { nodePreflightAllowed } from './node-preflight'

it('keeps container preflight and only adds offline OS execution with a bound no-install plan', () => {
  const os = { kind: 'os_sandbox', network: 'none' } as const
  const digest = 'b'.repeat(64)
  expect(nodePreflightAllowed({ kind: 'container', network: 'none', image: 'image' })).toBe(true)
  expect(nodePreflightAllowed(os, true, digest)).toBe(true)
  expect(nodePreflightAllowed(os, undefined, digest)).toBe(false)
  expect(nodePreflightAllowed(os, true)).toBe(false)
  expect(nodePreflightAllowed(os, true, 'x')).toBe(false)
  expect(nodePreflightAllowed({ kind: 'trusted_local' }, true, digest)).toBe(false)
  expect(nodePreflightAllowed({ ...os, network: 'npm_registry' }, true, digest)).toBe(false)
  expect(nodePreflightAllowed({ kind: 'container', image: 'image', network: 'bridge' }, true, digest)).toBe(false)
})
