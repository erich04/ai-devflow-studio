import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The operator uses isolated historical checkouts. The reference tree, gold
// tests, user's live project and API credentials are not mounted in the worker.
// Apply one last inspection for both Native and the OpenCode relay.
const endpoint = 'https://api.deepseek.com/chat/completions'
const omitted = '[withheld]'
const digest = (value) => createHash('sha256').update(value).digest('hex')
const reject = () => {
  throw Error('External request withheld by the comparison operator')
}
export function restrictiveSource(name) {
  if (
    typeof name !== 'string' ||
    name.includes('\\') ||
    /(?:^|\/)\.|\0|(?:^|\/)(?:node_modules|dist|private|fixtures?|secrets?|credentials?|configs?|settings\.local|__snapshots__)(?:[./-]|$)/iu.test(
      name,
    )
  )
    return true
  return !/^(?:packages\/shared\/src|apps\/desktop\/(?:src|electron))\/[\w./-]+\.[cm]?[jt]sx?$/u.test(name)
}
const locked =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:https?|redis|postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s"'<>/]+:[^\s"'<>/]+@|[?&](?:token|access_token|auth|signature|key|api_key|code)=[^\s&]+|\b(?:sk-[a-zA-Z0-9_-]{16,}|github_pat_[a-zA-Z0-9_]{18,}|gh[pousr]_[a-zA-Z0-9]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[a-zA-Z0-9-]{12,}|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)|data:[\w/.-]+;base64,|[A-Za-z0-9+/]{500,}={0,2}/iu
const assignment =
  /((?:^|[^\w])(?:[\w-]*[_-])?(?:api[_-]?key|access[_-]?key|[a-zA-Z]*token|password|passwd|secret|cookie|authorization|private[_-]?key|client[_-]?secret|database[_-]?url|session[_-]?id|e-?mail|phone|full[_-]?name)\s*['"]?\s*[:=]\s*)(['"])([^'"\r\n]*)\2/gimu
const sensitive =
  /^(?:[a-zA-Z_]*token|password|authorization|apiKey|api_key|cookie|secret|privateKey|email|phone|fullName)$/iu
