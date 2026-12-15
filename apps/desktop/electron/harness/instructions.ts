import {
  instructionSentences,
  needsImplementation,
  requestedDelivery,
  testFileDirective,
  type TestDelivery,
} from './deliverables'
import { challengeRequirements } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'

/** Questions give the verifier context but only the person's actual words
 * may change the development policy. Also handle persisted pre-upgrade pairs. */
function recordedInputs(session: NativeCodingSession) {
  const delimiter = '\n用户回答：'
  return (session.independentVerification?.humanInputs ?? []).map((input) => {
    const raw = input.text ?? ''
    const marker = raw.startsWith('澄清问题：') ? raw.lastIndexOf(delimiter) : -1
    return {
      version: input.objectiveVersion,
      text: input.answer ?? (marker < 0 ? raw : raw.slice(marker + delimiter.length)),
    }
  })
}

// Match hints against the active request only. A prior brief, model question
// or command transcript must not re-enable a superseded risk or tool family.
export function activeRequest(session: NativeCodingSession) {
  if (session.objectiveVersion === 1)
    return [session.binding?.context?.run?.request, session.binding?.context?.brief?.userInstruction].join('\n')
  return recordedInputs(session)
    .filter((item) => item.version === session.objectiveVersion)
    .map((item) => item.text)
    .join('\n')
}

// An advisory comparison only. Examples, questions and an earlier
// objective must not reactivate the request to preserve an API.
export function preserveReturnShape(session: NativeCodingSession) {
  if (session.parent || session.privateAcceptanceFor) return false
  for (const sentence of instructionSentences([activeRequest(session)])) {
    for (const part of sentence.split(/[,，]/u)) {
      if (/^(?:do not\b|don't\b|avoid\b|skip\b|no need\b|无需|不必|不用|禁止)/iu.test(part.trim())) continue
      if (
        /(?:^|\band\s+)(?:keep|preserve|maintain)\s+(?:the\s+)?(?:(?:original|current|existing|public)\s+)?(?:return(?:ed value)?|output|response)\s+(?:shape|structure)(?:\s+(?:unchanged|intact))?(?:$|\s+and\s)/iu.test(
          part.trim(),
        ) ||
        /(?:^|并且?|且)(?:保持|保留|维持|不要改变|不要修改|不得改变)(?:现有|原有|原来|当前)?的?(?:返回值?|输出|响应)(?:对象|数据)?的?结构(?:不变|一致)?(?:$|并|且|和|、)/u.test(
          part.trim(),
        )
      )
        return true
    }
  }
  return false
}

function humanInputs(session: NativeCodingSession) {
  const inputs = recordedInputs(session)
  if (session.binding?.independentVerificationRequired) return inputs
  for (const [i, message] of session.transcript.entries()) {
    if (message.role !== 'tool') continue
    const previous = session.transcript[i - 1]
    if (
      previous?.role !== 'assistant' ||
      !previous.tool_calls?.some((c) => c.id === message.tool_call_id && c.function.name === 'request_user_input')
    )
      continue
    try {
      const result = JSON.parse(message.content)
      if (result.source === 'human' && typeof result.answer === 'string')
        inputs.push({ version: 1, text: result.answer })
    } catch {
      /* Only complete answer envelopes have authority. */
    }
  }
  return inputs
}

function addressesConflict(directive: string, answer: string) {
  const action = directive
    .trim()
    .replace(/^(?:must not\s+|must\s+|必须|不得|禁止)/iu, '')
    .replace(/[.。]$/u, '')
    .toLowerCase()
  const choice = answer
    .trim()
    .toLowerCase()
    .replace(/[.。]$/u, '')
    .replace(/^以(.+)为准$/u, '$1')
  if (!action || !choice || /[?？]/u.test(answer)) return false
  if (
    choice === action ||
    ['必须', '不得', '禁止', '不', 'must ', 'must not ', 'do not '].some((p) => choice === p + action)
  )
    return true
  // Accept short choices such as “保留” for “保留草稿”. An unrelated
  // answer never unlocks editing just because there was a reply.
  const short = choice.replace(/^(?:不|不要|禁止|do not )/u, '')
  return (
    short.length >= 2 &&
    (action.startsWith(short + ' ') || (/^\p{Script=Han}+$/u.test(short) && action.startsWith(short)))
  )
}

export function relevantProbes(session: NativeCodingSession) {
  if (session.parent || !session.binding) return []
  const answers = humanInputs(session)
    .filter((item) => item.version === session.objectiveVersion)
    .map((item) => item.text)
  const criteria = session.acceptance
    .filter((row) => row.objectiveVersion === session.objectiveVersion)
    .map((row) => row.text)
  const rows = [...criteria, ...(session.objectiveVersion === 1 ? session.objective.split(/\r?\n/u) : answers)]
  const probes = challengeRequirements(rows)
  return probes.filter(
    (probe) =>
      probe.risk !== 'incompatible' ||
      !answers.some((answer) => addressesConflict(rows[probe.sources[0]! - 1]!, answer)),
  )
}

function approvedInstructions(session: NativeCodingSession) {
  return [
    session.objective,
    ...session.acceptance.map((row) => row.text),
    ...humanInputs(session).map((item) => item.text),
  ]
}

export function requiresImplementation(session: NativeCodingSession) {
  return (
    !session.parent &&
    !session.privateAcceptanceFor &&
    needsImplementation([session.objective, ...humanInputs(session).map((i) => i.text)])
  )
}

export function testDelivery(session: NativeCodingSession): TestDelivery {
  if (session.parent || session.privateAcceptanceFor) return {}
  const delivery = requestedDelivery(approvedInstructions(session))
  if (delivery.fresh && regressionPolicy(session) === 'skip') delete delivery.fresh
  return delivery
}

// Do not infer a hard obligation from generic mentions of a test suite,
// repository text, model messages, or superseded instructions.
export function regressionPolicy(session: NativeCodingSession) {
  if (session.parent) return 'optional'
  const sources = approvedInstructions(session)
  let policy: 'required' | 'skip' | 'optional' = 'optional'
  for (const line of instructionSentences(sources)) {
    for (const part of line.split(/[,，]/u)) {
      const sentence = part.trim()
      const file = testFileDirective(sentence)
      if (file) {
        policy = file
        continue
      }
      if (
        /(?:\b(?:do not|don't|avoid|skip|no need to)\s+(?:(?:add|write|create|include)\s+)?(?:(?:a|an|new|separate|unit|regression)\s+){0,4}tests?\b|(?:无需|禁止|不(?:用|必|要|需|可))(?:新增|补充|补上|添加|增加|编写)?(?:回归|单元)?测试)/iu.test(
          sentence,
        )
      ) {
        policy = 'skip'
        continue
      }
      if (/(?:\b(?:no|not|without|avoid|skip|don't)\b|不(?:用|必|要|需|可)|无需|禁止)/iu.test(sentence)) continue
      if (
        /(?:^(?:(?:also|then|please|and|must)\s+)*|\b(?:and|then|must)\s+)(?:add|write|include|create)\s+(?:(?:a|an|new|unit|regression|integration|automated|end-to-end|failing|focused|e2e)\s+){0,4}tests?\b|(?:^(?:同时|另外)?|请|并|且|需要|另需|必须|务必)(?:新增|补充|补上|添加|增加|编写)(?:一个|一条|相应的|对应的|新的|单元|回归|集成|自动化|端到端){0,3}(?:测试|用例)/iu.test(
          sentence,
        )
      )
        policy = 'required'
    }
  }
  return policy
}

export function needsRegression(session: NativeCodingSession) {
  return regressionPolicy(session) === 'required'
}
