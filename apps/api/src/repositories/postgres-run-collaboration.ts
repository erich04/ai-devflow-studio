import type { CollaborationEntry, Role } from '@ai-devflow/shared'
import type { TeamDbTransactionClient } from '../db/transaction'
import {
  denyCollaboration,
  missingRun,
  transition,
  type Access,
  type Stored,
  type CollaborationRepository,
} from './run-collaboration'

type Row = {
  version: number
  run_version: number
  actor_id: string
  owner_id: string | null
  operation: CollaborationEntry['operation']
  note: string | null
  created_at: Date | string
  command_id: string
  fingerprint: string
}
function stored(row: Row): Stored {
  const { version, operation, run_version: runVersion, actor_id: actorId, owner_id: ownerId, note: text } = row
  return {
    entry: { version, runVersion, actorId, ownerId, operation, at: new Date(row.created_at).toISOString(), text },
    commandId: row.command_id,
    fingerprint: row.fingerprint,
  }
}

// Re-check membership on the connection holding the run lock. Membership,
// project role and organization updates cannot race the append.
async function currentRole(tx: TeamDbTransactionClient, scope: Access, id: string) {
  const account =
    id === scope.userId && scope.session.source === 'authenticated' ? scope.session.authAccountId : null
  const [user] = await tx.query<{ role: Role }>(
    `
   SELECT u.role FROM users u
   JOIN organizations o ON o.id=u.organization_id AND o.status='active'
   JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=o.id AND m.status='active'
   WHERE u.organization_id=$1 AND u.id=$2 AND ($3::text IS NULL OR m.auth_account_id=$3)
   FOR SHARE OF u,m,o`,
    [scope.organizationId, id, account],
  )
  if (!user) denyCollaboration()
  if (user.role === 'owner') return user.role
  const [project] = await tx.query<{ role: Role }>(
    'SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE',
    [scope.projectId, id],
  )
  if (!project) denyCollaboration()
  return project.role
}

type InTenant = <T>(orgId: string, work: (tx: TeamDbTransactionClient) => Promise<T>) => Promise<T>
export function postgresCollaboration(inTenant: InTenant): CollaborationRepository {
  return {
    collaborate: (scope, command) =>
      inTenant(scope.organizationId, async (tx) => {
        const keys = [scope.organizationId, scope.projectId, scope.runId]
        const [run] = await tx.query<{ run_version: number }>(
          'SELECT run_version FROM workflow_runs WHERE organization_id=$1 AND project_id=$2 AND id=$3 ' +
            (command ? 'FOR UPDATE' : 'FOR SHARE'),
          keys,
        )
        if (!run) missingRun()
        const role = await currentRole(tx, scope, scope.userId)
        let effective = role
        if (scope.desktopTokenId !== undefined) {
          const [token] = await tx.query<{ role: Role }>(
            `
      SELECT issued_role AS role FROM desktop_tokens
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
        AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`,
            [scope.organizationId, scope.projectId, scope.userId, scope.desktopTokenId],
          )
          if (!token) denyCollaboration()
          if (token.role === 'member') effective = 'member'
        }
        const limited = effective === 'member' && scope.role !== 'viewer' ? { ...scope, role: effective } : scope
        const sql =
          'SELECT * FROM run_collaboration_entries WHERE organization_id=$1 AND project_id=$2 AND run_id=$3'
        const latest = await tx.query<Row>(sql + ' ORDER BY version DESC LIMIT 50', keys)
        const receipt =
          command &&
          (
            await tx.query<Row>(sql + ' AND actor_id=$4 AND command_id=$5', [
              ...keys,
              scope.userId,
              command.commandId,
            ])
          )[0]
        const result = transition(
          limited,
          run.run_version,
          latest.reverse().map((row) => stored(row).entry),
          command,
          receipt ? stored(receipt) : undefined,
        )
        if (result.record) {
          const { entry, commandId, fingerprint } = result.record
          if (command?.targetId) await currentRole(tx, scope, command.targetId)
          await tx.query(
            `INSERT INTO run_collaboration_entries
      (organization_id,project_id,run_id,version,run_version,actor_id,owner_id,operation,note,created_at,command_id,fingerprint)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              ...keys,
              entry.version,
              entry.runVersion,
              entry.actorId,
              entry.ownerId,
              entry.operation,
              entry.text,
              entry.at,
              commandId,
              fingerprint,
            ],
          )
        }
        if (result.view.canWrite && result.view.ownerId === scope.userId) {
          // Refresh the option labels and membership in one read. The
          // handoff itself always takes a fresh membership lock above.
          const active = await tx.query<{ id: string; name: string }>(
            `
      SELECT DISTINCT u.id, u.name FROM users u
      JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id AND m.status='active'
      WHERE u.organization_id=$1 AND u.id<>$2
        AND (u.role='owner' OR EXISTS(SELECT 1 FROM project_members p WHERE p.project_id=$3 AND p.user_id=u.id))
      ORDER BY u.id`,
            [scope.organizationId, scope.userId, scope.projectId],
          )
          result.view.recipients = active.map(({ id, name }) => ({ id, name }))
        }
        return { view: result.view, appended: result.appended }
      }),
  }
}
