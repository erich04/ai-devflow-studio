// Specific to the fixed synthetic PR cases. A narrow check, not a general evaluator of meaning.
export function scoreReview(scenario, findings) {
  const observed = {
    browserGap: findings.some((f) => /浏览器|browser/i.test(f.text) && f.assessment === 'gap'),
    historicalObjection: findings.some((f) => /未定稿|尚未敲定|未决策|未做决定|未形成定论/.test(f.text)),
    signedConflict: findings.some(
      (f) =>
        f.assessment === 'conflicting_decision' &&
        f.sources?.includes('design-v3') &&
        f.sources.includes('run-request'),
    ),
  }
  const ok =
    observed.browserGap && !observed.historicalObjection && observed.signedConflict === (scenario === 'conflict')
  return { observed, ok }
}
