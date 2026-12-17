import { redactSensitiveText } from './redaction'
import { WORK_REQUEST_BODY_MAX_LENGTH, WORK_REQUEST_TITLE_MAX_LENGTH } from './work-authority'

export type RepairReference = {
  stage: 'test' | 'accept'
  route: 'local' | 'team'
  projectId: string
  runId: string
  version: number
  revision: string
}

export type RepairPlan = RepairReference & {
  title: string
  commit?: string
  items: { type: 'criterion' | 'issue'; label: string; text: string }[]
  omitted?: number
  reviewUnavailable?: boolean
  approvalDigest?: string
}

export type RepairSelections = { reason: string; items: number[] }
export type RepairBrief = { title: string; request: string; text: string }

const origin = '返修来源 · '
const pattern = /^返修来源 · (团队|本地) ([^\s·]{1,200}) · 任务 ([^\s·]{1,200}) · v([1-9]\d{0,9}) · (测试|验收) · ([a-f0-9]{12})$/u
const invalid = '无法核对返修单，请从来源任务重新导出。'

/** A reference for navigation and freshness checks. A user can edit the request. It conveys no authority,
 * approvals, repository identity, test results or instructions to check out code. */
export function readRepairReference(request: string): RepairReference | undefined {
  if (request.length > WORK_REQUEST_BODY_MAX_LENGTH) return
  const lines = request.split(/\r?\n/u).filter(line => line.startsWith(origin))
  const match = lines.length === 1 ? pattern.exec(lines[0]!) : null
  if (!match) return
  return {
    route: match[1] === '团队' ? 'team' : 'local', projectId: match[2]!, runId: match[3]!,
    version: Number(match[4]), stage: match[5] === '测试' ? 'test' : 'accept', revision: match[6]!,
  }
}

export type RepairSourceState = { version: number; stage: string; status: string }

/** Treat the source as context. A reference can never authorize a transition.
 * Check the current server-side projection on first creation only. */
export function isCurrentTeamRepair(ref: RepairReference, projectId: string, source?: RepairSourceState) {
  return ref.route === 'team' && ref.projectId === projectId && source?.version === ref.version &&
    source.stage === ref.stage && source.status === (ref.stage === 'test' ? 'failed' : 'paused_at_gate')
}

function checked(title: string, request: string): RepairBrief {
  if (!title.startsWith('返修 · ') || title.length > WORK_REQUEST_TITLE_MAX_LENGTH ||
      request.length > WORK_REQUEST_BODY_MAX_LENGTH || !request.trim()) throw Error('请缩短返修说明或减少携带的条目。')
  const text = title + '\n\n' + request
  if (/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text) || redactSensitiveText(text).redacted)
    throw Error('请移除敏感内容、控制符和本机路径后再继续。')
  return { title, request, text }
}

export function composeRepairRequest(plan: RepairPlan, input: RepairSelections): RepairBrief {
  if (!input || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 3000 ||
      !Array.isArray(input.items) || input.items.length > plan.items.length ||
      new Set(input.items).size !== input.items.length || [...input.items].some(i => !Number.isInteger(i) || !plan.items[i])) {
    throw Error('请检查返修原因和要携带的条目。')
  }
  const sourceTitle = plan.title.replace(/\s+/gu, ' ').trim().replace(/^(?:返修 · )+/u, '')
  const title = ('返修 · ' + sourceTitle).slice(0, WORK_REQUEST_TITLE_MAX_LENGTH).replace(/[\ud800-\udbff]$/u, '').trim()
  const selected = plan.items.filter((_, i) => input.items.includes(i))
  const body = [
    input.reason.trim().replace(/\r\n?/gu, '\n'),
    ...(selected.length ? ['', '上一轮需核对', ...selected.map(item => `- ${item.label}　${item.text}`)] : []),
    '', '请先核对当前代码和原任务的差异，补充回归用例并重新验证。原任务的审批和测试不沿用。',
    ...(plan.commit ? ['原交付提交 ' + plan.commit] : []),
    origin + [`${plan.route === 'team' ? '团队' : '本地'} ${plan.projectId}`, '任务 ' + plan.runId,
      'v' + plan.version, plan.stage === 'test' ? '测试' : '验收', plan.revision].join(' · '),
  ].join('\n')
  if (!readRepairReference(body)) throw Error(invalid)
  return checked(title, body)
}

export function readTeamRepair(value: string, projectId: string): RepairBrief {
  if (value.length > 16_384) throw Error(invalid)
  const normalized = value.replace(/\r\n/gu, '\n').trim()
  const split = normalized.indexOf('\n\n')
  if (split < 0 || normalized.slice(0, split).includes('\n')) throw Error(invalid)
  const brief = checked(normalized.slice(0, split), normalized.slice(split + 2))
  const source = readRepairReference(brief.request)
  if (!source || source.route !== 'team' || source.projectId !== projectId) throw Error('返修单与当前团队项目不匹配。')
  return brief
}
