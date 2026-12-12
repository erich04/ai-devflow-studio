import type { DesktopPairingCredential } from '@ai-devflow/shared'
import type { ReplyCodingPermissionInput } from './ipc-contract.js'

function trustedProjectPairing(projectId: string, pairing: DesktopPairingCredential | null) {
  const hasBoundMembership = pairing?.projectMemberships.some(
    (membership) =>
      membership.projectId === pairing.projectId &&
      membership.userId === pairing.userId,
  ) ?? false
  if (
    !pairing ||
    pairing.localProjectId !== projectId ||
    pairing.userId.trim().length === 0 ||
    !hasBoundMembership
  ) {
    throw new Error('Coding permission reply requires the current trusted project pairing')
  }
  return pairing
}

export function resolveSessionAuthority(localProjectId: string, pairing: DesktopPairingCredential | null) {
  const trusted = trustedProjectPairing(localProjectId, pairing)
  if (trusted.expiresAt !== undefined && !(Date.parse(trusted.expiresAt) > Date.now())) throw new Error('Project pairing expired.')
  return { actorId: trusted.userId, key: JSON.stringify([trusted.organizationId, trusted.projectId, trusted.tokenId, localProjectId, trusted.userId]) }
}

export function resolveTrustedCodingPermissionReply(input: {
  input: ReplyCodingPermissionInput
  projectId: string
  pairing: DesktopPairingCredential | null
}): ReplyCodingPermissionInput {
  return {
    ...input.input,
    decidedBy: trustedProjectPairing(input.projectId, input.pairing).userId,
  }
}
