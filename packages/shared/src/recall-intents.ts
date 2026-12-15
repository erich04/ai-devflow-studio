/**
 * Memory recall for a request that asks for several things (ADR 0030 召回). One query ranks memory
 * by the request's overall meaning, so the memory a secondary ask needs ("comments in the agreed
 * language") falls out of a small budget. The request is split into its clauses; each clause gets
 * its own recall next to the whole request, and the results are merged in turn.
 */
const CLAUSE_SEPARATORS = /[。？！?!；;\r\n\u2028\u2029，,]+|(?:另外|此外|同时|并且|还有|以及|顺便)[，,]?/u
/** Clauses recalled beside the whole request, at most. */
export const RECALL_INTENTS_MAX = 3
const MIN_INTENT_CHARACTERS = 4

// Standalone edit-scope instructions constrain the executor. They contain no project-memory
// topic of their own. Keep the original whole request intact, including its scope.
const EDIT_SCOPE_PREFIX = /^(?:(?:请|本次|这次)?(?:只|仅)(?:改动?|更改|修改|编辑)\s*|(?:please\s+)?(?:only\s+(?:edit|modify|change)|(?:edit|modify|change)\s+only)\s+)/iu
const FILE_REFERENCE = /^(?:(?:这(?:些|个|份|一[个份]?)?|当前|该|上述|以上)文件|(?:this|that|these|the current|the specified)\s+files?|[`'"]?[\w./-]+\.[\w-]+[`'"]?)(?:即可|就行|就好)?$/iu
function isFileScopeOnly(part: string) {
  const target = part.replace(EDIT_SCOPE_PREFIX, '')
  return target !== part && FILE_REFERENCE.test(target)
}
// A bare parameter reference ("次数和上限按之前定的来") needs the previous topic.
// Leave named subjects ("注释语言…") and actual questions as independent asks.
const DEPENDENT_PARAMETER = /^(?:(?:次数|上限|下限|数量|间隔|时长|数值|阈值)(?:(?:和|与|及|、)(?:次数|上限|下限|数量|间隔|时长|数值|阈值))*)?(?:按|沿用)(?:我们)?(?:上次|原先|之前|此前)?(?:[商约]?定好?的|说好的)(?:来|做|执行)?$/u

// In "A uses the same duration as B", the value is filed under B. Keep the whole
// request as usual, but use the named reference and property for its clause lookup.
function comparisonSubject(part: string): string {
  const match = /(?:和|与|跟)([^，。；：:（）()]{2,60}?)(?:相同|一样|一致)的(时长|上限|下限|次数|间隔|容量|格式|单位|语言)(?=$|[（(\s])/u.exec(part)
  return match ? `${match[1]!.trim()}${match[2]}` : part
}

// Keep the inline-code limit in Unicode code points. Peek one more
// character to allow the closing parenthesis just after the last argument.
const MAX_CALL_ARGUMENTS_LENGTH = 512
function callEnd(text: string, start: number) {
  // Most unmatched openers in pasted text have no possible closer in
  // range. Reject them before attempting a character-by-character scan.
  if (!text.slice(start, start + MAX_CALL_ARGUMENTS_LENGTH * 2 + 1).includes(')')) return
  let depth = 1
  let end = start
  let quote: string | undefined
  let escaped = false
  let questions = 0
  let regexArgument = true
  let inClass = false
  for (let count = 0; count <= MAX_CALL_ARGUMENTS_LENGTH && end < text.length; count++) {
    const ch = text[end]!
    if (/[\r\n\u2028\u2029]/u.test(ch)) return
    end += text.codePointAt(end)! > 0xffff ? 2 : 1
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (quote === '/' && ch === '[') inClass = true
      else if (quote === '/' && ch === ']') inClass = false
      else if (ch === quote && !inClass) quote = undefined
      continue
    }
    // A question in prose such as API(兼容吗？何时上线？) needs its own lookup.
    if ('。？！，；'.includes(ch)) return
    if (ch === '"' || ch === "'" || ch === '`' || (ch === '/' && regexArgument)) quote = ch
    // A bare question mark can be a conditional operator, unlike optional
    // access and nullish coalescing. Unpaired questions belong to prose.
    else if (ch === '?' && text[end - 2] !== '?' && text[end] !== '?' && text[end] !== '.') questions++
    else if (ch === ':' && questions) questions--
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return questions ? undefined : end
    // Only allow a regex at the start of an argument. A slash after a
    // value can be division, so it must not hide the rest of the call.
    if (!/\s/u.test(ch)) regexArgument = ch === '(' || ch === ','
  }
}

// Split only the prose between complete spans. A failed lookahead leaves
// the text in the prose, so a later request still gets its own lookup.
function recallClauses(text: string) {
  const parts = ['']
  let from = 0
  function prose(until: number) {
    const [first, ...rest] = text.slice(from, until).split(CLAUSE_SEPARATORS)
    parts[parts.length - 1] += first ?? ''
    for (const part of rest) parts.push(part)
  }
  const opener = /`[^`\r\n\u2028\u2029]{1,512}`|(?<=([$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]{0,127}))\(/gu
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const inline = match[0].startsWith('`')
    const end = inline ? opener.lastIndex : callEnd(text, opener.lastIndex)
    if (end === undefined) continue
    // Protect a separately written name such as “读取以及处理”. Without
    // a word boundary, keep a complete leading request before “同时”.
    const name = match[1] ?? ''
    const at = match.index - name.length
    const first = name.split(CLAUSE_SEPARATORS, 1)[0] ?? ''
    const separate = first.length > 0 &&
      (/[\s.]/u.test(text[at - 1] ?? '') || [...first].length < MIN_INTENT_CHARACTERS)
    const start = separate ? at : match.index
    prose(start)
    parts[parts.length - 1] += text.slice(start, end)
    from = end
    opener.lastIndex = end
  }
  prose(text.length)
  return parts
}

/** The clauses of `text`, or none when it is a single ask. Only the user's own words should be split. */
export function splitRecallIntents(text: string): string[] {
  const parts = recallClauses(text)
    // A full stop splits only Chinese sentences: in English it is also part of paths and numbers.
    .map((part) => part.replace(/^[\s:：、]+|[\s:：、.]+$/gu, '').trim())
    .filter((part) => [...part].length >= MIN_INTENT_CHARACTERS && !isFileScopeOnly(part))
  const asks: string[] = []
  for (const part of parts) {
    if (asks.length && DEPENDENT_PARAMETER.test(part)) asks[asks.length - 1] += `，${part}`
    else asks.push(part)
  }
  const queries = asks.slice(0, RECALL_INTENTS_MAX).map(comparisonSubject)
  return asks.length > 1 || queries[0] !== asks[0] ? queries : []
}

const TRIVIAL_REPLY = /^(?:好的?|好吧|嗯+|对的?|是的?|行|可以|收到|明白了?|知道了|没问题|谢谢(?:你|了)?|多谢|感谢|不用了?|ok(?:ay)?|thanks?(?: you)?|thx|got it|sure|yes|no)[\s!！。.~～,，]*$/iu
/**
 * A short acknowledgement ("好的", "谢谢", "ok"): project memory recalled for it is noise, so the
 * discussion bar skips background recall. Communication preferences still apply to the reply.
 */
export function isTrivialReply(text: string): boolean {
  return TRIVIAL_REPLY.test(text.trim())
}
