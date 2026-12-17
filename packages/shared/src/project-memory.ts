import { utf8ByteLength } from './knowledge-context'
import { redactSensitiveText } from './redaction'

/**
 * Project memory stored in Hindsight (ADR 0030). Hindsight owns extraction, consolidation and
 * recall. DevFlow owns capture, source validation, scope, budget, and
 * optional review of facts and explicit approval of the Essentials page.
 */
export const PROJECT_MEMORY_POLICY_VERSION = 'hindsight-project-memory-v2' as const
/** A document larger than this is trimmed from the oldest part, never cut mid-message. */
export const PROJECT_MEMORY_MAX_DOCUMENT_BYTES = 48 * 1024
/** A conversation is retained once it has been idle this long, then again after each later turn. */
export const PROJECT_MEMORY_CONVERSATION_IDLE_MS = 3 * 60_000
export const PROJECT_MEMORY_MAX_RETAIN_ATTEMPTS = 3

/** `legacy`: the Memory an earlier DevFlow version kept locally, copied in once per bank. `commit`: one day of Git commit messages. */
export type ProjectMemorySourceKind = 'conversation' | 'coding_run' | 'artifact' | 'legacy' | 'commit' | 'retrospective'
export const PROJECT_MEMORY_SOURCE_KINDS: readonly ProjectMemorySourceKind[] = ['conversation', 'coding_run', 'artifact', 'legacy', 'commit', 'retrospective']
export type ProjectMemoryDocumentStatus = 'queued' | 'submitted' | 'retained' | 'excluded' | 'failed' | 'delete_pending' | 'deleted'

export type ProjectMemoryPairingBinding = {
  organizationId: string; projectId: string; userId: string; authAccountId?: string; localProjectId: string
}
/** Local, owner-authored presentation and work habits. Never inferred from Hindsight or sent for consolidation. */
export const STANDING_AGREEMENT_BYTES = 800
export type SetStandingAgreementInput = {
  projectId: string
  expectedRevision: string
  text: string
  confirm: 'user-authored'
}
export function validateStandingText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || utf8ByteLength(text) > STANDING_AGREEMENT_BYTES ||
      /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text) || redactSensitiveText(text).redacted) {
    throw new Error('常驻约定最多 800 字节，请移除控制符、密钥或本机路径。')
  }
}
export type StandingAgreement = { revision: string; text: string }
/** Scope is inherited from exactly one project bank. Never includes the statement or prompt. */
export type ProjectMemoryReview = {
  id: string
  version: number
  state: 'confirmed' | 'quarantined' | 'corrected' | 'deleted'
  reason: 'owner' | 'pending' | 'failed_check' | 'superseded'
  assignment?: { key: string; value: string }
  reviewedAt: string
  fingerprint: string
  document?: { id: string; digest: string }
  expiresAt?: string
  /** Older or rejected wordings cannot be revived under a fresh remote id. */
  retired: string[]
}
export type ProjectMemoryFeedback = {
  /** Scope-bound hash of the cited id and statement. Old receipts do not have one. */
  citation?: string
  /** Local association only. The same revision had a four-run regression proof. */
  regressionOnPass?: true
  usage: string
  outcome: 'passed' | 'failed'
  recordedAt: string
}
export type ProjectMemoryConfiguration = {
  feedback?: ProjectMemoryFeedback[]
  reviews?: ProjectMemoryReview[]
  standingAgreement?: StandingAgreement
  projectId: string
  /** The memory owner: the paired user, or the local project's principal. */
  ownerUserId: string
  pairingBinding?: ProjectMemoryPairingBinding
  enabled: boolean
  endpoint: string
  encryptedApiKey: string | null
  /** Saved Agent Provider whose credential pays for Hindsight's extraction calls. */
  providerId: string
  bankId: string
  /** Raised by "clear": later memory goes to a new, empty bank and the old bank is deleted. */
  generation?: number
  /** Memory recalled before this time is stale: the project's memory was cleared. */
  clearedAt?: string
  /** Hindsight memory id → when the user edited or deleted it; earlier recalls of it are stale. */
  changedMemories?: Record<string, string>
  /** Changed locally before publishing a revocation. Prior reads cannot authorize continued use. */
  evidenceRevision?: string
  evidenceChangedAt?: string
  /** Banks of earlier generations that still have to be deleted in Hindsight. */
  pendingBankDeletions?: string[]
  createdAt: string
  updatedAt: string
}
export type ProjectMemoryDocument = {
  id: string
  projectId: string
  ownerUserId: string
  bankId: string
  /** Immutable digest actually submitted. A title-only change must not revoke the remote binding. */
  submittedDigest?: string
  /** Typed host counts. Agent text, test logs and command arguments cannot create this evidence. */
  hostTests?: { passed: number; failed: number }
  /** Stable per source; a later revision replaces the earlier one in Hindsight. */
  documentId: string
  sourceKind: ProjectMemorySourceKind
  sourceId: string
  title: string
  contentDigest: string
  /** Empty after deletion; the source itself stays in its own record. */
  payload: string
  context: string
  tags: string[]
  occurredAt: string
  status: ProjectMemoryDocumentStatus
  /** Fixed per submitted revision, so a resend after a crash replays the same operation. */
  operationId: string
  attempts: number
  /** Earliest time the worker may send it (conversations wait until idle). */
  notBefore: string
  leaseToken?: string
  leaseUntil?: string
  lastError?: string
  /** Diagnostic from a prior failed attempt, independent of the current retain state. */
  lastRelayFailure?: {operationId:string; marker:string; at:string}
  retainedAt?: string
  createdAt: string
  updatedAt: string
}
export type ProjectMemoryDocumentInput = Pick<ProjectMemoryDocument,
  'documentId' | 'sourceKind' | 'sourceId' | 'title' | 'payload' | 'context' | 'tags' | 'occurredAt' | 'hostTests'> & { notBefore?: string }

