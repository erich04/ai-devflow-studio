import type { DesktopPairingCredential, GitHubDeliveryIntent } from '@ai-devflow/shared'
import { resolveSessionAuthority } from './coding-permission-authority.js'
import {
  matchesDeliveryRequest, matchesDeliverySnapshot,
  type GitHubDeliveryProcessorDeps,
} from './github-delivery-processor.js'

type Key = { localProjectId: string; runId: string; intentId: string; updatedAt: string; intentDigest: string }
export type DeliveryReceiptKey = Key | { localProjectId: string }
export type DeliveryReceipt =
  | { state: 'unavailable' }
  | { state: 'settings'; url: string }
  | {
      state: 'matched'
      revision: number
      status: GitHubDeliveryIntent['status']
      expiresAt: string
      url?: string
      approval?: { role: 'owner' | 'lead'; userId: string; at: string }
    }

export type ReadDeliveryReceipt = (key: DeliveryReceiptKey) => Promise<DeliveryReceipt>

type ReceiptContext = {
  credential: DesktopPairingCredential
  store: {
    listGitHubDeliveryIntents(runId: string): Promise<GitHubDeliveryIntent[]>
    getDesktopPairingCredential(): Promise<DesktopPairingCredential | null>
  }
  remote: Pick<GitHubDeliveryProcessorDeps['remote'], 'listInbox' | 'getRecoverySnapshot'>
  apiBaseUrl: string
  consoleUrl: string | undefined
}

/** Same host and scheme as the paired API. A different port is allowed.
 * The renderer cannot choose a destination or ask for a guessed Web port. */
export function deliveryConsoleLinks(api: string, configured: string | undefined, teamProjectId: string) {
  if (!configured || !URL.canParse(configured) || !URL.canParse(api)) return
  const url = new URL(configured)
  const base = new URL(api)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== base.protocol || url.hostname !== base.hostname ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.href !== url.origin + '/') return
  const project = { projectId: teamProjectId }
  return {
    tasks: url.href + '?' + new URLSearchParams({ ...project, view: 'tasks' }) + '#work-request',
    settings: url.href + '?' + new URLSearchParams({ ...project, view: 'settings', section: 'github' }) + '#github-repository',
    request: (runId: string, id: string) =>
      url.href + '?' + new URLSearchParams({ ...project, runId }) + '#delivery-' + encodeURIComponent(id),
  }
}

function parseKey(payload: unknown): DeliveryReceiptKey | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const fields = Object.keys(payload).sort().join(',')
  if (fields !== 'localProjectId' && fields !== 'intentDigest,intentId,localProjectId,runId,updatedAt') return
  if (!Object.values(payload).every(v => typeof v === 'string' && v.trim() && v.length <= 512)) return
  return payload as DeliveryReceiptKey
}

const unavailable = { state: 'unavailable' } as const

/** GET-only. No grants, content, session keys or raw errors cross the bridge.
 * The receipt is for display only and never advances the local state machine. */
export async function readDesktopDeliveryReceipt(payload: unknown, context: ReceiptContext): Promise<DeliveryReceipt> {
  const key = parseKey(payload)
  if (!key) return unavailable
  const { credential, remote, store } = context
  const { projectId, organizationId } = credential
  try {
    const actor = resolveSessionAuthority(key.localProjectId, credential)
    const currentActor = async () =>
      resolveSessionAuthority(key.localProjectId, await store.getDesktopPairingCredential()).key === actor.key
    const links = deliveryConsoleLinks(context.apiBaseUrl, context.consoleUrl, projectId)
    if (!('intentId' in key)) {
      return links && await currentActor() ? { state: 'settings', url: links.settings } : unavailable
    }
    async function localIntent(target: Key) {
      const intents = (await store.listGitHubDeliveryIntents(target.runId)).filter(item =>
        item.runId === target.runId && item.localProjectId === target.localProjectId &&
        item.teamProjectId === projectId && item.organizationId === organizationId)
      const matching = intents.filter(item => item.id === target.intentId)
      const current = matching[0]
      if (!current || matching.length !== 1 || current.intentDigest !== target.intentDigest ||
          current.updatedAt !== target.updatedAt || intents.some(item => item.id !== current.id &&
            item.deliverySeriesKey === current.deliverySeriesKey && item.deliveryAttempt >= current.deliveryAttempt)) return
      return current
    }
    const intent = await localIntent(key)
    if (!intent || !await currentActor()) return unavailable
    const requests = (await remote.listInbox(projectId)).filter(item => item.localIntentId === intent.id)
    const entry = requests[0]
    if (requests.length !== 1 || !entry || entry.requestedByUserId !== actor.actorId ||
        !matchesDeliveryRequest(intent, entry)) return unavailable
    const snapshot = await remote.getRecoverySnapshot({ projectId, requestId: entry.id })
    const { request, approval } = snapshot
    if (request.id !== entry.id || request.requestedByUserId !== actor.actorId ||
        request.intentRevision !== entry.intentRevision || request.stateVersion < entry.stateVersion ||
        request.expiresAt !== entry.expiresAt ||
        !matchesDeliveryRequest(intent, request) || !matchesDeliverySnapshot(intent, snapshot) ||
        (request.status === 'approval_required' && approval) ||
        !await localIntent(key) || !await currentActor()) return unavailable
    return {
      state: 'matched', status: request.status, revision: request.intentRevision, expiresAt: request.expiresAt,
      ...(links ? { url: links.request(intent.runId, request.id) } : {}),
      ...(approval ? { approval: { userId: approval.approvedByUserId, role: approval.approvedRole, at: approval.approvedAt } } : {}),
    }
  } catch { return unavailable }
}
