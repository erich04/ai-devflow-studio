import type { CodingManifest, CodingFileEntry } from '../coding-candidate-workspace'
import { isCodingTestInput, isTestConfiguration } from '../coding-test-inputs'

export type TestDelivery = Partial<Record<'fresh' | 'run' | 'locks' | 'manifests' | 'existing' | 'config', true>>

// Direct requests only. No implied execution from code, examples, suggestions,
// negated instructions or an existing test name. A later relaxation removes a
// constraint here, never the underlying test-input or command permission.
const fresh =
  /^(?:(?:add|write|create|include)\s+(?:(?:a|an|new|separate|standalone|regression|unit|integration|dedicated)\s+){0,5}tests?\b.{0,60}\b(?:new|separate|standalone|dedicated)\s+(?:(?:regression|unit)\s+)?test file\b|(?:add|write|create|include)\s+(?:a\s+)?(?:new|separate|standalone|dedicated)\s+(?:(?:regression|unit)\s+)?test file\b|(?:在|新增|增加|新建|创建|添加|编写)(?:一个|一份|单独|独立|的|新|另外|单元|回归){0,7}测试文件(?:里|中|内|$))/iu
const saved =
  /^(?:(?:run|execute|rerun)\s+(?:the\s+)?(?:(?:project|previously)\s+)?(?:configured|approved|saved)\s+(?:public\s+)?test (?:plan|command|suite)s?\b|(?:执行|运行|重跑)(?:项目|相关测试和|并|的|当前|已|保存|配置|批准|公开){1,8}测试(?:计划|命令|套件))/iu