/** Per-process aggregate only. Excludes prompts, memory bodies, identifiers and credentials. */
export type ProjectMemoryRecallStats = {
  queries: number
  failedQueries: number
  primaryFailed: boolean
  withheld?: number
  primaryStatus?: 'hits' | 'empty' | 'timeout' | 'failed'
  rerankStatus?: 'reranked' | 'rerank_skipped' | 'rerank_timeout' | 'rerank_failed'
  rerankMethod?: 'none' | 'lexical' | 'similarity'
  rerankCandidates?: number
  rerankMs?: number
  rerankBypass?: 'busy' | 'cooldown' | 'deadline' | 'unavailable'
  rerankRetryMs?: number
  rerankProbe?: boolean
  tokenLimit: number
  candidates: number
  uniqueItems: number
  conflictingIds: number
  revisionPromotions?: number
  literalPromotions?: number
  fitItems: number
  elapsedMs: number
}
/** Only the active project's effective switches. Never forward a bank configuration or connection string. */
export type ProjectMemoryRetrievalSettings = {
  graph: boolean
  reranking: boolean
  local: 'off' | 'lexical' | 'apple'
}

/** No query, source text or connection details cross into the settings panel. */
export type DiscussionSearchStats = {
  primary: 'hits' | 'empty' | 'timeout' | 'failed'
  fallback: 'unused' | 'hits' | 'empty' | 'timeout' | 'failed'
  elapsedMs: number
  returned: number
  withheld?: number
  sourceMatch?: true
}

