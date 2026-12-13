import {
  canonicalExecutionJson,
  digestExecutionJson,
  executionChoice,
  executionIdentifier,
  executionRecord,
  publicAcceptanceText,
} from '@ai-devflow/shared'
import { compileDeliveryPlan, deliveryTarget, type RunExample } from './verified-delivery'
import { checkProbe, serviceExpected, type ServiceProbe } from './service-checks'

const afterFormat = {
  api: 'a JSON object with exactly status (integer) and body (JSON value)',
  browser: 'a string of rendered text',
  unit: 'the exact JSON return value',
}
type Intent = {
  id: string
  afterFormat: string
  kind: 'change' | 'regression'
  requirement: string
  layer: ServiceProbe['layer']
}
export type ServiceProposer = (prompt: { contract: string; cases: Intent[] }) => Promise<unknown>

function exact(value: unknown, allowed: string[]) {
  const row = executionRecord(value)
  if (Object.keys(row).some((key) => !allowed.includes(key))) throw new Error('Unknown service draft field')
  return row
}

// The operator fixes every endpoint, function, HTML control and file mapping.
// Generated data fills a single text input. It never selects what to execute.
function binding(raw: unknown, files: string[]) {
  const row = executionRecord(raw)
  const layer = executionChoice(row.layer, ['unit', 'api', 'browser'] as const, 'service layer')
  const keys =
    layer === 'unit'
      ? ['file', 'symbol']
      : layer === 'api'
        ? ['method', 'path', 'field']
        : ['path', 'field', 'submit', 'action', 'result']
  exact(row, ['paths', 'layer', 'example', ...keys])
  if (!Array.isArray(row.paths) || !row.paths.length) throw new Error('Missing target files')
  const paths = row.paths.map((name) => {
    if (typeof name !== 'string' || !files.includes(name)) throw new Error('Unknown target file')
    return name
  })
  if (new Set(paths).size !== paths.length) throw new Error('Duplicate target files')
  function probe(value: string): ServiceProbe {
    if (layer === 'unit') {
      const unit = checkProbe({ layer, file: row.file, symbol: row.symbol, args: [value] }, files)
      if (unit.layer !== 'unit' || !paths.includes(unit.file)) throw new Error('Unit target missing from impact map')
      return unit
    }
    if (layer === 'api') {
      if (
        typeof row.path !== 'string' ||
        row.path.includes('?') ||
        typeof row.field !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(row.field)
      )
        throw new Error('Expected a fixed API route and one field')
      const parameter = { [row.field]: value }
      return checkProbe(
        row.method === 'GET'
          ? { layer, method: row.method, path: row.path + '?' + new URLSearchParams(parameter) }
          : { layer, method: row.method, path: row.path, body: parameter },
        files,
      )
    }
    return checkProbe(
      {
        layer,
        path: row.path,
        result: row.result,
        form: { field: row.field, value, submit: row.submit, action: row.action },
      },
      files,
    )
  }
  probe('')
  return { layer, paths, probe, example: row.example }
}

function materialize(caseId: string, target: ReturnType<typeof binding>, raw: unknown) {
  const supplied = exact(raw, ['input', 'after'])
  try {
    const probe = target.probe(publicAcceptanceText(supplied.input, 1024))
    const expected = publicAcceptanceText(serviceExpected(probe, supplied.after), 8192)
    return { probe, paths: target.paths, after: JSON.parse(expected) as unknown }
  } catch {
    const type = supplied.after === null ? 'null' : Array.isArray(supplied.after) ? 'array' : typeof supplied.after
    throw new Error(
      caseId +
        ' requires a bounded public input string and ' +
        afterFormat[target.layer] +
        ' as after (received ' +
        type +
        ').',
    )
  }
}

/** Produce only an operator draft. The independent verifier will reproduce the
 * baseline again if the operator reviews and publishes this plan. */
