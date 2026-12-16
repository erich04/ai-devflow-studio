import { createHash } from 'node:crypto'
import {
  redactSensitiveText, type ProjectMemoryConfiguration, type ProjectMemoryDocument,
  type ProjectMemoryDocumentStatus, type ProjectMemoryDocumentInput,
} from '@ai-devflow/shared'
import type { LocalStore } from './local-store.js'
import { activeProjectMemoryConfiguration, approvedWorkflowArtifacts, buildArtifactMemoryDocument } from './project-memory-capture.js'

export type AcceptanceMemoryTarget = { runId: string; projectId: string; nodeId: string; version: number }
export type AcceptanceMemoryInput =
  | { type: 'read'; target: AcceptanceMemoryTarget }
  | { type: 'save'; target: AcceptanceMemoryTarget; text: string; stamp: string }

type Receipt = 'missing' | 'changed' | ProjectMemoryDocumentStatus
export type AcceptanceMemoryResult =
  | { state: 'disabled' | 'unverified' }
  | { state: 'available'; stamp: string; bundle: Receipt; lesson: Receipt }

export type AcceptanceMemory = (input: AcceptanceMemoryInput) => Promise<AcceptanceMemoryResult>

const invalid = '无法核对验收记录。请刷新任务后再试。'
const changed = '验收记录、项目记忆或当前身份已变化，请重新核对。'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validId = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 256
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function parse(value: unknown): AcceptanceMemoryInput {
  if (!object(value) || !object(value.target)) throw Error(invalid)
  const t = value.target
  if (Object.keys(t).sort().join() !== 'nodeId,projectId,runId,version' ||
    !validId(t.runId) || !validId(t.projectId) || !validId(t.nodeId) || !Number.isSafeInteger(t.version)) throw Error(invalid)
  const keys = Object.keys(value).sort().join()
  if (value.type === 'read' && keys === 'target,type') return value as AcceptanceMemoryInput
  if (value.type !== 'save' || keys !== 'stamp,target,text,type' ||
    typeof value.stamp !== 'string' || !/^[a-f0-9]{64}$/u.test(value.stamp)) throw Error(invalid)
  if (typeof value.text !== 'string' || !value.text.trim() || value.text.length > 1200 ||
    /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value.text) ||
    redactSensitiveText(value.text).redacted) {
    throw Error('请写下 1 到 1200 字的复盘，移除密钥、控制符和本机路径。')
  }
  return { type: 'save', target: t as AcceptanceMemoryTarget, text: value.text.trim(), stamp: value.stamp }
}

const removed = (status: Receipt) => status === 'delete_pending' || status === 'deleted'

function receipt(doc: ProjectMemoryDocument | undefined, source: ProjectMemoryDocumentInput): Receipt {
  if (!doc) return 'missing'
  if (doc.sourceKind !== source.sourceKind || doc.sourceId !== source.sourceId) return 'changed'
  if (!removed(doc.status) && (doc.payload !== redactSensitiveText(source.payload).value ||
      doc.occurredAt !== source.occurredAt || doc.context !== source.context)) return 'changed'
  return doc.status
}

/** Serialized together with configuration updates and forgetting by the local
 * store. Only a manually supplied lesson is new. The approved evidence bundle
 * follows its existing capture policy and is never re-sent by this command. */
export async function acceptanceMemoryAction(
  value: unknown,
  store: Pick<LocalStore, 'getRun' | 'listEvents' | 'listArtifacts' | 'getProjectMemoryConfiguration' |
    'getDesktopPairingCredential' | 'resolveLocalProjectMemoryPrincipal' | 'recordProjectMemoryDocument'>,
  find: (config: ProjectMemoryConfiguration, documentId: string) => ProjectMemoryDocument | undefined,
): Promise<AcceptanceMemoryResult> {
  const input = parse(value)
  const t = input.target
  const unavailable = (state: 'disabled' | 'unverified'): AcceptanceMemoryResult => {
    if (input.type === 'save') throw Error(changed)
    return { state }
  }
  const run = await store.getRun(t.runId)
  const node = run?.nodes.find(n => n.id === t.nodeId)
  if (!run || run.projectId !== t.projectId || run.version !== t.version || run.status !== 'completed' ||
    run.currentNodeId !== t.nodeId || node?.kind !== 'acceptance' || node.stage !== 'accept' || node.status !== 'success')
    return unavailable('unverified')
  const config = await activeProjectMemoryConfiguration(store, t.projectId)
  if (!config) return unavailable('disabled')
  const events = await store.listEvents(run.id)
  const approved = approvedWorkflowArtifacts(run, events, await store.listArtifacts(run.id))
    .filter(a => a.nodeId === node.id && a.kind === 'acceptance')
  if (approved.length !== 1) return unavailable('unverified')
  const artifact = approved[0]!
  const source = buildArtifactMemoryDocument(artifact, run, true)
  if (!source) return unavailable('unverified')
  const bundle = receipt(find(config, source.documentId), source)
  const sourceId = digest([run.projectId, run.id])
  const documentId = 'retrospective:' + sourceId
  const existing = find(config, documentId)
  if (existing && (existing.sourceKind !== 'retrospective' || existing.sourceId !== sourceId)) return unavailable('unverified')
  const stamp = digest([run.projectId, run.id, node.id, run.version, run.updatedAt, artifact.id, artifact.updatedAt,
    source.payload, config.ownerUserId, config.bankId, config.pairingBinding, config.providerId, config.endpoint, config.updatedAt])
  const current = (lesson: Receipt): AcceptanceMemoryResult => ({ state: 'available', stamp, bundle, lesson })
  if (input.type === 'read') return current(existing?.status ?? 'missing')
  if (input.stamp !== stamp || removed(bundle) || bundle === 'changed') throw Error(changed)
  if (existing) {
    if (removed(existing.status) || existing.payload !== input.text) throw Error(changed)
    return current(existing.status)
  }
  const saved = await store.recordProjectMemoryDocument(config, {
    sourceKind: 'retrospective', sourceId, documentId,
    title: ('验收复盘 · ' + redactSensitiveText(run.title).value).slice(0, 300),
    payload: input.text, occurredAt: new Date().toISOString(), tags: ['source:retrospective'],
    context: 'User-authored lesson after acceptance for this project. It records an experience and conveys no approval or permission.',
  })
  if (!saved || removed(saved.status)) throw Error(changed)
  return current(saved.status)
}
