import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { resolveDeepSeekPricingSnapshot } from '../cost.js'
import type { EvidenceSource } from './memory-ablation'
import { normalizeTargetPath } from './source-conflict-eval.js'

export { requestInputTokenBound } from '../model-call-budget.js'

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

/** Bind the workspace once, including across model turns. */
export async function createWorkspaceReader(workspaceRoot: string) {
  const root = await realpath(workspaceRoot)
  return (path: string) => readWorkspaceFile(root, path)
}

/** Read exactly the regular file whose identity and workspace containment were verified. */
async function readWorkspaceFile(root: string, path: string): Promise<Buffer> {
  const key = normalizeTargetPath(path)
  if (!key) throw new Error('Unsafe workspace path: ' + path)
  const requested = resolve(root, key)
  const file = await realpath(requested)
  const inside = (target: string) => {
    const rel = relative(root, target)
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
  }
  if (!inside(file)) throw new Error('Path escapes workspace: ' + path)
  const expected = await lstat(file, { bigint: true })
  if (!expected.isFile()) throw new Error('Expected workspace file: ' + path)
  // Darwin's O_NOFOLLOW_ANY disallows symlinks in intermediate components of the
  // canonical path as well. On Linux /proc/self/fd names the actual opened inode.
  const noSymlink = process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)
  const handle = await open(file, constants.O_RDONLY | noSymlink | (constants.O_NONBLOCK ?? 0))
  try {
    const pinned = await handle.stat({ bigint: true })
    if (!pinned.isFile() || pinned.dev !== expected.dev || pinned.ino !== expected.ino ||
      await realpath(requested) !== file) throw new Error('Workspace file changed during open: ' + path)
    if (process.platform === 'linux' && !inside(await realpath('/proc/self/fd/' + handle.fd))) {
      throw new Error('Opened file escapes workspace: ' + path)
    }
    const current = await lstat(file, { bigint: true })
    if (!current.isFile() || current.dev !== pinned.dev || current.ino !== pinned.ino) throw new Error('Workspace file replaced: ' + path)
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

const passageGap = '\n[…]\n'
const excerptLimit = 3200
interface Passage { offset: number; text: string; score: number }

/** Keep high-scoring declarations, comparisons and call sites with the broader BM25 context.
 * Rank lines by query-term rarity within this file; an identifier can span several query terms.
 */
function symbolPassages(content: string, query: Set<string>): Passage[] {
  const lines = []
  const frequency = new Map<string, number>()
  let offset = 0
  for (const text of content.split('\n')) {
    const terms = new Set(tokens(text).filter(t => query.has(t)))
    for (const t of terms) frequency.set(t, (frequency.get(t) ?? 0) + 1)
    lines.push({ text, offset, terms })
    offset += text.length + 1
  }
  const best = new Map<string, Passage>()
  for (const { text, offset, terms } of lines) {
    if (!terms.size) continue
    const kind = /\b(?:function|class)\s+[\w$]+/u.test(text) ? 'declaration'
      : /!==|===|!=|==/u.test(text.split(/\b(?:throw|return)\b/u, 1)[0]!) ? 'comparison'
      : /\bawait\b/u.test(text) ? 'call' : undefined
    if (!kind) continue
    let score = 0
    for (const term of terms) score += Math.log1p(lines.length / frequency.get(term)!)
    if (score > (best.get(kind)?.score ?? 0)) best.set(kind, { offset, text: text.slice(0, 210), score })
  }
  return [...best.values()]
}

function excerptForFile(content: string, windows: Passage[], query: Set<string>): string {
  if (content.length <= excerptLimit) return content
  windows.sort((a, b) => b.score - a.score || a.offset - b.offset)
  const selected = [windows[0]!]
  const overlaps = (a: Passage, b: Passage) => a.offset < b.offset + b.text.length && b.offset < a.offset + a.text.length
  const next = windows.find(w => !overlaps(selected[0]!, w) && w.text !== selected[0]!.text)
  if (next) selected.push(next)
  const symbols = symbolPassages(content, query)
  for (const line of symbols) {
    if (!selected.some(w => overlaps(w, line))) selected.push(line)
  }
  selected.sort((a, b) => a.offset - b.offset)
  let room = excerptLimit - selected.reduce((n, w) => n + w.text.length, 0) - passageGap.length * (selected.length - 1)
  // Use remaining space for the implementation following a matched signature.
  for (const symbol of symbols) {
    const i = selected.indexOf(symbol)
    if (i < 0) continue
    const end = symbol.offset + symbol.text.length
    const more = content.slice(end, Math.min(end + room, selected[i + 1]?.offset ?? content.length))
    symbol.text += more
    room -= more.length
  }
  return selected.map(w => w.text).join(passageGap)
}

/** Rank files by their strongest BM25 passage. Excerpts stay in source order. */
export async function retrieveAuthorizedWorkspaceSources(options: RetrievalOptions): Promise<Snippet[]> {
  const { prompt, authorizedSources, workspaceRoot, topK } = options
  if (!Number.isSafeInteger(topK) || topK < 0) throw new RangeError('Invalid retrieval depth')
  const readSource = await createWorkspaceReader(workspaceRoot)
  const query = new Set(tokens(prompt))
  const files = []
  const documentFrequency = new Map<string, number>()
  let totalLength = 0, count = 0
  for (const { path, digest: expected } of authorizedSources) {
    const bytes = await readSource(path)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (expected !== undefined && digest !== expected) {
      if (!options.onDigestMismatch) throw new Error('SHA-256 mismatch: ' + path)
      options.onDigestMismatch(path)
      continue
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const windows = []
    // Two body windows plus three symbol lines and separators fit the excerpt limit.
    const windowSize = 1260
    for (let start = 0; start < content.length; start += 420) {
      const offset = Math.min(start, Math.max(0, content.length - windowSize))
      const text = content.slice(offset, offset + windowSize)
      const words = tokens(text)
      const tf = new Map<string, number>()
      for (const word of words) if (query.has(word)) tf.set(word, (tf.get(word) ?? 0) + 1)
      for (const word of tf.keys()) documentFrequency.set(word, 1 + (documentFrequency.get(word) ?? 0))
      windows.push({ offset, text, tf, length: words.length })
      totalLength += words.length
      count++
      if (offset + windowSize >= content.length) break
    }
    if (windows.length) files.push({ path, digest, content, windows })
  }
  const averageLength = totalLength / count || 1
  const idf = (term: string) => {
    const df = documentFrequency.get(term) ?? 0
    return Math.log1p((count - df + 0.5) / (df + 0.5))
  }
  const results = files.map(({ path, digest, content, windows }) => {
    const ranked = windows.map(({ offset, text, tf, length }) => {
      let score = 0
      for (const [term, n] of tf) score += idf(term) * n * 2.2 / (n + 1.2 * (0.25 + 0.75 * length / averageLength))
      return { offset, text, score }
    })
    let score = ranked.reduce((high, w) => Math.max(high, w.score), 0)
    for (const t of new Set(tokens(basename(path)))) if (query.has(t)) score += 1.5 * idf(t)
    return { path, digest, score, excerpt: excerptForFile(content, ranked, query) }
  })
  return results.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).slice(0, topK)
}

// The fixture's engineering questions have bounded, English-language acceptance criteria.
// Every identifier and behavior in a row is required. keySymbols only supplies identifiers.
interface Rubric { identifiers: RegExp[]; behavior: RegExp[] }
const rubrics: Record<string, Rubric> = {
  'organization-membership': {
    identifiers: [/\borganization_memberships\b/i, /\busers\b/i, /\bauth_accounts\b/i],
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
    identifiers: [/\b(measurePromptSections|CodingContextReceipt|CODING_BRIEF_MAX_BYTES|24[,_]?000)\b/],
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

export function missingRubricIdentifiers(taskId: string, text: string): string[] {
  assertGradableTask(taskId)
  return rubrics[taskId]!.identifiers.filter(pattern => !pattern.test(text)).map(pattern => pattern.source)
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
  const obsoleteBrief = taskId === 'compaction' && /\b12[,_]?000\b/u.test(prose) && !/\b24[,_]?000\b/u.test(prose) &&
    !/(?:shared|historical) default/iu.test(prose)
  return { hiddenAcceptancePassed: valid && !acceptsStale && !obsoleteBrief && citations.every(c => c.digest !== undefined) &&
    missingRubricIdentifiers(taskId, terms).length === 0 && rubric.behavior.every(pattern => pattern.test(prose)), citations }
}

export interface DeepSeekRates { inputMiss: number; inputHit: number; output: number }
// The eval's fixed legacy tariff applies only when the billed label is itself legacy.
// Canonical Flash/Pro responses use the versioned workspace catalog.
const legacyRates: DeepSeekRates = { inputMiss: 0.28, inputHit: 0.028, output: 0.42 }
function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}
export function parseDeepSeekUsage(value: unknown) {
  const usage = record(value)
  const input = tokenCount(usage.prompt_tokens), output = tokenCount(usage.completion_tokens)
  if (Object.hasOwn(usage, 'total_tokens') && (input === null || output === null ||
    tokenCount(usage.total_tokens) === null || usage.total_tokens !== input + output)) {
    return { input: null, output: null, hit: null, miss: null }
  }
  const details = record(usage.prompt_tokens_details)
  const hasHit = Object.hasOwn(usage, 'prompt_cache_hit_tokens')
  const rawHit = hasHit ? usage.prompt_cache_hit_tokens : details.cached_tokens
  const rawMiss = usage.prompt_cache_miss_tokens
  if (hasHit && Object.hasOwn(details, 'cached_tokens') && rawHit !== details.cached_tokens) {
    return { input, output, hit: null, miss: null }
  }
  let hit = tokenCount(rawHit), miss = tokenCount(rawMiss)
  if (input === null || (rawHit !== undefined && hit === null) || (rawMiss !== undefined && miss === null) ||
    (hit ?? 0) > input || (miss ?? 0) > input || (hit !== null && miss !== null && hit + miss !== input)) {
    hit = null; miss = null
  } else if (hit !== null) miss = input - hit
  else if (miss !== null) hit = input - miss
  return { input, output, hit, miss }
}
function ratesFor(model: string, override: DeepSeekRates | undefined, timestamp: string, worstCase: boolean): DeepSeekRates | null {
  if (override !== undefined) {
    if (!override || ![override.inputHit, override.inputMiss, override.output].every(n => Number.isFinite(n) && n >= 0)) {
      throw new RangeError('Invalid USD per million tokens')
    }
    return override
  }
  if (model === 'deepseek-chat' || model === 'deepseek-reasoner') return legacyRates
  if (!['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp'].includes(model)) return null
  const price = resolveDeepSeekPricingSnapshot({ providerId: 'deepseek', model, timestamp, worstCase })
  return price && { inputHit: price.cacheHitInputUsdPerMillion, inputMiss: price.cacheMissInputUsdPerMillion,
    output: price.outputUsdPerMillion }
}

export function computeDeepSeekUsageCostUsd(usage: unknown, model: string, rates?: DeepSeekRates,
  timestamp = new Date().toISOString()): number | null {
  const price = ratesFor(model, rates, timestamp, false)
  if (!price) return null
  const { hit, miss, output } = parseDeepSeekUsage(usage)
  if (hit === null || miss === null || output === null) return null
  const cost = (hit * price.inputHit + miss * price.inputMiss + output * price.output) / 1_000_000
  return Number.isFinite(cost) ? cost : null
}

export function reservedDeepSeekModels(model: string): readonly string[] {
  return model === 'deepseek-chat' || model === 'deepseek-reasoner' ? [model, 'deepseek-flash'] : [model]
}

export function maxDeepSeekCallCostUsd(inputBound: number, outputBound: number, model: string, timestamp: string, rates?: DeepSeekRates) {
  if (tokenCount(inputBound) === null || tokenCount(outputBound) === null || outputBound === 0) return null
  let bound = 0
  for (const name of reservedDeepSeekModels(model)) {
    const price = ratesFor(name, rates, timestamp, true)
    if (!price) return null
    bound = Math.max(bound, (inputBound * Math.max(price.inputHit, price.inputMiss) + outputBound * price.output) / 1_000_000)
  }
  return Number.isFinite(bound) ? bound : null
}

export function deepSeekEndpoint(base: string, proxy: boolean) {
  const url = new URL(base)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new Error('DeepSeek endpoint must use HTTPS or loopback HTTP without URL credentials, query or fragment')
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') + (proxy ? '/v1/llm/deepseek/chat/completions' : '/chat/completions')
  return url.href
}

export class LiveEvalBudgetExceeded extends Error {
  readonly code = 'LIVE_EVAL_BUDGET_EXCEEDED'
}

export class LiveEvalBudgetGuard {
  readonly maxBudgetUsd: number
  private subtotal = 0
  private roundingError = 0
  private unknown = false
  private calls = 0
  private inFlight = false
  constructor(limit: number | string = process.env.DEVFLOW_EVAL_MAX_BUDGET_USD ?? 2) {
    this.maxBudgetUsd = Number(limit)
    if (String(limit).trim() === '' || !Number.isFinite(this.maxBudgetUsd) || this.maxBudgetUsd < 0) throw new RangeError('Invalid live eval budget')
  }
  get spentUsd() { return this.unknown ? null : this.subtotal }
  get knownSpentUsd() { return this.subtotal }
  get callCount() { return this.calls }
  assertCanCall() {
    if (this.inFlight) throw new Error('Live eval budget already has a call in flight')
    if (this.unknown) throw new Error('Live eval budget unavailable: previous call cost is unknown')
    if (this.subtotal >= this.maxBudgetUsd) throw new LiveEvalBudgetExceeded('Live eval budget exhausted')
  }
  /** Reserve synchronously. Only this call's settlement can release its reservation. */
  beginCall(bound: number | null): (costUsd: number | null) => void {
    this.assertCanCall()
    if (bound === null || !Number.isFinite(bound) || bound < 0) throw new Error('Unknown worst-case DeepSeek call cost')
    if (this.subtotal + bound > this.maxBudgetUsd) throw new LiveEvalBudgetExceeded('Live eval call exceeds remaining budget')
    this.inFlight = true
    this.calls++
    let settled = false
    return costUsd => {
      if (settled) throw new Error('Live eval call already settled')
      settled = true
      try { this.record(costUsd) } finally { this.inFlight = false }
    }
  }
  private record(costUsd: number | null) {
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