export async function draftServiceAcceptance(value: unknown, run: RunExample, suggest?: ServiceProposer) {
  const input = exact(JSON.parse(canonicalExecutionJson(value)), [
    'version',
    'orgId',
    'projectId',
    'entry',
    'files',
    'contract',
    'knowledge',
    'criteria',
  ])
  if (input.version !== 2 || !Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 12)
    throw new Error('Invalid service brief')
  const target = deliveryTarget(input)
  const contract = publicAcceptanceText(input.contract, 4096).trim()
  if (!contract) throw new Error('Missing service contract')
  const ids = new Set<string>(),
    pending: Intent[] = []
  const chosen = new Map<string, ReturnType<typeof materialize>>()
  let size = 0
  const rows = input.criteria.map((raw) => {
    const row = exact(raw, ['id', 'requirement', 'kind', 'targets'])
    const id = publicAcceptanceText(executionIdentifier(row.id, 'criterion'), 60)
    const requirement = publicAcceptanceText(row.requirement, 2048).trim()
    const kind = executionChoice(row.kind, ['change', 'regression'] as const, 'kind')
    if (!requirement || ids.has(id) || !Array.isArray(row.targets) || !row.targets.length)
      throw new Error('Invalid draft criterion')
    ids.add(id)
    const targets = row.targets.map((sample, index) => {
      if (++size > 24) throw new Error('Too many service tests')
      const fixed = binding(sample, Object.keys(target.files))
      const caseId = id + '.' + (index + 1)
      if (fixed.example === undefined)
        pending.push({ id: caseId, layer: fixed.layer, requirement, kind, afterFormat: afterFormat[fixed.layer] })
      else chosen.set(caseId, materialize(caseId, fixed, fixed.example))
      return { caseId, fixed }
    })
    return { id, requirement, kind, targets }
  })
  if (!rows.some((row) => row.kind === 'change')) throw new Error('Expected at least one change')
  if (pending.length) {
    if (!suggest) throw new Error('Missing examples require explicit drafting')
    const proposal = exact(await suggest({ contract, cases: structuredClone(pending) }), ['cases'])
    if (!Array.isArray(proposal.cases) || proposal.cases.length !== pending.length)
      throw new Error('Draft must cover all open cases')
    const remaining = new Map(rows.flatMap((row) => row.targets.map((t) => [t.caseId, t.fixed] as const)))
    for (const item of proposal.cases) {
      const result = exact(item, ['id', 'input', 'after'])
      const id = executionIdentifier(result.id, 'case')
      const fixed = remaining.get(id)
      if (!fixed || chosen.has(id)) throw new Error('Unknown or duplicate draft case')
      chosen.set(id, materialize(id, fixed, { input: result.input, after: result.after }))
    }
  }
  const probes = new Set([...chosen.values()].map((item) => canonicalExecutionJson(item.probe)))
  if (probes.size !== size) throw new Error('Repeat inputs cannot establish distinct service checks')
  const criteria = []
  for (const { id, requirement, kind, targets } of rows) {
    const examples = []
    for (const { caseId } of targets) {
      const item = chosen.get(caseId)!
      const observation = await run(target.files, target.entry, [], item.probe)
      if (
        observation.timedOut ||
        observation.truncated ||
        observation.invalidUtf8 ||
        observation.exitCode !== 0 ||
        observation.stderr
      )
        throw new Error('No complete baseline for ' + caseId)
      let before: unknown
      try {
        before = JSON.parse(observation.stdout)
        publicAcceptanceText(serviceExpected(item.probe, before), 8192)
      } catch {
        throw new Error('No valid baseline for ' + caseId)
      }
      if ((canonicalExecutionJson(before) === canonicalExecutionJson(item.after)) !== (kind === 'regression'))
        throw new Error(caseId + ' does not demonstrate the requested ' + kind + ' against this baseline')
      examples.push({ ...item, before })
    }
    criteria.push({ id, requirement, layers: [...new Set(examples.map((row) => row.probe.layer))], examples })
  }
  const draft = { version: 2, ...target, criteria }
  if (Buffer.byteLength(JSON.stringify(draft, null, 2) + '\n') > 1_048_576) throw new Error('Draft too large')
  const compiled = compileDeliveryPlan(draft)
  return {
    draft,
    planDigest: await digestExecutionJson(draft),
    cases: compiled.cases.map(({ id, kind, probe }) => ({ id, kind, layer: probe!.layer })),
  }
}
