import { createHash } from 'node:crypto'
import type { CollaborationCommand, CollaborationEntry, CollaborationView, TeamSession } from '@ai-devflow/shared'
import { TenantAccessError } from '../auth/authorize-project-action'
import { collaborationRunLockKey } from './collaboration-run-lock'

export type Access = {
  organizationId: string
  projectId: string
  runId: string
  userId: string
  role: 'member' | 'lead' | 'owner' | 'viewer'
  session: TeamSession
  desktopTokenId?: string
}
export type CollaborationResult = { view: CollaborationView; appended: boolean }
export type CollaborationRepository = {
  collaborate(access: Access, command?: CollaborationCommand): Promise<CollaborationResult>
}
export type Stored = { entry: CollaborationEntry; commandId: string; fingerprint: string }

export function denyCollaboration(): never {
  throw new TenantAccessError(403, 'forbidden', 'No permission for this collaboration action')
}
export function missingRun(): never {
  throw new TenantAccessError(404, 'not_found', 'Run not found')
}
function conflict(): never {
  throw new TenantAccessError(
    409,
    'version_conflict',
    'Refresh the run and collaboration history before trying again',
  )
}

// Assignment is responsibility for coordinating this run. It never supplies
// execution authority, a worker lease, a gate decision or access to a project.
export function transition(
  access: Access,
  runVersion: number,
  history: CollaborationEntry[],
  command?: CollaborationCommand,
  receipt?: Stored,
) {
  const { organizationId: orgId, projectId, runId, userId: actorId, role } = access
  const canWrite = role !== 'viewer',
    canTakeover = role === 'owner' || role === 'lead'
  const { ownerId = null, version = 0 } = history.at(-1) ?? {}
  const view: CollaborationView = {
    orgId,
    projectId,
    runId,
    runVersion,
    actorId,
    version,
    ownerId,
    entries: history.slice(-50),
    recipients: [],
    canWrite,
    canTakeover,
  }
  if (!command) return { view, appended: false }
  if (!canWrite) denyCollaboration()
  const { operation, commandId } = command
  const fingerprint = createHash('sha256').update(JSON.stringify(command)).digest('hex')
  if (receipt) {
    if (
      receipt.entry.actorId !== actorId ||
      receipt.commandId !== commandId ||
      receipt.fingerprint !== fingerprint
    )
      conflict()
    return { view, appended: false }
  }
  if (version !== command.expectedVersion || runVersion !== command.runVersion) conflict()
  if (operation === 'claim' && ownerId !== null) conflict()
  if ((operation === 'release' || operation === 'handoff') && ownerId !== actorId) denyCollaboration()
  if (operation === 'handoff' && (!command.targetId || command.targetId === actorId)) denyCollaboration()
  if (operation === 'takeover' && (!canTakeover || !ownerId || ownerId === actorId)) denyCollaboration()
  const next =
    operation === 'release'
      ? null
      : operation === 'handoff'
        ? command.targetId!
        : operation === 'note'
          ? ownerId
          : actorId
  const entry: CollaborationEntry = {
    actorId,
    runVersion,
    version: version + 1,
    ownerId: next,
    operation,
    text: command.text ?? null,
    at: new Date().toISOString(),
  }
  return {
    view: { ...view, ownerId: next, version: entry.version, entries: [...view.entries, entry].slice(-50) },
    appended: true,
    record: { entry, commandId, fingerprint },
  }
}

export function seedCollaboration(
  run: (key: Access) => number | undefined,
  members: () => CollaborationView['recipients'],
): CollaborationRepository {
  const histories = new Map<string, Stored[]>()
  return {
    async collaborate(access, command) {
      const runVersion = run(access)
      if (!runVersion) missingRun()
      const key = collaborationRunLockKey(access),
        history = histories.get(key) ?? []
      const receipt =
        command && history.find((r) => r.entry.actorId === access.userId && r.commandId === command.commandId)
      const result = transition(
        access,
        runVersion,
        history.slice(-50).map((r) => r.entry),
        command,
        receipt,
      )
      if (result.record) {
        if (command?.targetId && !members().some((member) => member.id === command.targetId)) denyCollaboration()
        history.push(result.record)
        histories.set(key, history)
      }
      if (result.view.canWrite && result.view.ownerId === access.userId)
        result.view.recipients = members().filter(({ id }) => id !== access.userId)
      return { view: structuredClone(result.view), appended: result.appended }
    },
  }
}
