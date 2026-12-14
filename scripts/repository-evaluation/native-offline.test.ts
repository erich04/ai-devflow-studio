// @vitest-environment node
import { expect, it } from 'vitest'
import { offlineTrial } from './native-offline.mjs'

const directory = '/private/tmp/job/worker'
const input = {
  engine: 'native-v3',
  repository: directory + '/baseline',
  output: directory + '/run',
  offlinePackages: 'a'.repeat(64),
  execution: {
    profile: 'os_sandbox',
    network: 'none',
    permissionMode: 'ask',
    commandRules: [],
    verifyRegression: true,
  },
}

it('requires a separately pinned, networkless Native trial for the desktop proof path', () => {
  expect(() => offlineTrial(directory, input)).not.toThrow()
  for (const patch of [
    { profile: 'trusted_local' },
    { network: 'enabled' },
    { network: 'npm_registry' },
    { permissionMode: 'unattended' },
    { verifyRegression: false },
    { commandRules: [{ effect: 'allow' }] },
  ])
    expect(() => offlineTrial(directory, { ...input, execution: { ...input.execution, ...patch } })).toThrow()
  for (const patch of [
    { engine: 'opencode' },
    { repository: directory + '/other' },
    { output: directory + '/run/..' },
    { execution: undefined },
    { offlinePackages: '' },
  ])
    expect(() => offlineTrial(directory, { ...input, ...patch })).toThrow()
})