export type ProjectMemoryStatus = {
  feedback?: { passed:number; failed:number; isolated:number }
  lastSearch?: DiscussionSearchStats
  standingAgreement?: StandingAgreement
  lastRecall?: ProjectMemoryRecallStats
  projectId: string
  configured: boolean
  enabled: boolean
  transportAvailable: boolean
  pairedProject: boolean
  endpoint: string
  providerId: string | null
  bankId: string | null
  /**
   * Hindsight's model calls come back through this loopback relay. The token is never sent to
   * the renderer; `tokenFile` is where the user copies it from for the Hindsight deployment.
   */
  relay: { port: number; running: boolean; tokenFile: string | null; hindsightBaseUrl: string }
  counts: Partial<Record<ProjectMemoryDocumentStatus, number>>
  /** One entry per source: a conversation is listed once, however many segments it has. */
  recent: Array<Pick<ProjectMemoryDocument, 'id' | 'sourceKind' | 'title' | 'status' | 'updatedAt' | 'lastError' | 'lastRelayFailure'>>
  /** Segments of earlier long conversations still waiting to be sent again, a few per run. */
  conversationBackfill?: { remainingSegments: number }
  unavailableReason?: string
}
/** Hindsight's memory types: consolidated observations, facts about the project, and what agents did. */
export type ProjectMemoryKind = 'observation' | 'world' | 'experience'
export const PROJECT_MEMORY_KINDS: readonly ProjectMemoryKind[] = ['observation', 'world', 'experience']
export const PROJECT_MEMORY_PAGE_SIZE = 50
export const PROJECT_MEMORY_MAX_EDIT_BYTES = 4_000
export type ProjectMemoryItem = {
  expectedRevision?: string
  review?: Pick<ProjectMemoryReview, 'version' | 'state' | 'reason' | 'expiresAt' | 'reviewedAt'> & { expired: boolean; changed: boolean }
  /** Hindsight's memory id. */
  id: string
  kind: ProjectMemoryKind
  text: string
  date?: string
  editedAt?: string
  source?: { documentId: string; sourceKind: ProjectMemorySourceKind; title: string }
}
export type ProjectMemoryPage = { items: ProjectMemoryItem[]; total: number; offset: number; limit: number }
export type ListProjectMemoriesInput = { projectId: string; kind: ProjectMemoryKind; query?: string; offset?: number }
export type ProjectMemoryTarget = { projectId: string; memoryId: string; expectedRevision: string }
export type UpdateProjectMemoryInput = ProjectMemoryTarget & { text: string }
export type ForgetProjectMemoryInput = ProjectMemoryTarget
export type ReviewProjectMemoryInput = ProjectMemoryTarget & { action: 'confirm' | 'quarantine' }
/** `documentId` is DevFlow's local document id, as listed in the status. */
export type ForgetProjectMemorySourceInput = { projectId: string; documentId: string }
export type ClearProjectMemoryInput = { projectId: string; bankId: string; confirm: 'clear' }
export type ConfigureProjectMemoryInput = {
  projectId: string; enabled: boolean; endpoint: string; providerId: string
  /** Omitted keeps the saved key; an empty string removes it. */
  apiKey?: string
}

/**
 * Knowledge pages: Hindsight mental models that summarize what the project's memory holds. Hindsight
 * rewrites each page after consolidation (at most every six hours, editing only what changed) or when
 * the user refreshes it; each rewrite is a model call charged like extraction (about 0.8 US cents per
 * page with DeepSeek Flash, measured 2026-10-29). Editing or forgetting
 * memory empties the pages first, so they never show what was removed. Pages are for the user to
 * read; prompts use recalled memories, except the short "essentials" page, which every coding brief
 * includes so that conventions the request never mentions still apply (validated 2026-10-31).
 */
export type ProjectKnowledgePageId = 'essentials' | 'conventions' | 'decisions' | 'pitfalls' | 'preferences'
export const PROJECT_KNOWLEDGE_PAGE_REFRESH_SECONDS = 6 * 60 * 60
/** The essentials page as the coding brief includes it, at most; longer pages are cut at a line. */
export const PROJECT_MEMORY_ESSENTIALS_MAX_BYTES = 2_500
export const PROJECT_KNOWLEDGE_PAGES: ReadonlyArray<{ id: ProjectKnowledgePageId; title: string; query: string; maxTokens?: number }> = [
  { id: 'essentials', title: '每个任务都适用的约定', maxTokens: 700,
    query: '列出本项目每个开发任务都必须遵守的约定和用户偏好：代码注释的语言、答复的语言与详略、提交信息格式、样式方案、必须运行的测试命令、目录分工等。每条一行，写成「- 规则」，只写记忆中有依据且仍然有效的；后来改过的只写最新的。只写对所有任务都适用的规则，不写某个功能的具体数值、排查过程或历史。最多 15 条。只输出规则列表，不写其他段落。用中文。' },
  { id: 'conventions', title: '约定与命令',
    query: '总结本项目的编码约定、目录与模块分工、构建/测试/运行命令和环境要求。按主题分节，用中文。只写记忆中有依据的内容，没有依据的不写。' },
  { id: 'decisions', title: '决策与原因',
    query: '列出本项目已经做出的技术和产品决策，每条写明原因。已被后来的决定取代的，写明新决定并标注旧决定已取代。用中文，只写记忆中有依据的内容。' },
  { id: 'pitfalls', title: '问题与解决办法',
    query: '总结本项目遇到过的问题、失败和陷阱，以及解决或避免的办法。区分 DevFlow 运行验证过的结果（HOST_VERIFIED）和 Agent 自己的说法。用中文，只写记忆中有依据的内容。' },
  { id: 'preferences', title: '用户偏好',
    query: '总结用户明确表达过的偏好：沟通方式（答复语言、详略、说明顺序）、工作方式和代码风格。只写用户自己说过的，用中文。' },
]
export type ProjectKnowledgePage = {
  contextReview?: { expectedRevision: string; approved: boolean; expiresAt?: string }
  id: ProjectKnowledgePageId
  title: string
  /** Markdown written by Hindsight; empty until the first refresh that found memories. */
  content: string
  refreshedAt?: string
  /** The latest refresh failed; the previous content is kept. */
  failedAt?: string
  /** New memories arrived after the last refresh. */
  stale: boolean
}
export type ProjectKnowledgePages = { projectId: string; pages: ProjectKnowledgePage[]; unavailableReason?: string }
export type RefreshProjectKnowledgePageInput = { projectId: string; pageId: ProjectKnowledgePageId }

