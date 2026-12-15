import { isTenantIdentifier } from './tenant-security'
import { redactSensitiveText } from './redaction'

export type CollaborationOperation = 'claim' | 'release' | 'handoff' | 'takeover' | 'note'
export type CollaborationCommand = {
  expectedVersion: number
  runVersion: number
  commandId: string
  operation: CollaborationOperation
  targetId?: string
  text?: string
}
export type CollaborationEntry = {
  version: number
  runVersion: number
  actorId: string
  operation: CollaborationOperation
  ownerId: string | null
  at: string
  text: string | null
}
export type CollaborationView = {
  orgId: string
  projectId: string
  runId: string
  runVersion: number
  actorId: string
  version: number
  ownerId: string | null
  entries: CollaborationEntry[]
  /** Live handoff options for the current owner only. Never stored in the event history. */
  recipients: Array<{ id: string; name: string }>
  canWrite: boolean
  canTakeover: boolean
}

export function parseCollaborationCommand(input: unknown): CollaborationCommand | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const row = input as Record<string, unknown>
  const { expectedVersion, runVersion, commandId, operation, targetId } = row
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    typeof runVersion !== 'number' ||
    !Number.isSafeInteger(runVersion) ||
    runVersion < 1 ||
    !isTenantIdentifier(commandId)
  )
    return
  const base = { expectedVersion, runVersion, commandId }
  const exact = (...keys: string[]) =>
    Object.keys(row).every((k) => Object.hasOwn(base, k) || k === 'operation' || keys.includes(k))
  if (operation === 'claim' || operation === 'release') return exact() ? { ...base, operation } : undefined
  if (
    typeof row.text !== 'string' ||
    row.text.length > 1200 ||
    /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(row.text)
  )
    return
  const text = row.text.trim()
  if (!text || redactSensitiveText(text).redacted) return
  if (operation === 'note' || operation === 'takeover')
    return exact('text') ? { ...base, operation, text } : undefined
  if (operation === 'handoff' && isTenantIdentifier(targetId) && exact('text', 'targetId'))
    return { ...base, operation, targetId, text }
}
