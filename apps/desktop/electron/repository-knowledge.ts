import { createKnowledgeSourceChecker } from './repository-knowledge-requirements'
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  collectKnowledgeLinkTargetPaths,
  DEFAULT_KNOWLEDGE_ROOT,
  extractMarkdownAnchors,
  indexKnowledgeSources,
  PROJECT_INSTRUCTIONS_MAX_BYTES,
  truncateUtf8,
  type KnowledgeChunk,
  type KnowledgeDocument,
  type KnowledgeDocumentCategory,
  type KnowledgeEntity,
  type KnowledgeRelation,
  type KnowledgeSourceCheck,
  type KnowledgeSourceFile,
  type LocalProject,
  type ProjectInstructionsSnapshot,
  type RepositoryKnowledgeLinkTarget,
  type RepositoryKnowledgeSnapshot,
  type RepositoryKnowledgeWarning,
} from '@ai-devflow/shared'

export type {
  RepositoryKnowledgeSnapshot,
  RepositoryKnowledgeWarning,
} from '@ai-devflow/shared'

const execFile = promisify(execFileCallback)
const MAX_FILE_BYTES = 256 * 1024
const MAX_FILES = 256
const MAX_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_TOTAL_CHARACTERS = 2_000_000
const MAX_CHUNKS = 4_096
const MAX_TAGS_PER_DOCUMENT = 32
const MAX_TOTAL_TAGS = 1_024
const MAX_TAG_CHARACTERS = 128
const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.vite',
])

function pathIdentifier(sourcePath: string): string {
  return createHash('sha256').update(sourcePath).digest('hex').slice(0, 20)
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' &&
    !path.isAbsolute(relative)
}

function isExcludedPath(sourcePath: string): boolean {
  return sourcePath.split('/').slice(0, -1).some((segment) =>
    EXCLUDED_DIRECTORIES.has(segment) ||
    (segment.startsWith('.') && segment.toLocaleLowerCase().includes('cache')),
  )
}

async function resolveSafeRegularFile(
  root: string,
  sourcePath: string,
): Promise<string | null> {
  if (
    path.posix.isAbsolute(sourcePath) ||
    sourcePath.includes('\\') ||
    path.posix.normalize(sourcePath) !== sourcePath ||
    sourcePath.split('/').includes('..')
  ) {
    return null
  }

  let candidate = root
  for (const segment of sourcePath.split('/')) {
    candidate = path.join(candidate, segment)
    const metadata = await lstat(candidate)
    if (metadata.isSymbolicLink()) return null
  }
  const resolved = await realpath(candidate)
  if (!isInsideRoot(root, resolved)) return null
  return (await lstat(resolved)).isFile() ? resolved : null
}

async function readSafeRegularFile(
  root: string,
  sourcePath: string,
): Promise<{ content: Buffer } | { tooLarge: true } | null> {
  const safePath = await resolveSafeRegularFile(root, sourcePath)
  if (!safePath) return null

  const handle = await open(safePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile()) return null
    if (metadata.size > MAX_FILE_BYTES) return { tooLarge: true }
    const resolvedAfterOpen = await realpath(safePath)
    if (!isInsideRoot(root, resolvedAfterOpen)) return null
    const pathMetadata = await lstat(resolvedAfterOpen)
    if (
      !pathMetadata.isFile() ||
      pathMetadata.dev !== metadata.dev ||
      pathMetadata.ino !== metadata.ino
    ) {
      return null
    }
    return await readBoundedContent(handle)
  } finally {
    await handle.close()
  }
}

async function readBoundedContent(
  handle: FileHandle,
): Promise<{ content: Buffer } | { tooLarge: true }> {
  const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1)
  let offset = 0
  while (offset < buffer.byteLength) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.byteLength - offset,
      offset,
    )
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return offset > MAX_FILE_BYTES
    ? { tooLarge: true }
    : { content: buffer.subarray(0, offset) }
}

function documentEntityKind(
  category: KnowledgeDocumentCategory,
): KnowledgeEntity['kind'] {
  if (category === 'adr') return 'decision'
  if (category === 'skill_rule' || category === 'mcp_rule') return 'skill'
  return 'standard'
}

