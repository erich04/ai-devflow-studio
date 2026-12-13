export type CalibrationInput = {
  tokens: number
  reportedTokens: number | null
  inputBudget: number
  softThreshold: number
  blockedBy: string | null
}
export type Calibration = {
  delta: number
  relativePct: number | null
  measured: 'normal' | 'soft' | 'hard'
  underestimatedPressure: boolean
}
type Pressure = 'normal' | 'soft' | 'hard'
const SEVERITY: Record<Pressure, number> = { normal: 0, soft: 1, hard: 2 }
function isCounter(value: number | null): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function pressureOf(tokens: number, softThreshold: number, inputBudget: number): Pressure {
  if (tokens > inputBudget) return 'hard'
  if (tokens >= softThreshold) return 'soft'
  return 'normal'
}
// Only a completed attempt with unambiguous provider usage is projected with reportedTokens.
export function requestCalibration(input: CalibrationInput): Calibration | null {
  if (input.blockedBy !== null) return null
  const { tokens, reportedTokens, inputBudget, softThreshold } = input
  if (reportedTokens === null) return null
  if (!isCounter(tokens) || !isCounter(reportedTokens)) return null
  if (!isCounter(inputBudget) || !isCounter(softThreshold)) return null
  if (inputBudget === 0 || softThreshold === 0) return null
  if (softThreshold > inputBudget) return null
  const delta = reportedTokens - tokens
  const relativePct = reportedTokens === 0 ? null : Math.round((delta / reportedTokens) * 1000) / 10
  const measured = pressureOf(reportedTokens, softThreshold, inputBudget)
  const estimated = pressureOf(tokens, softThreshold, inputBudget)
  return {
    delta,
    relativePct: relativePct === 0 ? 0 : relativePct,
    measured,
    underestimatedPressure: SEVERITY[measured] > SEVERITY[estimated],
  }
}
