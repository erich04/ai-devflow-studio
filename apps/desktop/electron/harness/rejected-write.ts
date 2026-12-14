import { retryWrite } from './file-edits'
import { codingDigest, isBinaryContent } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { expectedFileDigest } from './edit-reference'
import { CodingEditPreconditionError } from './exact-patch'
import { textRead, textWrite } from './file-receipt'
import { row } from './public-checks'

export const retryWriteDescription =
  '仅在刚才因版本参数不匹配而未写入时使用。将上一次 write_file 提交的文本原样写入同一文件。path 与 expectedHash 必须对应刚才确认的读取。 还须原样提供 contentRef。'

function intact(receipt: CodingToolReceipt) {
  return receipt.inputDigest === codingDigest(JSON.stringify(receipt.input))
}

// Only a mistaken second creation of text that this objective itself just
// wrote and read back. Never offer to restore arbitrary old workspace bytes.
function proposal(session: NativeCodingSession, index: number) {
  const receipts = session.toolReceipts
  const write = receipts[index],
    read = receipts[index - 1]
  if (
    session.parent ||
    session.privateAcceptanceFor ||
    session.pendingInput.length ||
    (session.mode && session.mode !== 'agent' && !session.escalation) ||
    !write ||
    write.name !== 'write_file' ||
    write.effect !== 'write' ||
    write.objectiveVersion !== session.objectiveVersion ||
    write.error ||
    !intact(write) ||
    !read ||
    !intact(read)
  )
    return
  const { path, expectedHash, content, encoding, mode } = write.input
  if (
    typeof path !== 'string' ||
    !path ||
    expectedHash !== '' ||
    encoding !== undefined ||
    mode !== undefined ||
    typeof content !== 'string' ||
    !content ||
    content.length > 120000 ||
    isBinaryContent(Buffer.from(content))
  )
    return
  const seen = textRead(session, read, path)
  const ref = seen?.result.editRef
  if (
    !seen ||
    typeof ref !== 'string' ||
    !/^r:[a-f0-9]{12}$/u.test(ref) ||
    expectedFileDigest(session, 'write_file', path, ref) !== seen.hash ||
    codingDigest(content) === seen.hash
  )
    return
  const authored = receipts.slice(0, index - 1).some((r) => {
    if (
      r.name !== 'write_file' ||
      r.input.expectedHash !== '' ||
      r.input.path !== path ||
      typeof r.input.content !== 'string'
    )
      return false
    const result = textWrite(session, r, path)
    return (
      Array.isArray(result?.changedPaths) &&
      result.changedPaths.length === 1 &&
      result.changedPaths[0] === path &&
      row(result.nextPatch)?.hash === seen.hash &&
      intact(r) &&
      codingDigest(r.input.content) === seen.hash
    )
  })
  if (!authored) return
  const contentRef =
    'w:' +
    codingDigest(
      JSON.stringify([
        'retry/v1',
        session.id,
        session.objectiveVersion,
        path,
        write.id,
        write.inputDigest,
        seen.hash,
      ]),
    ).slice(0, 16)
  return { path, content, expectedHash: ref, hash: seen.hash, contentRef }
}

export function retryContentHint(
  session: NativeCodingSession,
  id: string,
  current: string | null,
  readRef: string | undefined,
) {
  const last = session.toolReceipts.at(-1)
  if (!current || !readRef || last?.id !== id || last.status !== 'started') return
  const offer = proposal(session, session.toolReceipts.length - 1)
  if (offer?.hash === current && offer.expectedHash === readRef) return offer.contentRef
}

// A reply is an offer for the very next action, not a standing edit grant.
// Preserve the same boundary when the host reconciles a started call.
function offered(session: NativeCodingSession) {
  const last = session.toolReceipts.at(-1)
  const pending = last?.name === retryWrite && last.status !== 'completed'
  const index = session.toolReceipts.length - (pending ? 2 : 1)
  const rejected = session.toolReceipts[index]
  if (rejected?.name !== 'write_file' || rejected.status !== 'completed') return
  const tail = session.transcript.at(-1)
  const result = tail?.role === 'assistant' ? session.transcript.at(-2) : tail
  if (result?.role !== 'tool' || result.tool_call_id !== rejected.id) return
  const offer = proposal(session, index)
  if (!offer) return
  const reply = row(rejected.result)
  const expected = new CodingEditPreconditionError({
    currentHash: offer.hash,
    retryRef: offer.expectedHash,
    contentRef: offer.contentRef,
  })
  if (reply?.error !== expected.message || reply.denied || reply.executed === false || reply.changedPaths) return
  return offer
}

export function canRetryWrite(session: NativeCodingSession) {
  return Boolean(offered(session))
}

function matchesRequest(encoded: string, inputDigest: string) {
  try {
    return codingDigest(JSON.stringify(JSON.parse(encoded))) === inputDigest
  } catch {
    return false
  }
}

export function resolveRetryWrite(session: NativeCodingSession, id: string, input: Record<string, unknown>) {
  const active = session.toolReceipts.at(-1)
  const offer = offered(session)
  const tail = session.transcript.at(-1)
  const calls = tail?.role === 'assistant' ? tail.tool_calls : undefined
  if (
    calls?.length !== 1 ||
    calls[0]?.id !== id ||
    calls[0].function.name !== retryWrite ||
    !offer ||
    active?.id !== id ||
    active.name !== retryWrite ||
    active.effect !== 'write' ||
    active.status !== 'started' ||
    active.objectiveVersion !== session.objectiveVersion ||
    active.inputDigest !== codingDigest(JSON.stringify(input)) ||
    !intact(active) ||
    !matchesRequest(calls[0].function.arguments, active.inputDigest) ||
    input.path !== offer.path ||
    input.contentRef !== offer.contentRef ||
    input.expectedHash !== offer.expectedHash ||
    Object.keys(input).length !== 3
  )
    throw new CodingEditPreconditionError('retry_unavailable')
  return offer
}