const externalFields = new Set([
  'model',
  'messages',
  'temperature',
  'max_tokens',
  'stream',
  'stream_options',
  'thinking',
  'reasoning_effort',
  'tools',
  'tool_choice',
])
function trimSource(path, directory) {
  if (typeof path !== 'string') return ''
  const root = directory + '/run/worktrees/'
  if (path.startsWith(root)) return /^[\w-][\w.-]*\/(.+)$/u.exec(path.slice(root.length))?.[1] ?? ''
  return path.replace(/^\.\//u, '')
}
export function screenRequest(raw, key, directory) {
  if (
    typeof raw !== 'string' ||
    !key ||
    raw.includes(key) ||
    Buffer.byteLength(raw) > 1_600_000 ||
    !directory?.startsWith('/private/tmp/')
  )
    reject()
  const parsed = JSON.parse(raw)
  if (
    parsed?.model !== 'deepseek-flash' ||
    !Array.isArray(parsed.messages) ||
    !parsed.messages.length ||
    Object.keys(parsed).some((k) => !externalFields.has(k))
  )
    reject()
  let masked = 0,
    withheld = 0
  const hide = () => {
    withheld++
    return omitted
  }
  function cleanText(text) {
    if (text.includes(key) || locked.test(text)) reject()
    // All jobs have a synthetic directory with no account component. OpenCode
    // uses absolute file arguments. Preserve only this job's private worktree path.
    const filtered = text
      .replace(assignment, (_, name, q) => name + q + omitted + q)
      .replace(/\b(?:Bearer|Basic)\s+[a-z0-9+_.~=/\-]{6,}/giu, omitted)
      .replace(
        /\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|COOKIE|DATABASE_URL|CREDENTIALS)=[^\s,;"']+/gu,
        omitted,
      )
      .replace(/[a-z0-9_+.-]{1,100}@[a-z0-9.-]{1,150}\.[a-z]{2,30}\b/giu, omitted)
      .replace(/(?:\+?86[ -]?)?(?<!\w)1[3-9]\d{9}(?!\w)|(?<!\w)\d{17}[X0-9](?!\w)/gu, omitted)
      .replace(
        /(?:[a-z]:[\\/]Users[\\/]|\/(?:Users|home|private\/var\/folders|var\/folders|private\/tmp|tmp)\/)[^\s"'<>),;]*/giu,
        (v) => (v.startsWith(directory + '/run/worktrees/') ? v : omitted),
      )
      .replace(
        /\/(?:[\w./-]+\/)?\.(?:env|netrc|npmrc|aws|ssh|gnupg|gitcredentials|git-credentials)\b[^\s"'<>]*/giu,
        omitted,
      )
    if (filtered !== text) masked++
    return filtered
  }
  function scrub(value, depth = 0) {
    if (depth > 40) reject()
    if (typeof value === 'string') {
      if (value.includes(key) || Buffer.byteLength(value) > 100000) reject()
      const location = value.match(/<path>([^<]+)<\/path>/u)?.[1]
      if (location && restrictiveSource(trimSource(location, directory)) && value.includes('<content>'))
        return hide()
      if (/^\s*[\[{]/u.test(value)) {
        let nested
        try {
          nested = JSON.parse(value)
        } catch {}
        if (nested && typeof nested === 'object') {
          const original = JSON.stringify(nested)
          const result = JSON.stringify(scrub(nested, depth + 1))
          if (result !== original) return result
        }
      }
      return cleanText(value)
    }
    if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1))
    if (!value || typeof value !== 'object') return value
    if (
      ('content' in value || 'ranges' in value || 'text' in value || 'context' in value) &&
      typeof value.path === 'string' &&
      restrictiveSource(trimSource(value.path, directory))
    )
      return { notice: hide() }
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        typeof v === 'string' && sensitive.test(k) ? hide() : scrub(v, depth + 1),
      ]),
    )
  }
  scopeToolReplies(parsed.messages, directory, hide)
  const screened = scrub(parsed)
  const body = JSON.stringify(screened)
  if (body.includes(key) || locked.test(body) || /\/Users\/|\/home\/|[a-z]:\\\\Users\\\\/iu.test(body)) reject()
  return {
    body,
    metadata: {
      digest: digest(body),
      bytes: Buffer.byteLength(body),
      messages: parsed.messages.length,
      masked,
      withheld,
    },
  }
}
export function guardedFetch({ key, directory, fetcher, record }) {
  return async (url, options = {}) => {
    const address = String(url)
    const headers = new Headers(options.headers)
    if (address !== endpoint || options.method !== 'POST' || headers.get('authorization') !== 'Bearer ' + key)
      reject()
    const { body, metadata } = screenRequest(options.body, key, directory)
    await record(metadata)
    return fetcher(endpoint, {
      method: 'POST',
      body,
      signal: options.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      redirect: 'error',
    })
  }
}
export function installPaidTransport({ key, directory, input }) {
  const original = globalThis.fetch
  let index = 0
  const send = guardedFetch({
    key,
    directory,
    fetcher: original,
    record: (meta) => {
      writeFileSync(join(input.output, 'outbound-' + ++index + '.json'), JSON.stringify(meta) + '\n', {
        flag: 'wx',
        mode: 0o600,
      })
    },
  })
  globalThis.fetch = (url, options) => {
    const address = new URL(url instanceof Request ? url.url : url)
    if (
      address.protocol === 'http:' &&
      address.hostname === '127.0.0.1' &&
      !new Headers(options?.headers).get('authorization')?.includes(key)
    )
      return original(url, options)
    return send(url, options)
  }
}

// A shell reply has no structured path. Accept only a small grammar with a
// single unambiguous source, or a test runner with explicit test file names.
function publicCommand(command, allowed) {
  if (typeof command !== 'string' || /[^\w ./-]/u.test(command)) return false
  if (command === 'pwd') return true
  const read = /^(?:(?:head|tail)(?: -n \d+)?|cat|(?:rg|grep) \w[\w.-]*) ([\w./-]+)$/u.exec(command)
  if (read) return allowed(read[1])
  const test = /^(?:corepack )?pnpm (?:exec )?vitest run ([\w./ -]+)$/u.exec(command)
  return !!test && test[1].split(' ').every((s) => allowed(s) && /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(s))
}

function grepLines(text, allowed, hide) {
  const [header, ...lines] = text.split('\n')
  if (!/^Found \d+ match(?:es)?(?: \([^\n]*\))?$/u.test(header)) return hide()
  let accept = false
  const result = [header]
  for (const line of lines) {
    if (/^\S.*:$/u.test(line)) {
      accept = allowed(line.slice(0, -1))
      if (accept) result.push(line)
    } else if (accept && /^\s+Line \d+: /u.test(line)) result.push(line)
  }
  if (result.length !== lines.length + 1) hide()
  return result.join('\n')
}

