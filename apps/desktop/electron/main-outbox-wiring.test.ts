import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Electron durable remote sync wiring', () => {
  const main = readFileSync('apps/desktop/electron/main.ts', 'utf8')

  it('starts the durable scheduler only after Electron is ready', () => {
    expect(main).toContain('remoteSyncOutboxSchedulerPromise ??=')
    expect(main).toContain('.then((scheduler) => scheduler.start())')
    expect(main.indexOf('.then((scheduler) => scheduler.start())')).toBeGreaterThan(
      main.indexOf('app.whenReady()'),
    )
  })

  it('stops the scheduler before the application quits', () => {
    expect(main).toContain("app.on('before-quit'")
    expect(main).toContain('remoteSyncOutboxScheduler?.stop()')
    expect(main).toMatch(
      /app\.on\('before-quit', \(event\) => \{[\s\S]*?event\.preventDefault\(\)[\s\S]*?stopOpencodeWithRetry\(opencodeProcessManager\)[\s\S]*?quitCleanupComplete = true[\s\S]*?app\.quit\(\)/,
    )
  })

  it('shares one explicitly selected governed executor, coding engine, and process manager across IPC requests and shutdown', () => {
    expect(main).toMatch(
      /const opencodeProcessManager = createOpencodeProcessManager\(\)[\s\S]*?const codingEngineAdapter = createCodingEngineAdapterFromEnv\(process\.env, \{[\s\S]*?processManager: opencodeProcessManager[\s\S]*?\}\)/,
    )
    expect(main).toMatch(
      /const compatibilityCodingExecutor = createCodingExecutorCompatibilityAdapter\(codingEngineAdapter\)[\s\S]*?async function resolveCodingExecutorForProject\(projectId: string, continuation\?: CodingAgentRun\)[\s\S]*?resolveCodingRuntimeSelection\([\s\S]*?needsLegacyNativeContinuation\(continuation\)[\s\S]*?if \(!legacy\)[\s\S]*?createNativeCodingHarness\(\{ store, mode[\s\S]*?createLegacyNativeContinuation\([\s\S]*?async function createCodingRuntimeForRequest[\s\S]*?getCodingExecutor\(projectId, continuation\)[\s\S]*?return createCodingRuntime\(\{[\s\S]*?executor/,
    )
    expect(main).not.toContain('createNativeCodingExecutorV2')
    expect(main).toMatch(
      /selection\.executor === 'native-deterministic'[\s\S]*?createDeterministicNativeCodingDecisionProvider\(\)[\s\S]*?createAgentProviderNativeCodingV2DecisionProvider\([\s\S]*?resolveAgentProvider\(store, selection\.providerId/,
    )
    expect(main).toMatch(
      /app\.on\('before-quit'[\s\S]*?stopOpencodeWithRetry\(opencodeProcessManager\)/,
    )
    expect(main).toMatch(
      /app\.whenReady\(\)\.then[\s\S]*?activeProjectIds[\s\S]*?createCodingRuntimeForRequest\(undefined, projectId\)[\s\S]*?recoverCodingAgentRuns\(run => !needsLegacyNativeContinuation\(run\)\)[\s\S]*?recoverCodingAgentRuns\(needsLegacyNativeContinuation\)/,
    )
  })

  it('wakes delivery after canonical review and coding state changes', () => {
    expect(main).toMatch(/publishRunStatus: \(run\) => \{[\s\S]*?wakeRemoteSyncOutbox\(\)/)
    expect(main).toMatch(
      /ipcMain\.handle\(ipcChannels\.runKnowledgeReview[\s\S]*?wakeRemoteSyncOutbox\(\)/,
    )
  })
})
