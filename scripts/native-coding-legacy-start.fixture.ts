/**
 * Only the separate compatibility smoke build imports this entry. Seed one
 * pre-migration Change Set with the local HTTP fixture. Resuming it must use
 * the real saved-run path in Main, never the fixture's executor.
 */
import type { createNativeCodingHarness as createHarness } from '../apps/desktop/electron/native-coding-harness'
import { createNativeCodingExecutorV2, createAgentProviderNativeCodingV2DecisionProvider } from '../apps/desktop/electron/native-coding-executor-v2'
import type { CodingExecutor } from '../apps/desktop/electron/coding-executor'
export { shutdownNativeCodingHarnesses } from '../apps/desktop/electron/native-coding-harness'

export function createNativeCodingHarness(host: Parameters<typeof createHarness>[0]): CodingExecutor {
  if (host.provider.id !== 'deepseek-native-smoke') throw new Error('Only the synthetic smoke provider can seed a historical approval')
  const initial = createNativeCodingExecutorV2({ store: host.store, configVersion: host.configVersion,
    decisionProvider: createAgentProviderNativeCodingV2DecisionProvider(host.provider) })
  const unexpected = async () => { throw new Error('The compatibility fixture cannot continue an existing Change Set') }
  return { ...initial, continuePermission: unexpected, reviseChangeSet: unexpected }
}
