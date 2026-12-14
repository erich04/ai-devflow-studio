// Delta is right minus left over the entire planned cohort. A partial comparison cannot establish a gain.
export function pairedComparison(ids, rows, left, right, success) {
  const trials = new Map(rows.map((r) => [r.scopeId, r]))
  const counts = { both: 0, leftOnly: 0, rightOnly: 0, neither: 0, missing: 0 }
  for (const id of ids) {
    const a = trials.get(id + '/' + left),
      b = trials.get(id + '/' + right)
    if (!a || !b) {
      counts.missing++
      continue
    }
    if (a.provider !== b.provider || a.model !== b.model) throw Error('Comparison model mismatch')
    if (success(a)) {
      if (success(b)) counts.both++
      else counts.leftOnly++
    } else if (success(b)) counts.rightOnly++
    else counts.neither++
  }
  return {
    ...counts,
    delta: counts.missing || !ids.length ? null : (counts.rightOnly - counts.leftOnly) / ids.length,
  }
}

const verified = (r) => r.delivery === 'managed' && r.claimedCompleted && r.independentPassed
const outcomes = {
  verified,
  independent: (r) => r.independentPassed,
  crossFile: (r) => verified(r) && r.files.production >= 2,
  effectiveTest: (r) => r.effectiveTests,
  prReady: (r) => r.prReady,
  privateOnly: (r) => Boolean(r.privateReplay?.passesReference) && !verified(r),
}
function pair(tasks, rows, a, b) {
  const ids = tasks.map((t) => t.id)
  return Object.fromEntries(
    Object.entries(outcomes).map(([name, predicate]) => [name, pairedComparison(ids, rows, a, b, predicate)]),
  )
}
function stopCounts(rows) {
  return Object.fromEntries(
    [...new Set(rows.map((r) => r.variant))].map((variant) => {
      const selected = rows.filter((r) => r.variant === variant)
      const reasons = [...new Set(selected.map((r) => r.stop))].sort()
      return [
        variant,
        Object.fromEntries(reasons.map((reason) => [reason, selected.filter((t) => t.stop === reason).length])),
      ]
    }),
  )
}
function historicalMetrics(tasks, rows, limits) {
  const complex = tasks.filter((t) => limits.complexCategories.includes(t.category))
  const paired = pair(complex, rows, 'v2', 'v3')
  const v3 = rows.filter((r) => r.variant === 'v3')
  const passed = v3.filter((r) => r.independentPassed).length
  const complete = tasks.length > 0 && v3.length === tasks.length
  const costsKnown = v3.every((r) => r.provider !== 'loopback' && r.costUsd !== null)
  const meanCostUsd = complete && passed && costsKnown ? v3.reduce((sum, r) => sum + r.costUsd, 0) / passed : null
  const durations = v3.map((r) => r.durationMs).sort((a, b) => a - b)
  const medianDurationMs = complete ? durations[Math.floor(durations.length / 2)] : null
  const falseClaims = v3.filter((r) => r.claimedCompleted && !r.independentPassed).length
  const gain = paired.independent.delta
  return {
    v2ToV3: pair(tasks, rows, 'v2', 'v3'),
    opencodeToV3: pair(tasks, rows, 'opencode', 'v3'),
    complexTasks: complex.length,
    complex: paired,
    meanCostUsd,
    medianDurationMs,
    gates: {
      qualification: tasks.length >= limits.minimumQualifiedTasks,
      falseSuccess: complete ? falseClaims <= limits.falseSuccessMaximum : null,
      complexGain: gain === null ? null : gain >= limits.complexV3AbsolutePassRateGainOverV2,
      medianDuration: medianDurationMs === null ? null : medianDurationMs <= limits.maxMedianV3DurationMs,
      knownUnitCost:
        meanCostUsd === null ? null : meanCostUsd <= limits.maxMeanV3CostPerIndependentlyPassedTaskUsd,
    },
  }
}
export function compareCohorts(plan, rows) {
  const held = plan.tasks.filter((t) => t.id.startsWith('repo-'))
  const historical = plan.tasks.filter((t) => t.id.startsWith('devflow-history-'))
  return {
    schemaVersion: 1,
    releaseReady: false,
    holdout: { oldToNew: pair(held, rows, 'old', 'new'), opencodeToNew: pair(held, rows, 'opencode', 'new') },
    historical: historicalMetrics(historical, rows, plan.fullReleaseGates),
    stops: {
      holdout: stopCounts(rows.filter((r) => r.taskId.startsWith('repo-'))),
      historical: stopCounts(rows.filter((r) => r.taskId.startsWith('devflow-history-'))),
    },
  }
}