function remapStableKnowledgeIds(index: {
  documents: KnowledgeDocument[]
  chunks: KnowledgeChunk[]
}): {
  documents: KnowledgeDocument[]
  chunks: KnowledgeChunk[]
  entities: KnowledgeEntity[]
  relations: KnowledgeRelation[]
} {
  const documentIds = new Map(index.documents.map((document) => [
    document.sourcePath,
    `repository-knowledge-document-${pathIdentifier(document.sourcePath)}`,
  ]))
  const chunkCounts = new Map<string, number>()
  const documents = index.documents.map((document) => ({
    ...document,
    id: documentIds.get(document.sourcePath)!,
  }))
  const documentEntities: KnowledgeEntity[] = documents.map((document) => ({
    id: document.id,
    label: document.title,
    kind: documentEntityKind(document.category),
    sourcePath: document.sourcePath,
  }))
  const termEntities = new Map<string, KnowledgeEntity>()
  const relations: KnowledgeRelation[] = []
  const relationIds = new Set<string>()

  for (const document of documents) {
    for (const tag of document.tags) {
      const termId = `repository-knowledge-term-${pathIdentifier(tag)}`
      if (!termEntities.has(termId)) {
        termEntities.set(termId, {
          id: termId,
          label: tag,
          kind: 'term',
          sourcePath: document.sourcePath,
        })
      }
      const relationId = `repository-knowledge-relation-${pathIdentifier(
        `${document.sourcePath}\0${tag}`,
      )}`
      if (relationIds.has(relationId)) continue
      relationIds.add(relationId)
      relations.push({
        id: relationId,
        source: document.id,
        target: termId,
        label: 'defines',
      })
    }
  }

  return {
    documents,
    chunks: index.chunks.map((chunk) => {
      const chunkNumber = (chunkCounts.get(chunk.sourcePath) ?? 0) + 1
      chunkCounts.set(chunk.sourcePath, chunkNumber)
      const documentId = documentIds.get(chunk.sourcePath)!
      return {
        ...chunk,
        id: `${documentId}-chunk-${chunkNumber}`,
        documentId,
      }
    }),
    entities: [...documentEntities, ...termEntities.values()],
    relations,
  }
}

