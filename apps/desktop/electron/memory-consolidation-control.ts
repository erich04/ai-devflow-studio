import {
  resumeConsolidation,
  type BankPort,
  type BankRecovery,
  type BankSnapshot,
} from './memory-consolidation-recovery'

type Request = { projectId: string } & ({ action: 'inspect' } | { action: 'resume'; expected: BankSnapshot })
export type ConsolidationApi = (input: Request) => Promise<{ snapshot?: BankSnapshot; result?: BankRecovery }>

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
export function parseConsolidationRequest(raw: unknown): Request {
  const bad = () => new Error('无效的记忆整合请求。')
  if (
    !record(raw) ||
    typeof raw.projectId !== 'string' ||
    !raw.projectId.trim() ||
    raw.projectId.length > 240 ||
    raw.projectId.includes('\0')
  )
    throw bad()
  const projectId = raw.projectId
  if (raw.action === 'inspect' && Object.keys(raw).length === 2) return { action: 'inspect', projectId }
  const s = raw.expected
  if (
    raw.action !== 'resume' ||
    Object.keys(raw).length !== 3 ||
    !record(s) ||
    Object.keys(s).length !== 4 ||
    typeof s.revision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(s.revision) ||
    ![s.failed, s.pending, s.active].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  )
    throw bad()
  return {
    projectId,
    action: 'resume',
    expected: { revision: s.revision, failed: Number(s.failed), pending: Number(s.pending), active: Number(s.active) },
  }
}

export function consolidationControl(open: (projectId: string) => Promise<BankPort>): ConsolidationApi {
  const inFlight = new Set<string>()
  return async (raw) => {
    const input = parseConsolidationRequest(raw)
    if (input.action === 'inspect') return { snapshot: await (await open(input.projectId)).inspect() }
    if (inFlight.has(input.projectId)) throw Error('此项目的整合重试正在进行。')
    inFlight.add(input.projectId)
    try {
      const port = await open(input.projectId)
      return { result: await resumeConsolidation(port, input.expected) }
    } finally {
      inFlight.delete(input.projectId)
    }
  }
}
