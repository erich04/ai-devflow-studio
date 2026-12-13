import type { AgentProviderUsage } from '@ai-devflow/shared'
import { ConversationExecutorError, type ConversationExecutor } from './conversation-executor.js'

type Complete = NonNullable<ConversationExecutor['completeStructuredJson']>
type Relay = { checkpoint(): number; usageAfter(sequence: number): AgentProviderUsage | undefined }

/** A workbench executor owns its relay for one turn. Timestamps can collide
 * across calls. The proxy reports each reserved attempt in sequence order. */
export function withRelayUsage(complete: Complete, relay: Relay): Complete {
  return async (input) => {
    const since = relay.checkpoint()
    try {
      const result = await complete(input)
      const usage = relay.usageAfter(since)
      // Do not mix OpenCode's aggregate token count with a different proxy total.
      return usage ? { ...result, usage } : result
    } catch (cause) {
      const usage = relay.usageAfter(since)
      if (!usage) throw cause
      const message =
        cause instanceof ConversationExecutorError ? cause.message : '会话未完成，请先核对本次调用的用量。'
      throw new ConversationExecutorError(message, usage)
    }
  }
}
