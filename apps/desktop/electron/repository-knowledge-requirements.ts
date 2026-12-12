import { createHash } from 'node:crypto'
import { knowledgeFrontMatterList, readKnowledgeFrontMatter, sourceGateStages, type KnowledgeSourceCheck } from '@ai-devflow/shared'

const fields = ['requires_scripts', 'requires_dependencies', 'requires_package_manager', 'requires_sources'] as const
const sourceName = /^(?<path>(?:[\p{L}\d_-][\p{L}\d_.-]*\/){0,12}[\p{L}\d_-][\p{L}\d_.-]*\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|rb|cs|php|c|cpp|h|sql|vue|svelte))@sha256:(?<hash>[\da-f]{64})$/u
const dependency = /^((?:@[\w.-]+\/)?[\w.-]+)(?:@([~^]?[\w.+-]+))?$/u

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function own(map: Record<string, unknown>, key: string) {
  return Object.hasOwn(map, key) ? map[key] : undefined
}

/** One bounded, lazy set of Git-tracked facts per snapshot. The declarations
 * cannot select a shell command, a search expression or a network address. */
export function createKnowledgeSourceChecker(read: (relativePath: string) => Promise<Buffer | undefined>) {
  const sources = new Map<string, Promise<string | undefined>>()
  let manifest: Promise<Record<string, unknown> | undefined> | undefined
  async function loadPackage() {
    const raw = await read('package.json')
    if (!raw) return
    try {
      const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      if (json && typeof json === 'object' && !Array.isArray(json)) return record(json)
    } catch { /* An invalid package file cannot be evidence. */ }
    return undefined
  }
  return async (sourcePath: string, markdown: string): Promise<KnowledgeSourceCheck | undefined> => {
    const text = markdown.replace(/^\uFEFF/u, '')
    if (!text.startsWith('---')) return
    const end = text.indexOf('\n---', 3)
    const header = text.slice(3, end < 0 ? undefined : end)
    const keys = [...header.matchAll(/^\s*(requires_(?:scripts|dependencies|package_manager|sources))\s*:/gmu)].map(m => m[1]!)
    if (!keys.length) return
    const meta = readKnowledgeFrontMatter(text)
    const gateStages = sourceGateStages(sourcePath, meta.fields)
    const check = (status: KnowledgeSourceCheck['status'], target?: string): KnowledgeSourceCheck =>
      ({ sourcePath, gateStages, status, ...(target ? { target } : {}) })
    if (meta.status !== 'present' || new Set(keys).size !== keys.length) return check('invalid_requirement')
    for (const field of fields) {
      if (!keys.includes(field)) continue
      const names = knowledgeFrontMatterList(meta.fields[field])
      if (!names.length || names.length > 8 || names.some(name => name.length > 320)) return check('invalid_requirement')
      if (field === 'requires_sources') {
        for (const name of names) {
          const match = sourceName.exec(name)?.groups
          if (!match) return check('invalid_requirement')
          const file = match.path!
          if (!sources.has(file)) {
            if (sources.size >= 32) return check('source_unavailable', file)
            sources.set(file, read(file).then(raw => raw ? createHash('sha256').update(raw).digest('hex') : undefined))
          }
          const digest = await sources.get(file)
          if (!digest) return check('source_unavailable', file)
          if (digest !== match.hash) return check('source_changed', file)
        }
        continue
      }
      const pkg = await (manifest ??= loadPackage())
      if (!pkg) return check('manifest_unavailable')
      if (field === 'requires_package_manager') {
        if (names.length !== 1 || !/^(?:npm|pnpm|yarn|bun)@[\w.+-]+$/u.test(names[0]!)) return check('invalid_requirement')
        if (pkg.packageManager !== names[0]) return check('package_manager_mismatch', names[0])
      } else if (field === 'requires_scripts') {
        for (const name of names) {
          if (!/^[\w:.-]{1,100}$/u.test(name)) return check('invalid_requirement')
          const script = own(record(pkg.scripts), name)
          if (typeof script !== 'string' || !script.trim()) return check('missing_script', name)
        }
      } else {
        for (const name of names) {
          const match = dependency.exec(name)
          if (!match) return check('invalid_requirement')
          const resolved = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
            .some(key => {
              const value = own(record(pkg[key]), match[1]!)
              return typeof value === 'string' && value.trim() && (!match[2] || match[2] === value)
            })
          if (!resolved) return check('dependency_mismatch', name)
        }
      }
    }
    return check('verified')
  }
}
