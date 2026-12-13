export type ReductionInput = {
  limitBytes: number
  minimumBytes: number
  bodyBytes: number
  requiredBytes?: number
}
export type BriefReduction = {
  cutBytes: number
  maxBodyBytes: number | null
  otherCuts: number
}
// The instruction and test command each contribute at least one byte.
export const MINIMUM_VARIABLE_BYTES = 2
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
export function briefReduction(input: ReductionInput): BriefReduction | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const { limitBytes, minimumBytes, bodyBytes, requiredBytes } = input
  if (!isCount(limitBytes) || limitBytes <= 0) return undefined
  if (!isCount(minimumBytes) || !isCount(bodyBytes)) return undefined
  if (bodyBytes > minimumBytes) return undefined
  const previewTotal = minimumBytes + MINIMUM_VARIABLE_BYTES
  if (!Number.isSafeInteger(previewTotal)) return undefined
  let total = previewTotal
  if (requiredBytes !== undefined) {
    if (!isCount(requiredBytes)) return undefined
    if (requiredBytes > total) total = requiredBytes
  }
  const excess = total - limitBytes
  const cutBytes = excess > 0 ? excess : 0
  const remainingBody = bodyBytes - cutBytes
  const maxBodyBytes = remainingBody > 0 ? remainingBody : null
  const removable = Math.max(0, bodyBytes - 1)
  const otherCuts = Math.max(0, cutBytes - removable)
  return { cutBytes, maxBodyBytes, otherCuts }
}
