import { posix } from 'node:path'

export function sourceLanguage(path: string) {
  if (/\.[cm]?[jt]sx?$/u.test(path)) return 'JS/TS'
  if (path.endsWith('.py')) return 'Python'
  if (path.endsWith('.rb')) return 'Ruby'
}
export const pythonSuite = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/u
export const rubySuite = /(?:^|\/)(?:test_[^/]+|[^/]+_(?:test|spec))\.rb$/u

type LocalImport = { path: string; line: number }
const modulePath = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/u
// Resolve simple imports only, with no repo interpreter, load path or plugin.
// Even a legitimate-looking edge is just a hint to read a source location.
function pythonModules(statement: string, from: string) {
  const match = /^(?:from[ \t]+([.\w]+)[ \t]+)?import[ \t]+(.+)$/u.exec(statement)
  if (!match) return []
  const prefix = match[1] ?? ''
  const relative = /^\.+/u.exec(prefix)?.[0].length ?? 0
  const folder = relative ? posix.join(posix.dirname(from), '../'.repeat(relative - 1)) : '.'
  if (folder.startsWith('..')) return []
  const pkg = prefix.slice(relative)
  if (pkg && !modulePath.test(pkg)) return []
  const base = posix.join(folder, pkg.replaceAll('.', '/'))
  const modules = pkg ? [base] : []
  for (const part of match[2]!.split(',').slice(0, 64)) {
    const sub = part.trim().split(/\s/u)[0]!
    if (modulePath.test(sub)) modules.push(posix.join(base, sub.replaceAll('.', '/')))
  }
  return modules
}

export function localImports(visible: ReadonlyMap<string, unknown>, from: string, source: string) {
  const parsed: LocalImport[] = []
  const python = from.endsWith('.py')
  let literal: string | undefined
  for (const [offset, raw] of source.split('\n').entries()) {
    if (parsed.length > 256) break
    if (literal) {
      if (raw.includes(literal)) literal = undefined
      continue
    }
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const marker = python ? /(?:'''|""")/u.exec(line)?.[0] : undefined
    if (marker) {
      if (line.indexOf(marker) === line.lastIndexOf(marker)) literal = marker
      continue
    }
    if (!python && raw.startsWith('=begin')) {
      literal = '=end'
      continue
    }
    if (line.length > 2048) continue
    const add = (file: string) => {
      if (file !== from && visible.has(file)) parsed.push({ path: file, line: offset + 1 })
    }
    if (python) {
      for (const stem of pythonModules(line.split('#')[0]!, from)) {
        const path = visible.has(stem + '.py') ? stem + '.py' : posix.join(stem, '__init__.py')
        add(path)
      }
    } else {
      const dep = /^require_relative(?:[ \t]+|\(\s*)(['"])([a-zA-Z0-9._/-]+)\1\s*\)?\s*(?:#.*)?$/u.exec(line)?.[2]
      if (dep && !dep.startsWith('/')) {
        const path = posix.join(posix.dirname(from), dep)
        add(path.endsWith('.rb') ? path : path + '.rb')
      }
    }
  }
  return parsed
}
