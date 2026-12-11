import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { EvidenceSource } from './memory-ablation'
import { normalizeTargetPath } from './source-conflict-eval.js'

interface Snippet {
  path: string
  digest: string
  excerpt: string
  score: number
}

const stopWords = new Set('a an and are as at be by for from if in into is it of on or that the to when with'.split(' '))
function tokens(text: string): string[] {
  const words = text.match(/[\p{L}\p{N}_$]+/gu) ?? []
  return words.flatMap(word => {
    const full = word.toLowerCase()
    const parts = word.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase().split(/[\s_$]+/u)
    return [full, ...parts.filter(part => part !== full)]
  }).filter(term => term.length > 1 && !stopWords.has(term))
}

interface RetrievalOptions {
  prompt: string
  authorizedSources: readonly EvidenceSource[]
  workspaceRoot: string
  topK: number
  /** With a frozen suite, exclude drifted revisions and report the evidence gap. */
  onDigestMismatch?: (path: string) => void
}

/** One best passage per authorized file. IDF and length normalization use the passage corpus. */
export async function retrieveAuthorizedWorkspaceSources(options: RetrievalOptions): Promise<Snippet[]> {
  const { prompt, authorizedSources, workspaceRoot, topK } = options
  if (!Number.isSafeInteger(topK) || topK < 0) throw new RangeError('Invalid retrieval depth')
  const root = await realpath(workspaceRoot)
  const query = new Set(tokens(prompt))
  const passages = []
  const documentFrequency = new Map<string, number>()
  let totalLength = 0
  for (const { path, digest: expected } of authorizedSources) {
    const key = normalizeTargetPath(path)
    if (!key) throw new Error('Unsafe workspace path: ' + path)
    const file = await realpath(resolve(root, key))
    const rel = relative(root, file)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('Path escapes workspace: ' + path)
    if (!(await stat(file)).isFile()) throw new Error('Expected workspace file: ' + path)
    const bytes = await readFile(file)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (expected !== undefined && digest !== expected) {
      if (!options.onDigestMismatch) throw new Error('SHA-256 mismatch: ' + path)
      options.onDigestMismatch(path)
      continue
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const filename = new Set(tokens(basename(key)))
    // Overlap captures signatures and their bodies across chunk boundaries, including long single lines.
    for (let offset = 0; offset < content.length; offset += 1400) {
      const excerpt = content.slice(offset, offset + 1800)
      const words = tokens(excerpt)
      const tf = new Map<string, number>()
      for (const word of words) if (query.has(word)) tf.set(word, (tf.get(word) ?? 0) + 1)
      for (const word of tf.keys()) documentFrequency.set(word, 1 + (documentFrequency.get(word) ?? 0))
      passages.push({ path, digest, excerpt, tf, filename, length: words.length })
      totalLength += words.length
      if (offset + 1800 >= content.length) break
    }
  }
  const best = new Map<string, Snippet>()
  const averageLength = totalLength / passages.length || 1
  for (const { path, digest, excerpt, tf, filename, length } of passages) {
    let score = 0
    for (const term of query) {
      const df = documentFrequency.get(term) ?? 0
      const idf = Math.log1p((passages.length - df + 0.5) / (df + 0.5))
      const frequency = tf.get(term) ?? 0
      score += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * length / averageLength))
      if (filename.has(term)) score += 1.5 * idf
    }
    if (!best.has(path) || score > best.get(path)!.score) best.set(path, { path, digest, score, excerpt })
  }
  return [...best.values()].sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).slice(0, topK)
}

