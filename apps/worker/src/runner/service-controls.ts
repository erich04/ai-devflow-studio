import {
  acceptanceText,
  canonicalExecutionJson,
  digestExecutionJson,
  executionIdentifier,
  executionRecord,
  publicAcceptanceText,
} from '@ai-devflow/shared'
import type { DeliveryAttempt, FileSet } from './verified-delivery'

function strict(value: unknown, keys: string[]) {
  const row = executionRecord(value)
  if (Object.keys(row).some((name) => !keys.includes(name))) throw new Error('Unexpected control field')
  return row
}

// Local, operator-owned controls. The actual queue never reads or executes these variants.
export async function assessServiceTests(attempt: DeliveryAttempt, input: unknown) {
  const raw = strict(JSON.parse(canonicalExecutionJson(input)), ['candidate', 'mutations'])
  const candidate = executionRecord(raw.candidate)
  if (
    !Array.isArray(raw.mutations) ||
    !raw.mutations.length ||
    raw.mutations.length > 12 ||
    Object.values(candidate).some((file) => typeof file !== 'string')
  )
    throw new Error('Expected candidate and 1–12 mutations')
  const ids = new Set<string>()
  const variants = raw.mutations.map((item) => {
    const row = strict(item, ['id', 'file', 'before', 'after', 'detectBy'])
    const id = publicAcceptanceText(executionIdentifier(row.id, 'mutation'), 60)
    const file = acceptanceText(row.file, 180)
    const source = candidate[file]
    const before = acceptanceText(row.before, 8192),
      after = acceptanceText(row.after, 8192)
    if (
      ids.has(id) ||
      !Object.hasOwn(candidate, file) ||
      typeof source !== 'string' ||
      !before ||
      before === after ||
      source.indexOf(before) < 0 ||
      source.indexOf(before) !== source.lastIndexOf(before) ||
      !Array.isArray(row.detectBy) ||
      !row.detectBy.length ||
      new Set(row.detectBy).size !== row.detectBy.length
    )
      throw new Error('Require a unique mutation, one literal anchor and named checks')
    ids.add(id)
    const detectBy = row.detectBy.map((code) => executionIdentifier(code, 'case'))
    return { id, detectBy, files: { ...candidate, [file]: source.replace(before, () => after) } as FileSet }
  })
  const control = await attempt.check(candidate as FileSet, 'complete')
  if (control.status !== 'passed' || control.cases.some((item) => !item.layer))
    throw new Error('Known-good service control did not pass')
  const known = new Set(control.cases.map((item) => item.id))
  const seen = new Set<string>()
  for (const { files, detectBy } of variants) {
    const hash = await digestExecutionJson(files)
    if (seen.has(hash) || detectBy.some((id) => !known.has(id)))
      throw new Error('Duplicate mutation or unknown target check')
    seen.add(hash)
  }
  const mutations = []
  for (const { id, files, detectBy } of variants) {
    const proof = await attempt.check(files, 'complete')
    const failures = proof.cases.filter((row) => !row.passed)
    const signals = failures.filter((row) => row.reason === 'unexpected_result').map((row) => row.id)
    const outcome =
      proof.cases.length !== known.size || failures.some((row) => row.reason !== 'unexpected_result')
        ? 'invalid'
        : !signals.length
          ? 'survived'
          : detectBy.every((code) => signals.includes(code))
            ? 'detected'
            : 'wrong-signal'
    mutations.push({ id, detectBy, signals, outcome, executed: proof.cases.length })
  }
  const detected = mutations.filter((item) => item.outcome === 'detected').length
  return {
    passed: detected === mutations.length,
    planDigest: control.deliveryDigest,
    candidateDigest: await digestExecutionJson(candidate),
    controlsDigest: await digestExecutionJson(raw),
    detected,
    total: mutations.length,
    checks: control.cases.length,
    mutations,
  }
}
