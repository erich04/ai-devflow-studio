import type { CodingDeliveryEvidence } from '../coding-evidence-v3'
import type { NativeCodingSession } from '../native-coding-session'

export class ExpiredCodingGrant extends Error {
  constructor() {
    super('authorization_expired')
  }
}

/** A continuation points to an immutable revision. The old approval can
 * never be reused, even when a separate authorization has been renewed. */
export function holdReview(
  session: NativeCodingSession,
  revisionDigest: string,
  reason: 'authorization_expired' | 'fast_verification_interrupted' | 'task_limit',
) {
  session.status = 'paused'
  session.pauseReason = reason
  session.reviewOnResume = revisionDigest
}

// An instruction given while paused belongs to the next objective. It
// invalidates the old approval without implying the delivery files drifted.
export function resumesReview(session: NativeCodingSession, currentDigest: string | undefined) {
  if (session.status !== 'paused' || session.pendingInput.length) return false
  if (session.reviewOnResume !== undefined) {
    if (currentDigest === session.reviewOnResume) return true
  } else {
    if (session.pauseReason !== 'fast_verification_interrupted')
      return session.pauseReason === 'delivery_restored_after_restart'
    // Older checkpoints recorded the revision only in the verifier receipt.
    const last = session.deliveryEvidence.at(-1)
    if (session.mode === 'fast' && last && retryableVerification(last) && last.revisionDigest === currentDigest)
      return true
  }
  throw new Error('Interrupted verification no longer matches the active revision')
}

// The command result can be a composite of public tests and an independent
// verifier. Neither an interruption nor an unusable check is a repair attempt.
export function inconclusiveVerification(evidence: CodingDeliveryEvidence) {
  const result = evidence.result
  const independent = result?.independentVerification?.status
  const baseline = result?.execution?.acceptance?.status
  if (independent === 'invalid' || baseline === 'unavailable' || baseline === 'baseline_mismatch') return 'invalid'
  if (independent === 'cancelled' || result?.status === 'cancelled') return 'cancelled'
  if (independent === 'timed_out' || result?.status === 'timed_out') return 'timed_out'
}

export function countsAsRepair(evidence: CodingDeliveryEvidence) {
  return evidence.status === 'test_failed' && !inconclusiveVerification(evidence)
}

export function retryableVerification(evidence: CodingDeliveryEvidence) {
  const reason = inconclusiveVerification(evidence)
  return evidence.status === 'test_failed' && (reason === 'timed_out' || reason === 'cancelled')
}

export function interruptionAdvice(evidence: CodingDeliveryEvidence) {
  switch (inconclusiveVerification(evidence)) {
    case 'invalid':
      return 'The independent checker could not evaluate the requirement. Candidate correctness is unknown. This is not an implementation repair attempt; the frozen check requires investigation.'
    case 'cancelled':
      return 'Final verification was cancelled. The verdict is inconclusive. Confirm the current request before continuing.'
    case 'timed_out':
      return 'Final verification timed out. The verdict is inconclusive. Check the time limit and the latest command status. Isolate the slow step within existing permissions before considering an edit. Keep the frozen acceptance unchanged.'
  }
  if (evidence.status === 'evidence_invalid')
    return 'Final verification is inconclusive. Resolve the evidence or test plan problem before continuing.'
}
