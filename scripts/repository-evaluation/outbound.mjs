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
    /(?:^|\/)\.|\0|(?:^|\/)(?:node_modules|dist|private|fixtures?|secrets?|credentials?|config|__snapshots__)(?:[./-]|$)/iu.test(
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
  if (path.startsWith(directory + '/'))
    return path.slice(directory.length + 1).replace(/^.*?\/(?=apps\/desktop\/|packages\/shared\/)/u, '')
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

// The local project is never sent as an archive. Keep only matching source
// locations and public test output in the external agent's tool messages.
function scopeToolReplies(messages, directory, hide) {
  const calls = new Map()
  for (const entry of messages) {
    for (const call of entry.tool_calls ?? []) calls.set(call.id, call.function)
    if (entry.role !== 'tool') continue
    const call = calls.get(entry.tool_call_id)
    if (!call) continue
    const text = entry.content
    if (typeof text !== 'string') reject()
    const args = () => JSON.parse(call.arguments)
    if (call.name === 'read') {
      if (restrictiveSource(trimSource(args().filePath, directory)) && text.includes('<content>'))
        entry.content = hide()
    } else if (call.name === 'grep' && text.includes(' matches')) {
      let accept = false
      entry.content = text
        .split('\n')
        .filter((line, i) => {
          if (!i) return /^Found \d+ matches/u.test(line)
          if (/^\S.*:$/u.test(line)) accept = !restrictiveSource(trimSource(line.slice(0, -1), directory))
          return accept
        })
        .join('\n')
      if (text !== entry.content) hide()
    } else if (call.name === 'bash') {
      const command = args().command
      const readOnly =
        /^(?:rg|grep|cat|head|tail|sed|awk)\s/u.test(command) &&
        !/[;&|\x60$<>\r\n]|(?:^|\/)\.\.\//u.test(command) &&
        /(?:^|\s)(?:packages\/shared\/src|apps\/desktop\/(?:src|electron))\/[\w./-]+\.[cm]?[jt]sx?\s*$/u.test(
          command,
        )
      const test = /^(?:corepack )?pnpm (?:exec )?vitest run [\w./ -]+$/u.test(command)
      if (!readOnly && !test && command !== 'pwd') entry.content = hide()
    }
  }
}