function object(text) {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
}

// These Native tools report metadata, edits, or validation feedback. Raw
// excerpts (including the archived transcript) need separate path provenance.
const metadataTools = new Set([
  'list_directory',
  'glob_files',
  'trace_impact',
  'repo_status',
  'load_tools',
  'write_file',
  'delete_file',
  'rename_file',
  'apply_patch',
  'propose_changeset',
  'cancel_command',
  'submit_fixture_cases',
  'select_behavior_contract',
])
// Language service replies can span a whole repository. Return only the
// location metadata needed to read an authorized caller, never arbitrary
// properties, source text or paths from unrelated roots.
// The host attaches the turn state to the final tool reply. Rebuilding a
// location list must preserve scheduling data without carrying arbitrary
// plan text, paths, memories or diagnostics through the projection.
function publicTurnState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {}
  const counters = (object, keys) => {
    const out = {}
    for (const key of keys) {
      const n = object?.[key]
      if (Number.isSafeInteger(n) && n >= 0 && n <= 2147483647) out[key] = n
    }
    return out
  }
  const kept = counters(state, ['objectiveVersion'])
  if (typeof state.candidateEditingGranted === 'boolean')
    kept.candidateEditingGranted = state.candidateEditingGranted
  const development = counters(state.development, ['reads', 'changedFiles', 'repeats'])
  const { next, failure } = state.development ?? {}
  if (
    [
      'clarify',
      'investigate',
      'implement',
      'verify',
      'propose',
      'refresh',
      'repair_syntax',
      'repair_implementation',
      'repair_behavior',
      'inspect_environment',
      'narrow_check',
      'diagnose',
      'add_regression',
      'replan',
      'reconcile',
    ].includes(next)
  )
    development.next = next
  if (
    [
      'syntax',
      'duplicate_implementation',
      'assertion',
      'test_design',
      'environment',
      'preparation',
      'timeout',
      'stale',
      'interrupted',
      'command',
    ].includes(failure)
  )
    development.failure = failure
  const sections = {
    steps: counters(state.steps, ['usedBeforeThisCall', 'remainingIncludingThisCall', 'maximum']),
    activeMilliseconds: counters(state.activeMilliseconds, ['usedBeforeThisCall', 'remaining']),
    wallClock: counters(state.wallClock, ['remainingMilliseconds']),
    acceptanceSchedule: counters(state.acceptanceSchedule, [
      'repairRoundsRemaining',
      'stepsUntilSubmissionTarget',
      'millisecondsUntilSubmissionTarget',
      'millisecondsBeforeFinalVerification',
      'lastVerificationMilliseconds',
    ]),
    development,
  }
  for (const [key, section] of Object.entries(sections)) if (Object.keys(section).length) kept[key] = section
  return Object.keys(kept).length ? { devflowRuntimeState: kept } : {}
}

function symbolLocations(name, args, result, allowed, clean, hide, last) {
  const refs = name === 'find_references'
  const positive = (n) => Number.isSafeInteger(n) && n > 0
  const hash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)
  if (refs && (!allowed(args.path) || !hash(args.expectedHash) || !positive(args.line) || !positive(args.column)))
    return hide()
  const runtime = last ? publicTurnState(result.devflowRuntimeState) : {}
  if (result.available === false) return JSON.stringify({ available: false, ...runtime })
  const { available, revision, entries, nextOffset } = result
  if (
    available !== true ||
    !hash(revision) ||
    !Array.isArray(entries) ||
    entries.length > 100 ||
    (nextOffset !== null && !positive(nextOffset))
  )
    return hide()
  const visible = []
  for (const entry of entries) {
    const { path, line, column, length, hash: fileHash, isWriteAccess, name: symbol, kind } = entry ?? {}
    const safeSymbol =
      typeof symbol === 'string' &&
      symbol.length <= 128 &&
      /^[#$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(symbol) &&
      typeof kind === 'string' &&
      /^[a-z ]{1,32}$/iu.test(kind)
    if (
      !allowed(path) ||
      !hash(fileHash) ||
      !positive(line) ||
      !positive(column) ||
      !positive(length) ||
      (refs
        ? typeof isWriteAccess !== 'boolean' ||
          (clean(path) === clean(args.path) && fileHash !== args.expectedHash)
        : !safeSymbol)
    ) {
      hide()
      continue
    }
    visible.push({
      path: clean(path),
      line,
      column,
      length,
      hash: fileHash,
      ...(refs ? { isWriteAccess } : { name: symbol, kind }),
    })
  }
  return JSON.stringify({ available, revision, entries: visible, nextOffset, ...runtime })
}

