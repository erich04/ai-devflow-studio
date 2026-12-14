import type { CodingExecutionProfile } from '../coding-command-runner'

// Legacy Node sessions retain their original policy. The CLI's no-install mode
// is fixed before execution, and preflight recomputes the approved digest on B.
export function nodePreflightAllowed(
  profile: CodingExecutionProfile,
  noInstall?: true,
  approvedPlanDigest?: string,
) {
  if (profile.kind === 'container') return profile.network === 'none'
  return (
    profile.kind === 'os_sandbox' &&
    profile.network === 'none' &&
    noInstall === true &&
    !!approvedPlanDigest &&
    /^[a-f0-9]{64}$/u.test(approvedPlanDigest)
  )
}
