import type { DevelopmentFailure, DevelopmentStep } from '@ai-devflow/shared'
import type { NativeCodingSession, CodingToolReceipt } from '../native-coding-session'
import { observedPass, row, type checks } from './public-checks'
import { inconclusiveVerification } from './verification-outcome'

type Advice = {
  failure: DevelopmentFailure
  publicRun?: string
  step?: { next: DevelopmentStep; action: string }
}

// No verifier text, logs or criterion identifiers enter the per-turn advice.
// One public rerun, or even many, cannot resolve an independent rejection.
export function deliveryAdvice(
  session: NativeCodingSession,
  receipts: CodingToolReceipt[],
  latestEdit: number,
  runs: ReturnType<typeof checks>,
): Advice | undefined {
  const versions = session.revisions.filter((item) => item.objectiveVersion === session.objectiveVersion)
  const latest = versions.at(-1)
  if (!latest) return
  const proposed = receipts.findIndex(
    (item) => item.name === 'propose_changeset' && row(item.result)?.revisionId === latest.id,
  )
  if (proposed < 0) return
  // Follow the last known tree, including a return from B to a rejected A.
  // A saved launch observes bytes even after a custom command. Never infer
  // an identity from its output, or carry a verdict between test plans.
  const boundary = Math.max(proposed, latestEdit)
  const last = runs.at(-1)
  const snapshot =
    last && last.index > boundary
      ? last.digest
      : latestEdit > proposed
        ? row(receipts[latestEdit]?.result)?.revision
        : latest.target.digest
  if (typeof snapshot !== 'string') return
  // A manual rejection has no verification record. Re-submitting the same
  // bytes must not hide an earlier verdict or carry it to another test plan.
  const matching = new Set(
    versions
      .filter((item) => item.target.digest === snapshot && item.testPlanDigest === latest.testPlanDigest)
      .map((item) => item.digest),
  )
  const evidence = session.deliveryEvidence.filter((item) => matching.has(item.revisionDigest)).at(-1)
  if (evidence?.status !== 'test_failed') return
  const interruption = inconclusiveVerification(evidence)
  if (interruption === 'invalid' || interruption === 'cancelled') {
    return {
      failure: 'interrupted',
      publicRun: 'passed, final verification inconclusive',
      step: {
        next: 'reconcile',
        action:
          'Final verification was interrupted or invalid. Check its status before editing. No product defect has been established.',
      },
    }
  }
  if (interruption === 'timed_out') {
    return { failure: 'timeout', publicRun: 'passed, final verification timed out' }
  }
  if (evidence.result?.independentVerification?.status !== 'failed') {
    // Preserve the ordinary, public-only repair path. A newer public command
    // supplies its own diagnosis.
    if (proposed > (runs.at(-1)?.index ?? -1)) return { failure: 'assertion' }
    return
  }
  // Count distinct launches, never repeated pages. Reserve one observation
  // turn only after two consecutive green runs on the rejected snapshot.
  const recent = runs.slice(-2)
  const repeated =
    recent.length === 2 &&
    recent.every((run) => run.index > boundary && run.digest === snapshot && observedPass(receipts, run))
  return {
    failure: 'assertion',
    publicRun: 'passed, independent verification failed',
    step: {
      next: repeated ? 'replan' : 'repair_behavior',
      action:
        'Independent verification rejected this exact candidate. Review the failed requirement and its public caller. Add a discriminating case and repair the implementation before rerunning the public plan. Repeating a green public run cannot clear this failure.',
    },
  }
}