/** Instructions written into the project's memory bank (Hindsight best practice: specific missions). */
export const PROJECT_MEMORY_MISSIONS = {
  retain: [
    'This bank is the long-term memory of one software project developed with DevFlow.',
    'Extract durable, reusable knowledge: project conventions and coding patterns, technical and product decisions with their reasons,',
    'build, test and run commands, environment facts, pitfalls and how they were resolved, the user\'s stated preferences,',
    'and what changed in each development task. Keep the conditions and the outcome of every lesson.',
    'Ignore greetings, small talk, progress chatter and one-off transient states.',
    'In discussions, keep what the user asks, decides and prefers; skip the assistant\'s acknowledgements and restatements.',
    'When the user changes an earlier decision, record the new decision and that it replaces the old one.',
    'A coding agent saying it "fixed" something or that "tests pass" is a claim: record it as that agent\'s claim.',
    'Only results marked HOST_VERIFIED are facts verified by DevFlow.',
    'Commit messages record what a change did and why, in its author\'s words; keep the reason and the date.',
    'Write each fact in the language of its source; keep Chinese text in Chinese.',
  ].join(' '),
  observations: [
    'Consolidate durable project knowledge: conventions, decisions and their rationale, recurring pitfalls, verified commands and user preferences.',
    'Prefer facts verified by DevFlow over agent claims. When newer evidence or a later user decision contradicts an older belief, update that belief to the newer one instead of keeping both.',
    'Ignore transient task states.',
  ].join(' '),
  reflect: 'You are a senior engineer on this project. Answer from past decisions, conventions and verified results; say when memory is uncertain or may be outdated.',
} as const

const DOCUMENT_ID = /^[a-z][a-z0-9_-]{0,40}:[A-Za-z0-9._:-]{1,200}$/u
export function isValidProjectMemoryDocumentInput(input: ProjectMemoryDocumentInput): boolean {
  return DOCUMENT_ID.test(input.documentId) && PROJECT_MEMORY_SOURCE_KINDS.includes(input.sourceKind) &&
    (input.hostTests === undefined || (input.sourceKind === 'coding_run' && !!input.hostTests &&
      [input.hostTests.passed, input.hostTests.failed].every(count => Number.isSafeInteger(count) && count >= 0 && count <= 10000))) &&
    Boolean(input.sourceId) && input.sourceId.length <= 200 && Boolean(input.title.trim()) && input.title.length <= 300 &&
    Boolean(input.payload.trim()) && utf8ByteLength(input.payload) <= PROJECT_MEMORY_MAX_DOCUMENT_BYTES &&
    Boolean(input.context.trim()) && input.context.length <= 1_000 && input.tags.length <= 8 &&
    input.tags.every((tag) => /^[a-z][a-z0-9_-]{0,30}:[A-Za-z0-9._-]{1,120}$/u.test(tag)) &&
    Number.isFinite(Date.parse(input.occurredAt)) &&
    (input.notBefore === undefined || Number.isFinite(Date.parse(input.notBefore)))
}
export function validateProjectMemoryDocumentInput(input: ProjectMemoryDocumentInput): void {
  if (!isValidProjectMemoryDocumentInput(input)) throw new Error('Invalid project memory document')
}
