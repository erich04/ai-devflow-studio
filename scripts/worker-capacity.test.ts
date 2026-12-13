// @vitest-environment node
import { it, expect } from 'vitest'
import { buildDockerRunArgs } from '../apps/worker/src/sandbox/docker-sandbox-provider'
import { availableCapacity, envelopes } from '../apps/api/src/repositories/execution-node'
import { parseFleetPolicy, planCapacity } from '../apps/api/src/repositories/worker-fleet'

const node = {
  workerId: 'worker-1',
  cpuMillis: 4000,
  memoryMiB: 2048,
  scratchMiB: 512,
  maxLeases: 4,
  allowCommand: true,
  allowNative: true,
  allowDelivery: true,
  draining: false,
}
it('charges the candidate and independent verifier together at their actual Docker envelopes', () => {
  const args = (verify: boolean) =>
    buildDockerRunArgs(
      verify ? { readOnlyWorkspace: true } : { ephemeralWorkspace: true },
      'devflow-measure',
      '/tmp/snapshot',
      {},
    )
  const totals = (values: string[]) => {
    const sum = (pattern: RegExp) => values.reduce((s, v) => s + Number(v.match(pattern)?.[1] ?? 0), 0)
    return {
      cpuMillis: sum(/^--cpus=(\d+)$/) * 1000,
      memoryMiB: sum(/^--memory=(\d+)m$/),
      scratchMiB: sum(/size=(\d+)m/),
    }
  }
  expect(totals(args(false))).toEqual(envelopes.command)
  expect(totals(args(false))).toEqual(envelopes.native)
  expect(totals([...args(false), ...args(true)])).toEqual(envelopes.delivery)
})
it('does not reuse slots across categories or count stale and draining nodes', () => {
  const working = { ...node, active: 1, deliveries: 1, online: true }
  const idle = { ...working, active: 0, deliveries: 0 }
  const result = planCapacity({ command: 1, native: 1, delivery: 4 }, [
    working,
    { ...idle, online: false },
    { ...idle, draining: true },
  ])
  expect(result.unplaced).toEqual({ command: 1, native: 1, delivery: 3 })
  expect(result.suggestedAdditionalNodes).toBe(2)
  expect(planCapacity({ command: 4, native: 0, delivery: 0 }, [idle]).suggestedAdditionalNodes).toBe(0)
})
it('accounts for each resource, supported classes and shrinkage below live usage', () => {
  for (const change of [{ cpuMillis: 1000 }, { memoryMiB: 600 }, { scratchMiB: 130 }, { allowDelivery: false }])
    expect(availableCapacity({ ...node, ...change }, 0, 0).slots.delivery).toBe(0)
  expect(availableCapacity({ ...node, maxLeases: 1 }, 2, 0).slots.native).toBe(0)
  expect(availableCapacity({ ...node, draining: true }, 0, 0).slots.command).toBe(0)
})
it('requires exact operator configuration and refuses typos, duplicates, partial policies and invalid scope', () => {
  const p = { nodes: [node], organizations: [{ orgId: 'a', managedWorkersOnly: true }] }
  expect(parseFleetPolicy(p)).toEqual(p)
  for (const bad of [
    {},
    { ...p, ignored: true },
    { ...p, nodes: [node, node] },
    { ...p, organizations: [{ orgId: 'bad name', managedWorkersOnly: true }] },
    ...[{ cpuMillis: -1 }, { maxLeases: 65 }, { allowDelivery: 1 }, { allowNative: undefined }, { enabled: false }].map(
      (v) => ({ ...p, nodes: [{ ...node, ...v }] }),
    ),
  ])
    expect(() => parseFleetPolicy(bad)).toThrow()
})
