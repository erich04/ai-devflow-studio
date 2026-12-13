export type RetainedSlice = {
  payload: string
  status: string
  sourceKind: string
  projectId: string
  ownerUserId: string
  bankId: string
  retainedAt?: string
}
type Scope = Pick<RetainedSlice, 'projectId' | 'ownerUserId' | 'bankId'>
const MAX_DOCS = 32
const MAX_PAYLOAD_UNITS = 49152
const MIN_NEEDLE_UNITS = 2
const MAX_NEEDLE_UNITS = 120
function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
function isParseableTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  return Number.isFinite(Date.parse(value))
}
function userMessageContains(payload: string, needle: string): boolean {
  if (payload.length > MAX_PAYLOAD_UNITS) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return false
  }
  if (!Array.isArray(parsed)) return false
  let matched = false
  for (const message of parsed) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return false
    const role = (message as { role?: unknown }).role
    const content = (message as { content?: unknown }).content
    if (role !== 'user' && role !== 'assistant') return false
    if (typeof content !== 'string') return false
    if (role === 'user' && content.includes(needle)) matched = true
  }
  return matched
}
// Only a diagnostic bit. Never promote raw conversation text to a fact.
export function retainedUserMatch(scope: Scope, docs: readonly RetainedSlice[], needle: string): boolean {
  if (typeof needle !== 'string') return false
  const trimmed = needle.trim()
  if (trimmed.length < MIN_NEEDLE_UNITS || trimmed.length > MAX_NEEDLE_UNITS) return false
  if (!isNonBlank(scope.projectId) || !isNonBlank(scope.ownerUserId) || !isNonBlank(scope.bankId)) return false
  const limit = Math.min(docs.length, MAX_DOCS)
  for (let index = 0; index < limit; index += 1) {
    const doc = docs[index]
    if (typeof doc !== 'object' || doc === null) continue
    if (doc.projectId !== scope.projectId) continue
    if (doc.ownerUserId !== scope.ownerUserId) continue
    if (doc.bankId !== scope.bankId) continue
    if (doc.sourceKind !== 'conversation') continue
    if (doc.status !== 'retained') continue
    if (!isParseableTimestamp(doc.retainedAt)) continue
    if (typeof doc.payload !== 'string') continue
    if (userMessageContains(doc.payload, trimmed)) return true
  }
  return false
}
