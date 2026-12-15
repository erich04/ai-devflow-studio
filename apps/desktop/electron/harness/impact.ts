import { posix } from 'node:path'
import ts from 'typescript'
import { sourceLanguage, localImports } from './languages'
import type { CodingCandidateWorkspace, CodingFileEntry } from '../coding-candidate-workspace'
import type { NativeCodingSession } from '../native-coding-session'
import { isCodingTestInput } from '../coding-test-inputs'

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs']
const isSource = (file: string) => Boolean(sourceLanguage(file))

// A conservative relative-import graph. Never evaluate repository JS, plugins,
// tsconfig or follow an import outside the visible manifest.
export function resolveFile(visible: ReadonlyMap<string, unknown>, from: string, specifier: string, mode: 'first' | 'unique' = 'first') {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return
  const file = posix.join(posix.dirname(from), specifier)
  const stem = file.replace(/\.[cm]?jsx?$/u, '')
  if (visible.has(file)) return file
  const candidates = [...extensions.map(ext => stem + ext), ...extensions.map(ext => posix.join(file, 'index' + ext))]
  if (mode === 'first') return candidates.find(path => visible.has(path))
  const matches = candidates.filter(path => visible.has(path))
  return matches.length === 1 ? matches[0] : undefined
}

interface Edge { path: string; line: number }
interface Link extends Edge { hash: string; via: string; depth: number; test: boolean }

function neighbors(files: Map<string, CodingFileEntry>, edges: Map<string, Edge[]>, start: string, depth: number) {
  const seen = new Set([start])
  const links: Link[] = []
  let frontier = [start]
  for (let level = 1; level <= depth && frontier.length; level++) {
    const next: string[] = []
    for (const via of frontier) for (const edge of edges.get(via) ?? []) {
      if (seen.has(edge.path)) continue
      seen.add(edge.path)
      links.push({ ...edge, via, depth: level, hash: files.get(edge.path)!.hash, test: isCodingTestInput(edge.path) })
      next.push(edge.path)
    }
    frontier = next
  }
  // Keep a route to a regression test even when many direct callers exist.
  const selected = links.slice(0, 16)
  const test = links.find(link => link.test)
  if (test && !selected.includes(test)) selected[selected.length - 1] = test
  return { selected, total: links.length }
}

export async function traceImpact(workspace: CodingCandidateWorkspace, readable: (file: string) => void,
  path: string, expectedHash: string, signal: AbortSignal) {
  signal.throwIfAborted()
  readable(path)
  const manifest = await workspace.inspectCached()
  const language = sourceLanguage(path)
  if (!language) return { available: false, reason: 'Use search_text for languages outside JS/TS, Python and Ruby.' }
  const files = new Map<string, CodingFileEntry>()
  for (const entry of manifest.files) {
    if (sourceLanguage(entry.path) !== language) continue
    try { readable(entry.path) } catch { continue }
    files.set(entry.path, entry)
  }
  if (files.get(path)?.hash !== expectedHash) return { error: 'source_changed', advice: 'Read the current file before tracing again.' }
  const forward = new Map<string, Edge[]>(), reverse = new Map<string, Edge[]>()
  const directory = posix.dirname(path) + '/'
  const priority = (p: string) => p === path ? 0 : p.startsWith(directory) ? 1 : 2
  let bytes = 0, scanned = 0, truncated = false
  for (const entry of [...files.values()].sort((a, b) => priority(a.path) - priority(b.path))) {
    signal.throwIfAborted()
    if (bytes >= 12 * 1024 ** 2 || scanned >= 1500) break
    if (entry.size > 512 * 1024 || bytes + entry.size > 12 * 1024 ** 2) continue
    const source = await workspace.read(entry.path)
    if (source.hash !== entry.hash) return { error: 'source_changed' }
    bytes += entry.size
    if (source.bytes.includes(0)) continue
    scanned++
    const text = source.bytes.toString('utf8')
    const refs = language === 'JS/TS' ? ts.preProcessFile(text, true, true).importedFiles : []
    const local = language === 'JS/TS' ? [] : localImports(files, entry.path, text)
    if (local.length > 256) truncated = true
    for (const edge of local.slice(0, 256)) {
      const callers = reverse.get(edge.path) ?? []
      callers.push({ path: entry.path, line: edge.line })
      reverse.set(edge.path, callers)
    }
    if (refs.length > 256) truncated = true
    const dependencies: Edge[] = local.slice(0, 256)
    let position = 0, line = 1
    for (const ref of refs.slice(0, 256)) {
      if (ref.fileName.length > 1000) { truncated = true; continue }
      const target = resolveFile(files, entry.path, ref.fileName)
      if (!target) continue
      while (position < ref.pos) if (text[position++] === '\n') line++
      dependencies.push({ path: target, line })
      const callers = reverse.get(target) ?? []
      callers.push({ path: entry.path, line })
      reverse.set(target, callers)
    }
    forward.set(entry.path, dependencies)
  }
  signal.throwIfAborted()
  const incoming = neighbors(files, reverse, path, 3), outgoing = neighbors(files, forward, path, 1)
  return { path, hash: expectedHash, revision: manifest.digest, scanned, scope: language === 'JS/TS' ? 'relative JS/TS imports, direct dependencies and up to three importer hops; inspect actual usage' : language + ' literal local import hints only. Check usage, module roots and dynamic dependencies manually.',
    partial: truncated || scanned < files.size || incoming.total > incoming.selected.length || outgoing.total > outgoing.selected.length,
    imports: outgoing.selected, importers: incoming.selected }
}

/** In a parallel read batch only the first eligible call owns the automatic
 * lookup. Cache hits, denial and retries never make it a delivery condition. */
export async function initialImpact(workspace: CodingCandidateWorkspace, readable: (file: string) => void,
  ctx: { session: NativeCodingSession; operationId: string; signal: AbortSignal }, path: string, hash: string) {
  const { session, operationId, signal } = ctx
  if (!session.binding || session.parent || !isSource(path)) return
  if (session.mode && session.mode !== 'agent' && !session.escalation) return
  const owner = session.toolReceipts.find(r => r.objectiveVersion === session.objectiveVersion &&
    ['trace_impact', 'read_file', 'read_ranges'].includes(r.name) && typeof r.input.path === 'string' && isSource(r.input.path))
  if (owner?.id !== operationId) return
  try {
    const result = await traceImpact(workspace, readable, path, hash, signal)
    if (!result.importers || !(result.importers.length + result.imports.length)) return
    const select = (links: Link[]) => links.slice(0, 4).map(({ path, via, line, test }) => ({ path, via, line, test }))
    return { scope: result.scope, partial: result.partial || result.importers.length > 4 || result.imports.length > 4,
      imports: select(result.imports), importers: select(result.importers) }
  } catch {
    signal.throwIfAborted()
    return
  }
}