// The fixture's engineering questions have bounded, English-language acceptance criteria.
// Every identifier and behavior in a row is required. keySymbols only supplies identifiers.
interface Rubric { identifiers: RegExp[]; behavior: RegExp[] }
const rubrics: Record<string, Rubric> = {
  'organization-membership': {
    identifiers: [/\borganization_memberships\b/i, /\borganization_id\b/i, /\b(auth_account_id|auth_accounts)\b/i],
    behavior: [/(join|filter|scope|bind|match|restrict|where).{0,100}organi[sz]ation/i, /per.organi[sz]ation|organi[sz]ation.specific|distinct.{0,40}(user|membership)|separate.{0,40}(user|membership)/i],
  },
  'delivery-lease': {
    identifiers: [/\b(expectedStateVersion|state_version)\b/, /\bstale_version\b/, /\b(delivery_attempt|deliveryAttempt)\b/],
    behavior: [/(check|compare|match|condition|guard|where).{0,90}version/i, /(reject|refuse|abort|fail).{0,80}(stale|replaced|mismatch|outdated)/i],
  },
  'hindsight-bank': {
    identifiers: [/\bknowledgeBank\b|df-k-/, /\b(contentDigest|readSelectedKnowledgeSource)\b/],
    behavior: [/project/i, /re-?read|readSelectedKnowledgeSource|read.{0,50}local/i,
      /(skip|discard|exclude|reject).{0,100}(differ|chang|mismatch|stale)/i],
  },
  compaction: {
    identifiers: [/\b(measurePromptSections|CodingContextReceipt|12[,_]?000)\b/],
    behavior: [/\bUTF-?8\b/i, /(verbatim|intact|exact|indivisible|unchanged).{0,100}(request|instruction)|(request|instruction).{0,100}(verbatim|intact|exact|indivisible|unchanged)/i, /instruction/i, /request/i, /(fail|reject|abort|stop).{0,120}(exceed|overflow|over budget|too large)/i],
  },
  'proxy-budget': {
    identifiers: [/\b(binding\.modelId|modelId)\b/, /\bgovernedModelCall\b/, /\bprojectId\b/],
    behavior: [/(reject|require|check|match).{0,120}model/i, /(admit|reserv|charg|meter|scope|budget|bind).{0,100}project/i],
  },
  'cost-reconciliation': {
    identifiers: [/\bmodel_cost_events\b/, /\bidempotency_key\b/, /\borganization_id\b/, /\bproject_id\b/],
    behavior: [/(append|insert).{0,80}(correction|reconcil|event)/i, /immutable|unchanged|preserve.{0,60}(attempt|settlement)|never (overwrite|update)/i, /unique|deduplicat|on conflict/i],
  },
  'clarification-revision': {
    identifiers: [/\brequireCurrentClarificationRevision\b/, /\bartifactId\b/, /\brevisionDigest\b/],
    behavior: [/(match|compare|check).{0,120}revision/i, /artifact.{0,12}(id|identity)/i, /digest/i,
      /\brevision\b/i, /(reject|throw|fail|abort).{0,70}(stale|mismatch|changed|missing)/i],
  },
  'sql-path-collation': {
    identifiers: [/\bgithub_delivery_changed_paths_are_bounded\b/, /distinct|jsonb_array_elements/i],
    behavior: [/API.{0,100}(order|sort|canonical)|(order|sort).{0,80}API/i, /(do not|don't|avoid|never|without|must not|no)\s+(?:\w+[ -]){0,6}(sort|order|collation)/i, /unique|distinct|duplicate/i],
  },
  'citation-reread': {
    identifiers: [/\bparseCurrentKnowledgeCitation\b/, /\bcontentHash\b/, /\bknowledgeSnapshotHash\b/],
    behavior: [/re-?read|refresh|reload|recheck/i, /(reject|fail|invalid|report).{0,100}(mismatch|differ|chang|stale)/i],
  },
  'request-recovery': {
    identifiers: [/\b(expectedVersion|ConfirmModelBudgetContinuation)\b/, /\b(settlementStatus|ModelBudgetContinuation|nextCallBoundUsd)\b/],
    behavior: [/(settle|replay.{0,40}(ledger|settlement)).{0,140}(before|then|first)/i, /unchanged|immutable|preserv.{0,60}(usage|settlement)|never (rewrite|overwrite)/i, /(confirm|validat|match|check).{0,110}version/i],
  },
  'ipc-actor': {
    identifiers: [/\bresolveTrustedCodingRequest\b|\bresolveTrustedWorkflowActor\b/, /\brequestedBy\b/, /\b(projectMemberships|canDecideCodingPermission)\b/],
    behavior: [/(match|check|verify|validate).{0,100}(persisted|runId)/i, /pairing/i, /membership/i,
      /(replace|override|derive|set|overwrite|ignore).{0,90}(requestedBy|actor|renderer)/i],
  },
  'attempt-limit': {
    identifiers: [/\bassertOpenCodeAttemptReservation\b/, /\bafterAttemptCount\b/],
    behavior: [/(?:default|limit|cap).{0,25}\b(three|3)\b|\b(three|3)[- ]attempt (?:limit|cap)/i,
      /(recount|recheck|count again|compare).{0,100}(reservation|count)/i, /(one|single|next|1) (additional |extra |more )?attempt/i],
  },
  'review-provenance': {
    identifiers: [/\bcontext_manifest\b/, /\bagent_reviews\b/],
    behavior: [/artifact.{0,40}(id|identit)/i, /revision/i, /digest/i,
      /(?:raw|bod(?:y|ies)|content).{0,50}(?:remain|stay|kept|stored|only).{0,45}(?:local|desktop|SQLite)|(?:keep|retain|store).{0,70}(?:raw|bod(?:y|ies)).{0,45}(?:local|desktop|SQLite)/i],
  },
  'credential-expiry': {
    identifiers: [/\bprovider_credential_expires_at\b/, /\bcredential_provider_expiry_confirmed\b/],
    behavior: [/(?:provider.{0,45}expir.{0,38}(?:plus|\+)\s*(?:interval\s*)?['"]?(?:two|2)\s*(?:s\b|seconds?)|(?:two|2)\s*(?:s\b|seconds?)\s+(?:past|after|beyond|following)\s+(?:the )?provider)/i,
      /provider.{0,70}(confirm|observ)|\bprovider_expiry_observed_at\b/i],
  },
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(s => typeof s === 'string' && s.trim())

export function assertGradableTask(taskId: string) {
  if (!Object.hasOwn(rubrics, taskId)) throw new Error('No live acceptance rubric for ' + taskId)
}

/** Pass only the evidence actually supplied to this arm. Keep unsupported citation events visible to the harness. */
export function gradeLiveAblationAnswer(taskId: string, response: unknown, suppliedSources: readonly EvidenceSource[]) {
  assertGradableTask(taskId)
  const rubric = rubrics[taskId]!
  const { answer, keySymbols, citedPaths } = record(response)
  const supplied = new Map(suppliedSources.map(s => [s.path, s.digest]))
  const paths = Array.isArray(citedPaths) ? citedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0) : []
  const citations: EvidenceSource[] = paths.map(path => {
    const digest = supplied.get(path)
    return digest && /^[0-9a-f]{64}$/u.test(digest) ? { path, digest } : { path }
  })
  const valid = typeof answer === 'string' && strings(keySymbols) && strings(citedPaths)
  const prose = valid ? answer.replace(/\s+/gu, ' ') : ''
  const terms = valid ? [prose, ...keySymbols].join(' ') : ''
  // A negated rejection contains the same identifiers and verbs as the required fence.
  const acceptsStale = /\b(?:never|do not|don't|must not|should not) (?:reject|discard|skip|exclude|fail) (?:the |a |an |on )?(?:stale|changed|mismatched|replaced|outdated)\b/i.test(prose)
  return { hiddenAcceptancePassed: valid && !acceptsStale && citations.every(c => c.digest !== undefined) &&
    rubric.identifiers.every(pattern => pattern.test(terms)) && rubric.behavior.every(pattern => pattern.test(prose)), citations }
}

export interface DeepSeekRates { inputMiss: number; inputHit: number; output: number }
const chatRates: DeepSeekRates = { inputMiss: 0.28, inputHit: 0.028, output: 0.42 }
function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}
export function parseDeepSeekUsage(value: unknown) {
  const usage = record(value)
  const input = tokenCount(usage.prompt_tokens), output = tokenCount(usage.completion_tokens)
  const rawHit = usage.prompt_cache_hit_tokens ?? record(usage.prompt_tokens_details).cached_tokens
  const rawMiss = usage.prompt_cache_miss_tokens
  let hit = tokenCount(rawHit), miss = tokenCount(rawMiss)
  if (input === null || (rawHit !== undefined && hit === null) || (rawMiss !== undefined && miss === null) ||
    (hit ?? 0) > input || (miss ?? 0) > input || (hit !== null && miss !== null && hit + miss !== input)) {
    hit = null; miss = null
  } else if (hit !== null) miss = input - hit
  else if (miss !== null) hit = input - miss
  return { input, output, hit, miss }
}
export function computeDeepSeekUsageCostUsd(usage: unknown, model: string, rates?: DeepSeekRates): number | null {
  const price = rates ?? (model === 'deepseek-chat' ? chatRates : null)
  if (!price) return null
  if (![price.inputHit, price.inputMiss, price.output].every(n => Number.isFinite(n) && n >= 0)) throw new RangeError('Invalid USD per million tokens')
  const { hit, miss, output } = parseDeepSeekUsage(usage)
  if (hit === null || miss === null || output === null) return null
  return (hit * price.inputHit + miss * price.inputMiss + output * price.output) / 1_000_000
}

export class LiveEvalBudgetGuard {
  readonly maxBudgetUsd: number
  private subtotal = 0
  private roundingError = 0
  private unknown = false
  constructor(limit: number | string = process.env.DEVFLOW_EVAL_MAX_BUDGET_USD ?? 2) {
    this.maxBudgetUsd = Number(limit)
    if (String(limit).trim() === '' || !Number.isFinite(this.maxBudgetUsd) || this.maxBudgetUsd < 0) throw new RangeError('Invalid live eval budget')
  }
  get spentUsd() { return this.unknown ? null : this.subtotal }
  assertCanCall() {
    if (this.unknown) throw new Error('Live eval budget unavailable: previous call cost is unknown')
    if (this.subtotal >= this.maxBudgetUsd) throw new Error('Live eval budget exhausted')
  }
  record(costUsd: number | null) {
    if (costUsd === null) this.unknown = true
    else {
      if (!Number.isFinite(costUsd) || costUsd < 0) throw new RangeError('Invalid trial cost')
      // Compensated summation keeps repeated decimal charges from slipping below the cutoff.
      const increment = costUsd - this.roundingError
      const next = this.subtotal + increment
      this.roundingError = (next - this.subtotal) - increment
      this.subtotal = next
    }
  }
}
