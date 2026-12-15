import { isBuiltin } from 'node:module'
import { posix } from 'node:path'
import ts from 'typescript'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { privateCodingPath } from '../coding-repository-focus'
import { isCodingTestInput } from '../coding-test-inputs'
import { testSelection } from './extra-tests'

// A first-pass context hint, not a proof of coverage. Only narrow an offline
// built-in Node suite when an explicitly requested implementation is reachable
// from its tests. Keep the usual ranked evidence for uncertain resolutions.
export async function nodeEvidencePaths(
  command: string,
  instructions: string,
  eligible: readonly CodingFileEntry[],
  read: (hash: string) => Promise<Buffer>,
) {
  const selected = testSelection(command)
  if (selected?.runner !== 'node') return
  const visible = new Map(eligible.map((f) => [f.path, f]))
  const named = new Set<string>()
  for (const literal of instructions.match(/[\w./-]+/gu) ?? []) {
    const name = literal.replace(/^(?:\.\/)+/u, '').replace(/\.+$/u, '')
    if (visible.has(name)) named.add(name)
  }
  if (![...named].some((name) => !isCodingTestInput(name))) return
  const paths = await literalNodeImports(selected.files, visible, (file) => read(file.hash))
  if (paths && [...named].every((name) => paths.has(name))) return [...paths]
}

// Used independently on the author's original snapshot and on the developer's
// current public tests. Nothing is cached or transferred between those roles.
export async function literalNodeImports(
  roots: readonly string[],
  visible: ReadonlyMap<string, CodingFileEntry>,
  read: (entry: CodingFileEntry) => Promise<Buffer>,
) {
  const paths = new Set(roots)
  let remaining = 32 * 1024
  for (const path of paths) {
    const file = visible.get(path)
    if (
      paths.size > 16 ||
      !file ||
      privateCodingPath.test(path) ||
      !/\.[mc]?[jt]s$/u.test(path) ||
      file.size > remaining
    )
      return
    const raw = await read(file)
    remaining -= raw.length
    const text = raw.toString('utf8')
    if (
      remaining < 0 ||
      raw.includes(0) ||
      !Buffer.from(text).equals(raw) ||
      /\b(?:import|require)\s*(?:\(|\/\*)/u.test(text)
    )
      return
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (isBuiltin(fileName)) {
        if (/^(?:node:)?(?:fs|module)(?:\/|$)/u.test(fileName)) return
        continue
      }
      if (!/^\.\.?\//u.test(fileName)) return
      const local = posix.join(posix.dirname(path), fileName)
      if (!visible.has(local)) return
      paths.add(local)
    }
  }
  return paths
}