function scopeToolReplies(messages, directory, hide) {
  const calls = new Map(),
    replies = new Set(),
    invalid = new Set(),
    launched = new Set()
  const clean = (path) => trimSource(path, directory)
  const allowed = (path) => !restrictiveSource(clean(path))
  // Find duplicates before accepting either occurrence, including a later
  // duplicate after a legitimate-looking first response.
  for (const [index, entry] of messages.entries()) {
    if (entry.role === 'assistant')
      for (const c of entry.tool_calls ?? []) {
        if (calls.has(c.id)) invalid.add(c.id)
        calls.set(c.id, { index, call: c.function })
      }
    if (entry.role === 'tool') {
      if (replies.has(entry.tool_call_id)) invalid.add(entry.tool_call_id)
      replies.add(entry.tool_call_id)
    }
  }
  function select(entry, index) {
    const text = entry.content,
      id = entry.tool_call_id
    const binding = calls.get(id)
    if (typeof text !== 'string') reject()
    if (typeof id !== 'string' || !id || invalid.has(id) || !binding?.call || binding.index >= index) return hide()
    const { name, arguments: encoded } = binding.call
    const args = object(encoded)
    if (!args) return hide()

    if (name === 'read') {
      const paths = [...text.matchAll(/<path>([^<]+)<\/path>/gu)]
      return allowed(args.filePath) &&
        paths.length === 1 &&
        clean(paths[0][1]) === clean(args.filePath) &&
        text.includes('<content>') &&
        text.includes('</content>')
        ? text
        : hide()
    }
    if (name === 'grep') return grepLines(text, allowed, hide)
    if (name === 'bash') return publicCommand(args.command, allowed) ? text : hide()
    if (name === 'glob') {
      const paths = text.split('\n').filter(allowed)
      if (paths.join('\n') !== text) hide()
      return paths.join('\n') || omitted
    }
    if (name === 'edit' || name === 'write')
      return allowed(args.filePath) && /^(?:Edit|Write) applied successfully\.?$/u.test(text) ? text : hide()

    const result = object(text)
    if (!result) return hide()
    if (name === 'retry_last_write') {
      if (
        !allowed(args.path) ||
        result.error ||
        result.denied ||
        result.executed === false ||
        !Array.isArray(result.changedPaths) ||
        result.changedPaths.length !== 1 ||
        result.changedPaths[0] !== args.path
      )
        return hide()
      const runtime = index === messages.length - 1 ? publicTurnState(result.devflowRuntimeState) : {}
      return JSON.stringify({ changedPaths: [args.path], ...runtime })
    }
    if (name === 'find_references' || name === 'find_symbol')
      return symbolLocations(name, args, result, allowed, clean, hide, index === messages.length - 1)
    if (name === 'read_file' || name === 'read_ranges' || name === 'inspect_diff') {
      if (
        name === 'inspect_diff' &&
        !args.path &&
        Array.isArray(result.changed) &&
        Array.isArray(result.removed) &&
        !('content' in result)
      )
        return text
      if (!allowed(args.path)) return hide()
      if (result.path !== args.path)
        return result.error && !('content' in result) && !('ranges' in result) ? text : hide()
      return text
    }
    if (name === 'search_text') {
      if (!Array.isArray(result.matches)) return result.error && !('content' in result) ? text : hide()
      const matches = result.matches.map((item) => (allowed(item?.path) ? item : { notice: hide() }))
      return result.matches.every((m, i) => m === matches[i]) ? text : JSON.stringify({ ...result, matches })
    }
    if (name === 'run_test_plan' || name === 'run_command') {
      if (name === 'run_command' && args.planIndex !== 0)
        return result.error && !('output' in result) ? text : hide()
      if (typeof result.id === 'string' && result.id && !result.id.includes(':independent:'))
        launched.add(result.id)
      return text
    }
    if (name === 'read_command') return launched.has(args.id) && args.id === result.receipt?.id ? text : hide()
    // Never trust an arbitrary page cut from *unscreened* local history,
    // evidence, upstream material, or a new or unrecognized tool.
    return metadataTools.has(name) ? text : hide()
  }
  for (const [index, entry] of messages.entries()) {
    if (entry.role === 'tool') entry.content = select(entry, index)
  }
}