function splitMarkdownChunkSegments(markdown: string): string[] {
  const segments: string[] = []
  let currentLines: string[] = []

  for (const line of markdown.split('\n')) {
    if (/^(#{1,3})\s+(.+)$/u.test(line.trim()) && currentLines.join('\n').trim()) {
      segments.push(currentLines.join('\n'))
      currentLines = []
    }
    currentLines.push(line)
  }
  if (currentLines.join('\n').trim()) segments.push(currentLines.join('\n'))
  return segments.length > 0 ? segments : [markdown]
}

function boundTagValue(
  rawValue: string,
  maxTags: number,
): { tags: string[]; truncated: boolean } {
  const value = rawValue.replace(/^\[/u, '').replace(/\]$/u, '')
  const tags: string[] = []
  let truncated = false
  let segmentStart = 0

  for (let index = 0; index <= value.length; index += 1) {
    if (index < value.length && value[index] !== ',') continue
    const normalized = value
      .slice(segmentStart, index)
      .trim()
      .replace(/^"|"$/gu, '')
      .toLocaleLowerCase()
    segmentStart = index + 1
    if (!normalized) continue
    if (tags.length >= maxTags) {
      truncated = true
      break
    }
    const characters = Array.from(normalized)
    if (characters.length > MAX_TAG_CHARACTERS) truncated = true
    tags.push(characters.slice(0, MAX_TAG_CHARACTERS).join(''))
  }

  return { tags, truncated }
}

function boundSourceMetadata(sources: KnowledgeSourceFile[]): {
  sources: KnowledgeSourceFile[]
  truncated: boolean
} {
  let remainingTags = MAX_TOTAL_TAGS
  let truncated = false
  const bounded = sources.map((source) => {
    if (!source.markdown.startsWith('---')) return source
    const endIndex = source.markdown.indexOf('\n---', 3)
    if (endIndex === -1) return source
    const frontmatterLines = source.markdown.slice(3, endIndex).trim().split('\n')
    const tagLineIndexes = frontmatterLines.flatMap((line, index) => {
      const separatorIndex = line.indexOf(':')
      return separatorIndex !== -1 && line.slice(0, separatorIndex).trim() === 'tags'
        ? [index]
        : []
    })
    const activeTagLineIndex = tagLineIndexes.at(-1)
    if (activeTagLineIndex === undefined) return source
    const activeLine = frontmatterLines[activeTagLineIndex]!
    const separatorIndex = activeLine.indexOf(':')
    const tagResult = boundTagValue(
      activeLine.slice(separatorIndex + 1).trim(),
      Math.min(MAX_TAGS_PER_DOCUMENT, remainingTags),
    )
    if (tagResult.truncated) truncated = true
    remainingTags -= tagResult.tags.length
    for (const tagLineIndex of tagLineIndexes) {
      frontmatterLines[tagLineIndex] = tagLineIndex === activeTagLineIndex
        ? `tags: [${tagResult.tags.map((tag) => JSON.stringify(tag)).join(', ')}]`
        : 'tags: []'
    }
    return {
      ...source,
      markdown: `---\n${frontmatterLines.join('\n')}\n---${source.markdown.slice(endIndex + 4)}`,
    }
  })
  return { sources: bounded, truncated }
}

function boundSourcesForChunkLimit(sources: KnowledgeSourceFile[]): {
  sources: KnowledgeSourceFile[]
  truncated: boolean
} {
  let usedChunks = 0
  let truncated = false
  const bounded = sources.map((source, index) => {
    const remainingDocuments = sources.length - index - 1
    const availableChunks = Math.max(1, MAX_CHUNKS - usedChunks - remainingDocuments)
    const segments = splitMarkdownChunkSegments(source.markdown)
    const acceptedSegments = segments.slice(0, availableChunks)
    usedChunks += acceptedSegments.length
    if (acceptedSegments.length < segments.length) truncated = true
    return acceptedSegments.length === segments.length
      ? source
      : { ...source, markdown: acceptedSegments.join('\n') }
  })
  return { sources: bounded, truncated }
}

const WARNING_ORDER: readonly RepositoryKnowledgeWarning[] = [
  'unsafe_path_skipped',
  'path_limit_exceeded',
  'depth_limit_exceeded',
  'file_count_limit_exceeded',
  'file_size_limit_exceeded',
  'total_size_limit_exceeded',
  'character_limit_exceeded',
  'chunk_limit_exceeded',
  'metadata_limit_exceeded',
]

export type RepositoryKnowledgeService = {
  index(project: LocalProject): Promise<RepositoryKnowledgeSnapshot>
}

/**
 * Repository-relative knowledge directory (ADR 0025). `''` means the whole
 * repository. Unsafe values fall back to the default directory.
 */
export function normalizeKnowledgeRoot(value: string | undefined): string {
  if (value === undefined) return DEFAULT_KNOWLEDGE_ROOT
  const trimmed = value.trim().replace(/\/+$/u, '')
  if (trimmed === '' || trimmed === '.') return ''
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    path.posix.normalize(trimmed) !== trimmed ||
    trimmed.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')
  ) {
    return DEFAULT_KNOWLEDGE_ROOT
  }
  return trimmed
}

