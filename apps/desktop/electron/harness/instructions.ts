import { challengeRequirements } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'

/** Questions give the verifier context but only the person's actual words
 * may change the development policy. Also handle persisted pre-upgrade pairs. */
function humanInputs(session: NativeCodingSession) {
  const delimiter = '\n用户回答：'
  const inputs = (session.independentVerification?.humanInputs ?? []).map(input => {
    const marker = input.text.startsWith('澄清问题：') ? input.text.lastIndexOf(delimiter) : -1
    return { version: input.objectiveVersion, text: input.answer ?? (marker < 0 ? input.text : input.text.slice(marker + delimiter.length)) }
  })
  if (session.binding?.independentVerificationRequired) return inputs
  for (const [i, message] of session.transcript.entries()) {
    if (message.role !== 'tool') continue
    const previous = session.transcript[i - 1]
    if (previous?.role !== 'assistant' || !previous.tool_calls?.some(c =>
      c.id === message.tool_call_id && c.function.name === 'request_user_input')) continue
    try {
      const result = JSON.parse(message.content)
      if (result.source === 'human' && typeof result.answer === 'string') inputs.push({ version: 1, text: result.answer })
    } catch { /* Only complete answer envelopes have authority. */ }
  }
  return inputs
}

function addressesConflict(directive: string, answer: string) {
  const action = directive.trim().replace(/^(?:must not\s+|must\s+|必须|不得|禁止)/iu, '').replace(/[.。]$/u, '').toLowerCase()
  const choice = answer.trim().toLowerCase().replace(/[.。]$/u, '').replace(/^以(.+)为准$/u, '$1')
  if (!action || !choice || /[?？]/u.test(answer)) return false
  if (choice === action || ['必须', '不得', '禁止', '不', 'must ', 'must not ', 'do not '].some(p => choice === p + action)) return true
  // Accept short choices such as “保留” for “保留草稿”. An unrelated
  // answer never unlocks editing just because there was a reply.
  const short = choice.replace(/^(?:不|不要|禁止|do not )/u, '')
  return short.length >= 2 && (action.startsWith(short + ' ') || (/^\p{Script=Han}+$/u.test(short) && action.startsWith(short)))
}

export function relevantProbes(session: NativeCodingSession) {
  if (session.parent || !session.binding) return []
  const answers = humanInputs(session).filter(item => item.version === session.objectiveVersion).map(item => item.text)
  const criteria = session.acceptance.filter(row => row.objectiveVersion === session.objectiveVersion).map(row => row.text)
  const rows = [...criteria, ...(session.objectiveVersion === 1 ? session.objective.split(/\r?\n/u) : answers)]
  const probes = challengeRequirements(rows)
  return probes.filter(probe => probe.risk !== 'incompatible' ||
    !answers.some(answer => addressesConflict(rows[probe.sources[0]! - 1]!, answer)))
}

// Do not infer a hard obligation from generic mentions of a test suite,
// repository text, model messages, or superseded instructions.
export function needsRegression(session: NativeCodingSession) {
  if (session.parent) return false
  const inputs = humanInputs(session)
  const sources = [session.objective, ...session.acceptance.map(row => row.text), ...inputs.map(item => item.text)]
  let required = false
  for (const text of sources) for (const sentence of text.split(/[。！？，.!?;,\n]/u)) {
    if (/(?:\b(?:do not|don't|avoid|skip|no need to)\s+(?:add |write )?(?:new |regression )?tests?\b|(?:无需|禁止|不(?:用|必|要|需|可))(?:新增|补充|补上|添加|增加|编写)?(?:回归|单元)?测试)/iu.test(sentence)) {
      required = false
      continue
    }
    if (/(?:\b(?:no|not|without|optional|avoid|skip|don't|if possible)\b|不(?:用|必|要|需|可)|无需|禁止|可选)/iu.test(sentence)) continue
    if (/(?:\b(?:add|write|include|create)\s+(?:(?:a|an|new|unit|regression|integration|automated|end-to-end|failing|focused|e2e)\s+){0,4}tests?\b|(?:新增|补充|补上|添加|增加|编写)(?:一个|一条|相应的|对应的|新的|单元|回归|集成|自动化|端到端){0,3}(?:测试|用例))/iu.test(sentence)) required = true
  }
  return required
}
