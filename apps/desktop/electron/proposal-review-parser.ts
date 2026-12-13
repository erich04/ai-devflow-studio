export type ReviewFinding = { criterionId: string; status: 'covered' | 'missing' | 'contradiction'; reason: string }
export type ReviewFailure =
  | 'review_json'
  | 'review_envelope'
  | 'review_cardinality'
  | 'review_item'
  | 'review_unknown_id'
  | 'review_duplicate_id'
  | 'review_status'
  | 'review_reason'
type Parsed = { ok: true; findings: ReviewFinding[] } | { ok: false; reason: ReviewFailure }

const STATUSES: readonly string[] = ['covered', 'missing', 'contradiction']
const ROW_KEYS: readonly string[] = ['criterionId', 'status', 'reason']
const MAX_REASON = 2000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false
  }
  return true
}

function isNonBlank(value: string): boolean {
  return value.trim().length > 0
}

export function parseReviewBody(raw: string, expected: readonly string[]): Parsed {
  if (typeof raw !== 'string') return { ok: false, reason: 'review_json' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'review_json' }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'review_envelope' }
  if (!hasOnlyKeys(parsed, ['coverageReview'])) return { ok: false, reason: 'review_envelope' }
  const rows = parsed['coverageReview']
  if (!Array.isArray(rows)) return { ok: false, reason: 'review_envelope' }

  if (!Array.isArray(expected) || expected.length === 0) return { ok: false, reason: 'review_cardinality' }
  const expectedSet = new Set<string>()
  for (const id of expected) {
    if (typeof id !== 'string' || !isNonBlank(id)) return { ok: false, reason: 'review_cardinality' }
    if (expectedSet.has(id)) return { ok: false, reason: 'review_cardinality' }
    expectedSet.add(id)
  }
  if (rows.length !== expected.length) return { ok: false, reason: 'review_cardinality' }

  const findings: ReviewFinding[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!isPlainObject(row)) return { ok: false, reason: 'review_item' }
    if (!hasOnlyKeys(row, ROW_KEYS)) return { ok: false, reason: 'review_item' }
    const criterionId = row['criterionId']
    if (typeof criterionId !== 'string') return { ok: false, reason: 'review_item' }
    if (!expectedSet.has(criterionId)) return { ok: false, reason: 'review_unknown_id' }
    if (seen.has(criterionId)) return { ok: false, reason: 'review_duplicate_id' }
    seen.add(criterionId)
    const status = row['status']
    if (typeof status !== 'string' || !STATUSES.includes(status)) return { ok: false, reason: 'review_status' }
    const reason = row['reason']
    if (typeof reason !== 'string' || !isNonBlank(reason) || reason.length > MAX_REASON)
      return { ok: false, reason: 'review_reason' }
    findings.push({ criterionId, status: status as ReviewFinding['status'], reason })
  }
  return { ok: true, findings }
}

export const proposalReviewFailures = {
  review_tool: '模型没有返回唯一的提案核对工具调用',
  review_json: '工具参数无法解析为 JSON',
  review_envelope: '核对报告的外层结构不正确',
  review_cardinality: '核对结果数量与本版条件数不一致',
  review_item: '某项核对结果缺少条件编号或含有非约定字段',
  review_unknown_id: '核对结果引用了未知的条件编号',
  review_duplicate_id: '同一个条件编号出现多次',
  review_status: '某项核对结果的状态无法识别',
  review_reason: '某项说明缺失、为空或超过长度限制',
} satisfies Record<ReviewFailure | 'review_tool', string>

export function proposalReviewMessage(reason: string) {
  if (!Object.hasOwn(proposalReviewFailures, reason)) return
  return (
    '提案核对未完成，' +
    proposalReviewFailures[reason as keyof typeof proposalReviewFailures] +
    '。原提案仍保留，可单独重新核对。'
  )
}