const undo = /^(?:(?:do not|don't|skip|no need to|avoid)\s+|(?:不必|不要|无需|不用|禁止))/iu
const direct = (part: string) => part.trim().replace(/^(?:and\s+|then\s+|并且?|请|然后)/iu, '')

// Drop a short explicit target, but never discard a qualifier hidden in it.
export function testFileDirective(part: string) {
  const clause = direct(part)
  const target =
    /^(?:为|给|针对)([\p{Script=Han}\w.-]{1,36}?)(?=(?:不必|不要|无需|不用|禁止)?(?:新增|增加|新建|创建|添加|编写))/u
  const action = clause
    .replace(undo, '')
    .replace(target, (phrase, subject: string) =>
      /不要|无需|不用|不必|禁止|不得|不能|考虑|建议|可以|可能|能否|是否|可选|尝试|允许|不再|避免/u.test(subject)
        ? phrase
        : '',
    )
  if (fresh.test(action.replace(undo, ''))) return undo.test(clause) || undo.test(action) ? 'skip' : 'required'
}

const categories = {
  locks: /(?:\block\s?files?\b|锁文件)/iu,
  manifests: /(?:\bdependency manifests?\b|\bpackage\.json\b|依赖清单)/iu,
  existing: /(?:\b(?:original|existing|baseline) tests?\b|(?:原有|已有|现有)测试)/iu,
  config: /(?:\btest (?:config(?:uration)?|settings?)\b|测试配置)/iu,
}

// Treat examples as data even when they contain their own sentence boundaries.
// Explicit requests elsewhere in the same message are still considered.
export function* instructionSentences(inputs: string[]) {
  for (const input of inputs) {
    let fence = ''
    let quote = ''
    for (const line of input.split(/\r?\n/u)) {
      const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1]
      if (fence) {
        if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
        continue
      }
      if (marker) {
        fence = marker
        continue
      }
      if (/^\s*>/u.test(line)) continue
      let prose = ''
      const pairs: Record<string, string> = {
        '“': '”',
        '‘': '’',
        '「': '」',
        '『': '』',
        '"': '"',
        "'": "'",
        '`': '`',
      }
      for (let i = 0; i < line.length; i++) {
        const char = line[i]!
        if (quote) {
          if (char === quote && line[i - 1] !== '\\') quote = ''
          continue
        }
        if (pairs[char] && !(char === "'" && /\w/u.test(line[i - 1] ?? ''))) {
          quote = pairs[char]!
          prose += ' … '
        } else prose += char
      }
      if (quote === '"' || quote === "'" || quote === '`') quote = ''
      for (const raw of prose.split(/[。！；;]|[.!](?=\s|$)/u)) {
        const sentence = raw
          .trim()
          .replace(/^(?:[-*+]\s+|\d+[)）.、]\s*)/u, '')
          .replace(/^(?:please\s+|请)/iu, '')
        if (
          !sentence ||
          /[?？]|(?:如有需要|如果|可选|除外|除非|可以考虑|或许|视情况)|\b(?:optional(?:ly)?|if|unless|except|example|maybe|might|could)\b/iu.test(
            sentence,
          )
        )
          continue
        yield sentence
      }
    }
  }
}
export function requestedDelivery(inputs: string[]) {
  const out: TestDelivery = {}
  for (const line of instructionSentences(inputs)) {
    const preserve =
      /^(?:keep\b|preserve\b|(?:do not|don't|never)\s+(?:modify|edit|update|change|touch|alter)\b|(?:不要|禁止|不得|不能)(?:改动|更改|修改|编辑|变更)|保留)/iu.test(
        line,
      )
    const relax = /^(?:(?:you may|you can|now)\s+(?:change|update|edit|modify)\b|允许(?:修改|改动|编辑))/iu.test(
      line,
    )
    if (preserve || relax)
      for (const key of Object.keys(categories) as Array<keyof typeof categories>) {
        if (!categories[key].test(line)) continue
        if (relax) delete out[key]
        else if (!/^keep\b/iu.test(line) || /\b(?:unchanged|intact|unmodified)\b/iu.test(line)) out[key] = true
      }
    for (const part of line.split(/[,，]/u)) {
      const clause = direct(part)
      const file = testFileDirective(part)
      if (file === 'skip') delete out.fresh
      if (undo.test(clause)) {
        const rest = clause.replace(undo, '')
        if (saved.test(rest) || /^(?:tests?|测试)$/iu.test(rest)) delete out.run
        if (/^(?:tests?|测试)$/iu.test(rest)) delete out.fresh
      } else {
        if (file === 'required') out.fresh = true
        if (saved.test(clause)) out.run = true
      }
    }
  }
  return out
}

// A hint to the isolated author. The whole source still goes through normal
// coverage, scenario and witness validation. No units are auto-classified.
export function deliveryHints(units: { id: string; text: string }[]) {
  return units.flatMap(({ id, text }) => {
    const obligations = Object.keys(requestedDelivery([text]))
    return obligations.length ? [{ unit: id, obligations }] : []
  })
}

export function protectedDeliveryPath(policy: TestDelivery, path: string, existed: boolean) {
  const leaf = path.split('/').pop()!
  if (
    policy.locks &&
    /^(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|Cargo\.lock|go\.sum)$/iu.test(
      leaf,
    )
  )
    return true
  if (
    policy.manifests &&
    /^(?:package\.json|pyproject\.toml|requirements\.txt|Pipfile|Gemfile|Cargo\.toml|go\.mod)$/iu.test(leaf)
  )
    return true
  if (isTestConfiguration(path)) return Boolean(policy.config)
  return Boolean(existed && policy.existing && isCodingTestInput(path))
}

// Judge the proposed end state against the root input. This permits a
// precise restoration after a command, and a test added during this task
// stays editable. Check every destination before a rename or merge begins.
export function protectedChanges(
  policy: TestDelivery,
  base: CodingManifest,
  edits: ReadonlyArray<{ path: string; after: Pick<CodingFileEntry, 'hash' | 'mode'> | null }>,
) {
  if (!policy.existing && !policy.config && !policy.locks && !policy.manifests) return []
  const files = new Map(base.files.map(file => [file.path, file]))
  return edits.flatMap(({ path, after }) => {
    const initial = files.get(path)
    if (!protectedDeliveryPath(policy, path, Boolean(initial))) return []
    return initial?.hash === after?.hash && initial?.mode === after?.mode ? [] : [path]
  })
}

// A clean worktree can be a valid inspection result. Only a direct request
// for implementation makes an empty result a reason to ask for correction.
// A changed path is never sufficient evidence that a task was solved.
export function needsImplementation(inputs: string[]) {
  let required = false
  for (const line of instructionSentences(inputs)) {
    if (/^(?:implement\b|fix\b|refactor\b|patch\b|(?:实现|修复|重构|修改代码|落实改动))/iu.test(line))
      required = true
    if (
      /(?:^|[,，]\s*(?:but\s+|但(?:是)?|请)?)(?:(?:no (?:code )?changes?(?: needed| required)?|(?:do not|don't) (?:change|modify|edit) (?:any )?(?:code|files)|(?:inspect|review|report) only)\s*$|(?:不要|无需|禁止)(?:再)?(?:改动|修改)(?:任何)?(?:代码|文件)$|仅(?:检查|分析|审查)$)/iu.test(
        line,
      )
    )
      required = false
  }
  return required
}
