// @vitest-environment node
import { it, expect } from 'vitest'
import { forEachDependencyFile } from './dependency-files'

it('keeps filesystem work bounded and claims each path once', async () => {
  const inputs = Array.from({ length: 47 }, (_, i) => i)
  let active = 0,
    max = 0
  const seen = new Set<number>()
  await forEachDependencyFile(inputs, async (id) => {
    max = Math.max(++active, max)
    expect(seen.has(id)).toBe(false)
    seen.add(id)
    await new Promise<void>((resolve) => setImmediate(resolve))
    active--
  })
  expect(seen).toEqual(new Set(inputs))
  expect(max).toBeGreaterThan(1)
  expect(max).toBeLessThanOrEqual(4)
})

it('drains in-flight writes on failure and leaves the remaining queue alone before cleanup', async () => {
  const writes: number[] = []
  const items = Array.from({ length: 200 }, (_, i) => i)
  const inFlight: number[] = []
  await expect(
    forEachDependencyFile(items, async (id) => {
      if (id === 0) throw new Error('copy failed')
      inFlight.push(id)
      await new Promise<void>((resolve) => setImmediate(resolve))
      writes.push(id)
    }),
  ).rejects.toThrow('copy failed')
  expect(inFlight.length).toBeGreaterThan(0)
  expect(inFlight.length).toBeLessThan(4)
  expect(writes).toEqual(inFlight)
})