function sha256Digest(content: Buffer | string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

function checkerFor(root: string) {
  return createKnowledgeSourceChecker(async relative => {
    if (isExcludedPath(relative)) return
    try {
      const { stdout } = await execFile('git', ['--literal-pathspecs', 'ls-files', '-sz', '--', relative],
        { cwd: root, maxBuffer: 16_384, timeout: 5_000, encoding: 'utf8', windowsHide: true })
      const rows = stdout.split('\0').filter(Boolean)
      if (rows.length !== 1 || !/^100(?:644|755) [\da-f]+ 0\t/u.test(rows[0]!) || rows[0]!.split('\t')[1] !== relative) return
      const file = await readSafeRegularFile(root, relative)
      return file && 'content' in file ? file.content : undefined
    } catch { return }
  })
}

export type SelectedKnowledgeSource =
  | { status: 'current'; markdown: string; contentDigest: string; sourcePath: string }
  | { status: 'missing' | 'untracked' | 'unverified' }

/** Exact verification for a host-selected source. A bounded index is not a deletion manifest. */
export async function readSelectedKnowledgeSource(
  projectPath: string, knowledgeRoot: string, sourcePath: string,
): Promise<SelectedKnowledgeSource> {
  return readExactKnowledgeFile(projectPath, knowledgeRoot, sourcePath, false)
}

/** A single declarative model file in the actual knowledge root, never a caller-supplied path. */
export function readSelectedKnowledgeModel(projectPath: string, knowledgeRoot: string): Promise<SelectedKnowledgeSource> {
  return readExactKnowledgeFile(projectPath, knowledgeRoot, knowledgeRoot ? `${knowledgeRoot}/model.json` : 'model.json', true)
}

async function readExactKnowledgeFile(
  projectPath: string, knowledgeRoot: string, sourcePath: string, model: boolean,
): Promise<SelectedKnowledgeSource> {
  if (!sourcePath || sourcePath.length > 500 || /[\u0000-\u001f\\]/u.test(sourcePath) ||
      path.posix.normalize(sourcePath) !== sourcePath || sourcePath.startsWith('/') ||
      sourcePath.split('/').includes('..') || (!model && !/\.(md|markdown)$/iu.test(sourcePath)) ||
      /^(AGENTS|CLAUDE)\.md$/iu.test(sourcePath) ||
      isExcludedPath(sourcePath) || normalizeKnowledgeRoot(knowledgeRoot) !== knowledgeRoot ||
      (knowledgeRoot !== '' && !sourcePath.startsWith(`${knowledgeRoot}/`))) return { status: 'unverified' }
  let root: string
  try {
    root = await realpath(projectPath)
    if (!(await lstat(root)).isDirectory()) return { status: 'unverified' }
    const { stdout } = await execFile('git', ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--', sourcePath],
      { cwd: root, maxBuffer: 16_384, timeout: 5_000, encoding: 'utf8' })
    if (!stdout.split('\0').includes(sourcePath)) return { status: 'untracked' }
  } catch { return { status: 'unverified' } }
  try {
    const file = await readSafeRegularFile(root, sourcePath)
    if (!file || !('content' in file)) return { status: 'unverified' }
    const markdown = new TextDecoder('utf-8', { fatal: true }).decode(file.content)
    const check = !model && await checkerFor(root)(sourcePath, markdown)
    if (check && check.status !== 'verified') return { status: 'unverified' }
    return { status: 'current', sourcePath, markdown, contentDigest: sha256Digest(file.content) }
  } catch (error) {
    // Root disappearance or a Git failure must never be mistaken for a deleted document.
    if (isNotFoundError(error)) {
      try { if ((await lstat(root)).isDirectory()) return { status: 'missing' } } catch { /* unverified */ }
    }
    return { status: 'unverified' }
  }
}

const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const

/** Root AGENTS.md, falling back to CLAUDE.md, as the executors discover them. */
async function readProjectInstructions(root: string): Promise<ProjectInstructionsSnapshot | null> {
  for (const sourcePath of PROJECT_INSTRUCTION_FILES) {
    let file: Awaited<ReturnType<typeof readSafeRegularFile>>
    try {
      file = await readSafeRegularFile(root, sourcePath)
    } catch {
      file = null
    }
    if (!file) continue
    if ('tooLarge' in file) {
      // Larger than the per-file read bound; recorded without content.
      return { sourcePath, content: '', bytes: MAX_FILE_BYTES + 1, contentDigest: 'unavailable', truncated: true }
    }
    const bounded = truncateUtf8(file.content.toString('utf8'), PROJECT_INSTRUCTIONS_MAX_BYTES)
    return {
      sourcePath,
      content: bounded.value,
      bytes: file.content.byteLength,
      contentDigest: sha256Digest(file.content),
      truncated: bounded.truncated,
    }
  }
  return null
}

const MAX_LINK_TARGETS = 256
const MAX_ANCHOR_TARGETS = 64
const MAX_ANCHORS_PER_TARGET = 1_024

function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Existence of a repository-relative path without following symbolic links. */
async function inspectLinkTarget(
  root: string,
  sourcePath: string,
): Promise<RepositoryKnowledgeLinkTarget['kind']> {
  if (
    path.posix.isAbsolute(sourcePath) ||
    sourcePath.includes('\\') ||
    path.posix.normalize(sourcePath) !== sourcePath ||
    sourcePath.split('/').includes('..')
  ) {
    return 'unsupported'
  }
  let candidate = root
  let metadata: Stats | undefined
  for (const segment of sourcePath.split('/')) {
    candidate = path.join(candidate, segment)
    try {
      metadata = await lstat(candidate)
    } catch (error) {
      return isNotFoundError(error) ? 'missing' : 'unsupported'
    }
    if (metadata.isSymbolicLink()) return 'unsupported'
  }
  if (!metadata) return 'unsupported'
  return metadata.isFile() ? 'file' : metadata.isDirectory() ? 'directory' : 'unsupported'
}

/**
 * Link targets of the indexed documents that are not indexed themselves (K4 checks).
 * Markdown targets are read with the same safe, bounded reader to list their anchors.
 */
async function resolveLinkTargets(
  root: string,
  documents: readonly KnowledgeDocument[],
): Promise<RepositoryKnowledgeLinkTarget[]> {
  const targets: RepositoryKnowledgeLinkTarget[] = []
  let anchorReads = 0
  for (const targetPath of collectKnowledgeLinkTargetPaths(documents).slice(0, MAX_LINK_TARGETS)) {
    const kind = await inspectLinkTarget(root, targetPath)
    if (kind === 'file' && /\.(md|markdown)$/iu.test(targetPath) && anchorReads < MAX_ANCHOR_TARGETS) {
      anchorReads += 1
      let file: Awaited<ReturnType<typeof readSafeRegularFile>> = null
      try {
        file = await readSafeRegularFile(root, targetPath)
      } catch {
        file = null
      }
      const anchors = file && 'content' in file ? extractMarkdownAnchors(file.content.toString('utf8')) : undefined
      // Without the complete anchor list a missing anchor could be a false alarm.
      if (anchors && anchors.length <= MAX_ANCHORS_PER_TARGET) {
        targets.push({ path: targetPath, kind, anchors })
        continue
      }
    }
    targets.push({ path: targetPath, kind })
  }
  return targets
}

export function createRepositoryKnowledgeService(options: {
  now?: () => string
  /** Repository-relative knowledge directory; defaults to `docs/knowledge`, `''` = whole repository. */
  knowledgeRoot?: string
} = {}): RepositoryKnowledgeService {
  const now = options.now ?? (() => new Date().toISOString())
  const knowledgeRoot = normalizeKnowledgeRoot(options.knowledgeRoot)
  const pathspecs = knowledgeRoot
    ? [`${knowledgeRoot}/*.md`, `${knowledgeRoot}/*.markdown`]
    : ['*.md', '*.markdown']

  return {
    async index(project) {
      const indexedAt = now()
      const root = await realpath(project.path)
      const { stdout } = await execFile(
        'git',
        ['ls-files', '-z', '--cached', '--', ...pathspecs],
        { cwd: root, maxBuffer: 2 * 1024 * 1024, timeout: 10_000, windowsHide: true },
      )
      const relativePaths = stdout
        .split('\0')
        .filter(Boolean)
        .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
      const warnings = new Set<RepositoryKnowledgeWarning>()
      const sources: KnowledgeSourceFile[] = []
      const checkSource = checkerFor(root)
      const sourceChecks: KnowledgeSourceCheck[] = []
      const contentDigests = new Map<string, string>()
      let totalBytes = 0
      let totalCharacters = 0
      let inspectedCandidates = 0
      for (const sourcePath of relativePaths) {
        if (isExcludedPath(sourcePath)) continue
        if (sourcePath.length > 1_024 || Buffer.byteLength(sourcePath, 'utf8') > 1_024) {
          warnings.add('path_limit_exceeded')
          continue
        }
        if (sourcePath.split('/').length - 1 > 16) {
          warnings.add('depth_limit_exceeded')
          continue
        }
        if (inspectedCandidates >= MAX_FILES) {
          warnings.add('file_count_limit_exceeded')
          break
        }
        inspectedCandidates += 1
        let file: Awaited<ReturnType<typeof readSafeRegularFile>>
        try {
          file = await readSafeRegularFile(root, sourcePath)
        } catch (error) {
          // Git's index still lists unstaged deletions. Absence is a complete
          // observation, so recorded manifests can report the missing file.
          if (isNotFoundError(error)) continue
          file = null
        }
        if (!file) {
          warnings.add('unsafe_path_skipped')
          continue
        }
        if ('tooLarge' in file) {
          warnings.add('file_size_limit_exceeded')
          continue
        }
        const { content } = file
        if (totalBytes + content.byteLength > MAX_TOTAL_BYTES) {
          warnings.add('total_size_limit_exceeded')
          break
        }
        const markdown = content.toString('utf8').replace(/^\uFEFF/u, '')
        const characterCount = Array.from(markdown).length
        if (totalCharacters + characterCount > MAX_TOTAL_CHARACTERS) {
          warnings.add('character_limit_exceeded')
          break
        }
        totalBytes += content.byteLength
        totalCharacters += characterCount
        const check = await checkSource(sourcePath, markdown)
        if (check) {
          sourceChecks.push(check)
          if (check.status !== 'verified') continue
        }
        sources.push({
          sourcePath,
          markdown,
          updatedAt: indexedAt,
        })
        contentDigests.set(sourcePath, sha256Digest(content))
      }
      const metadataBoundedSources = boundSourceMetadata(sources)
      if (metadataBoundedSources.truncated) {
        warnings.add('metadata_limit_exceeded')
      }
      const boundedSources = boundSourcesForChunkLimit(metadataBoundedSources.sources)
      if (boundedSources.truncated) warnings.add('chunk_limit_exceeded')
      const index = indexKnowledgeSources(boundedSources.sources)
      const fullMarkdownByPath = new Map(sources.map((source) => [
        source.sourcePath,
        source.markdown,
      ]))
      index.documents = index.documents.map((document) => ({
        ...document,
        markdown: fullMarkdownByPath.get(document.sourcePath)!,
        contentDigest: contentDigests.get(document.sourcePath)!,
      }))
      const remappedIndex = remapStableKnowledgeIds(index)
      if (remappedIndex.chunks.length > MAX_CHUNKS) {
        warnings.add('chunk_limit_exceeded')
        remappedIndex.chunks.length = MAX_CHUNKS
      }
      const projectInstructions = await readProjectInstructions(root)
      // Not part of contentHash: link targets inform the knowledge page only, never a Gate.
      const linkTargets = await resolveLinkTargets(root, remappedIndex.documents)
      const contentHash = createHash('sha256')
        .update(JSON.stringify({
          knowledgeRoot,
          ...(sourceChecks.length ? { sourceChecks } : {}),
          sources: sources.map(({ sourcePath, markdown }) => ({ sourcePath, markdown })),
          instructions: projectInstructions
            ? { sourcePath: projectInstructions.sourcePath, contentDigest: projectInstructions.contentDigest }
            : null,
        }))
        .digest('hex')

      return {
        projectId: project.id,
        contentHash: `sha256:${contentHash}`,
        knowledgeRoot,
        projectInstructions,
        linkTargets,
        ...(sourceChecks.length ? { sourceChecks } : {}),
        documents: remappedIndex.documents,
        chunks: remappedIndex.chunks,
        entities: remappedIndex.entities,
        relations: remappedIndex.relations,
        indexedAt,
        truncated: warnings.size > 0,
        warnings: WARNING_ORDER.filter((warning) => warnings.has(warning)),
      }
    },
  }
}
