import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { assembleKnowledgeStageContext, checkKnowledgeDirectory } from '@ai-devflow/shared'
import type { LocalProject } from '@ai-devflow/shared'
import type { RepositoryKnowledgeSnapshot } from '@ai-devflow/shared'
import { createHash } from 'node:crypto'
import { createRepositoryKnowledgeCache } from './repository-knowledge-cache'
import { createRepositoryKnowledgeService, readSelectedKnowledgeSource } from './repository-knowledge'

const execFile = promisify(execFileCallback)
const indexedAt = '2026-08-01T12:00:00.000Z'
const FILE_SYSTEM_STRESS_TEST_TIMEOUT_MS = 30_000
// Boundary tests below index the whole repository; the default is docs/knowledge (ADR 0025).
const wholeRepository = ''
const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(tempDirectories.map((directory) =>
    rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
  ))
  tempDirectories.length = 0
})

async function createTrackedRepository(
  files: Record<string, string | Buffer>,
): Promise<LocalProject> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-knowledge-'))
  tempDirectories.push(root)
  await execFile('git', ['init', '--quiet'], { cwd: root })

  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, relativePath)
    await mkdir(path.dirname(absolutePath), { recursive: true })
    await writeFile(absolutePath, content)
  }
  if (Object.keys(files).length > 0) {
    await execFile('git', ['add', '--', ...Object.keys(files)], { cwd: root })
  }

  return {
    id: 'project-repository-knowledge',
    name: 'repository-knowledge',
    path: root,
    packageManager: 'pnpm',
    detectedTestCommand: 'pnpm test',
    testCommand: 'pnpm test -- --run',
    createdAt: indexedAt,
    updatedAt: indexedAt,
  }
}

describe('createRepositoryKnowledgeService', () => {
  it.each(['file', 'directory'] as const)('detects a referenced document deleted with its %s before Git stages the deletion', async (deletedKind) => {
    const removedPath = 'docs/knowledge/obsolete/removed.md'
    const project = await createTrackedRepository({
      'docs/knowledge/keep.md': '# Keep\n\nCurrent guidance.',
      [removedPath]: '# Removed\n\nOld guidance.',
    })
    const service = createRepositoryKnowledgeService({ now: () => indexedAt })
    const before = await service.index(project)
    const { manifest } = assembleKnowledgeStageContext({
      documents: before.documents,
      stage: 'clarify',
      knowledgeRoot: before.knowledgeRoot ?? null,
      injectInstructions: false,
      canReadFiles: false,
    })

    await rm(path.join(project.path, deletedKind === 'file' ? removedPath : path.dirname(removedPath)), { recursive: true })
    const after = await service.index(project)
    const report = checkKnowledgeDirectory({
      documents: after.documents,
      knowledgeRoot: after.knowledgeRoot ?? null,
      indexTruncated: after.truncated,
      recordedManifests: [{ manifest, recordedAt: indexedAt }],
    })

    expect(after.truncated).toBe(false)
    expect(after.warnings).toEqual([])
    expect(after.documents.map(({ sourcePath }) => sourcePath)).toEqual(['docs/knowledge/keep.md'])
    expect(report.manifestCheck).toBe('checked')
    expect(report.findings).toContainEqual({
      code: 'manifest_file_missing',
      sourcePath: removedPath,
      manifestCount: 1,
      lastRecordedAt: indexedAt,
      stages: ['clarify'],
    })
  })

  it('indexes Git-managed Markdown in canonical path order with a deterministic snapshot hash', async () => {
    const project = await createTrackedRepository({
      'z-last.markdown': '# Last\n\nLast guidance.',
      'docs/a-first.md': '# First\n\nFirst guidance.',
      'ignored.txt': 'not Markdown',
    })
    await writeFile(path.join(project.path, 'untracked.md'), '# Untracked')
    const service = createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository })

    const first = await service.index(project)
    const second = await service.index(project)

    expect(first).toEqual(second)
    expect(first).toMatchObject({
      projectId: project.id,
      indexedAt,
      truncated: false,
      warnings: [],
      contentHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(first.documents.map((document) => document.sourcePath)).toEqual([
      'docs/a-first.md',
      'z-last.markdown',
    ])
    expect(first.chunks.map((chunk) => chunk.sourcePath)).toEqual([
      'docs/a-first.md',
      'z-last.markdown',
    ])

    await writeFile(path.join(project.path, 'docs/a-first.md'), '# First\n\nChanged guidance.')
    const changed = await service.index(project)
    expect(changed.contentHash).not.toBe(first.contentHash)
  })

  it('assigns stable unique document and chunk IDs when basenames repeat', async () => {
    const project = await createTrackedRepository({
      'docs/guide.md': '# Docs Guide\n\nDocument guidance.',
      'standards/guide.md': '# Standards Guide\n\nStandards guidance.',
    })
    const service = createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository })

    const first = await service.index(project)
    const second = await service.index(project)

    expect(new Set(first.documents.map(({ id }) => id)).size).toBe(2)
    expect(new Set(first.chunks.map(({ id }) => id)).size).toBe(2)
    expect(first.documents.map(({ id }) => id)).toEqual(second.documents.map(({ id }) => id))
    expect(first.chunks.map(({ id }) => id)).toEqual(second.chunks.map(({ id }) => id))
    expect(first.chunks.map(({ documentId }) => documentId)).toEqual(
      first.documents.map(({ id }) => id),
    )
  })

  it('keeps duplicate-basename graph entities and tag relations unique and consistently remapped', async () => {
    const project = await createTrackedRepository({
      'docs/guide.md': [
        '---',
        'tags: [shared, security]',
        '---',
        '# Docs Guide',
      ].join('\n'),
      'standards/guide.md': [
        '---',
        'tags: [shared, quality]',
        '---',
        '# Standards Guide',
      ].join('\n'),
    })
    const service = createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository })

    const first = await service.index(project)
    const second = await service.index(project)
    const documentIds = new Set(first.documents.map(({ id }) => id))
    const documentEntities = first.entities.filter(({ kind }) => kind !== 'term')
    const termEntities = first.entities.filter(({ kind }) => kind === 'term')

    expect(documentEntities.map(({ id }) => id)).toEqual(first.documents.map(({ id }) => id))
    expect(new Set(first.entities.map(({ id }) => id)).size).toBe(first.entities.length)
    expect(termEntities.map(({ label }) => label).sort()).toEqual(['quality', 'security', 'shared'])
    expect(first.relations).toHaveLength(4)
    expect(new Set(first.relations.map(({ id }) => id)).size).toBe(first.relations.length)
    expect(first.relations.every(({ source }) => documentIds.has(source))).toBe(true)
    expect(first.relations.every(({ target }) =>
      termEntities.some(({ id }) => id === target),
    )).toBe(true)
    expect(first.entities).toEqual(second.entities)
    expect(first.relations).toEqual(second.relations)
  })

  it('bounds per-document and total graph metadata from tracked Markdown frontmatter', async () => {
    const project = await createTrackedRepository(Object.fromEntries(
      Array.from({ length: 40 }, (_, documentIndex) => [
        `docs/metadata-${documentIndex}.md`,
        [
          '---',
          `tags: [${Array.from({ length: 40 }, (_, tagIndex) =>
            `tag-${documentIndex}-${tagIndex}`).join(', ')}]`,
          '---',
          `# Metadata ${documentIndex}`,
        ].join('\n'),
      ]),
    ))

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(Math.max(...snapshot.documents.map((document) => document.tags.length))).toBe(32)
    expect(snapshot.relations).toHaveLength(1_024)
    expect(snapshot.warnings).toEqual(expect.arrayContaining(['metadata_limit_exceeded']))
    expect(snapshot.truncated).toBe(true)
  })

  it('does not follow a Git-managed Markdown symlink outside the project root', async () => {
    const project = await createTrackedRepository({})
    const outside = await mkdtemp(path.join(os.tmpdir(), 'devflow-knowledge-outside-'))
    tempDirectories.push(outside)
    const secretPath = path.join(outside, 'secret.md')
    await writeFile(secretPath, '# Secret\n\nMust not be indexed.')
    await symlink(secretPath, path.join(project.path, 'leak.md'))
    await execFile('git', ['add', '--', 'leak.md'], { cwd: project.path })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toEqual([])
    expect(snapshot.chunks).toEqual([])
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['unsafe_path_skipped'])
    expect(JSON.stringify(snapshot)).not.toContain(outside)
  })

  it('excludes generated dependency and hidden cache directories', async () => {
    const project = await createTrackedRepository({
      'docs/keep.md': '# Keep',
      'node_modules/package/readme.md': '# Dependency',
      'dist/generated.md': '# Dist',
      'build/generated.md': '# Build',
      '.next/cache.md': '# Next',
      'coverage/report.md': '# Coverage',
      '.cache/private.md': '# Cache',
      '.pytest_cache/private.md': '# Hidden tool cache',
    })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents.map(({ sourcePath }) => sourcePath)).toEqual(['docs/keep.md'])
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.warnings).toEqual([])
  })

  it('skips Markdown deeper than sixteen directories with a fixed safe warning', async () => {
    const tooDeep = `${Array.from({ length: 17 }, (_, index) => `d${index}`).join('/')}/deep.md`
    const project = await createTrackedRepository({
      'within-limit.md': '# Included',
      [tooDeep]: '# Too deep',
    })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents.map(({ sourcePath }) => sourcePath)).toEqual(['within-limit.md'])
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['depth_limit_exceeded'])
    expect(JSON.stringify(snapshot)).not.toContain(project.path)
  })

  it('skips a Markdown file larger than 256 KiB', async () => {
    const project = await createTrackedRepository({
      'small.md': '# Small',
      'oversized.md': Buffer.alloc(256 * 1024 + 1, 'a'),
    })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents.map(({ sourcePath }) => sourcePath)).toEqual(['small.md'])
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['file_size_limit_exceeded'])
  })

  it('indexes at most 256 Markdown files in canonical order', async () => {
    const files = Object.fromEntries(Array.from({ length: 257 }, (_, index) => [
      `docs/doc-${String(index).padStart(3, '0')}.md`,
      `# Document ${index}`,
    ]))
    const project = await createTrackedRepository(files)

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toHaveLength(256)
    expect(snapshot.documents.at(-1)?.sourcePath).toBe('docs/doc-255.md')
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['file_count_limit_exceeded'])
  }, FILE_SYSTEM_STRESS_TEST_TIMEOUT_MS)

  it('bounds file-system inspection even when tracked Markdown candidates are unsafe', async () => {
    const project = await createTrackedRepository({ 'z-safe.md': '# Safe' })
    const outside = await mkdtemp(path.join(os.tmpdir(), 'devflow-knowledge-candidate-limit-'))
    tempDirectories.push(outside)
    const secretPath = path.join(outside, 'secret.md')
    await writeFile(secretPath, '# Outside')
    const unsafePaths = Array.from({ length: 257 }, (_, index) =>
      `a-unsafe-${String(index).padStart(3, '0')}.md`,
    )
    await Promise.all(
      unsafePaths.map((sourcePath) => symlink(secretPath, path.join(project.path, sourcePath))),
    )
    await execFile('git', ['add', '--', ...unsafePaths], { cwd: project.path })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toEqual([])
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual([
      'unsafe_path_skipped',
      'file_count_limit_exceeded',
    ])
  }, FILE_SYSTEM_STRESS_TEST_TIMEOUT_MS)

  it('caps total indexed Markdown bytes at 4 MiB', async () => {
    const almost256KiB = '界'.repeat(87_381)
    const files = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [
      `docs/large-${String(index).padStart(2, '0')}.md`,
      almost256KiB,
    ]))
    const project = await createTrackedRepository(files)

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toHaveLength(16)
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['total_size_limit_exceeded'])
  })

  it('caps total indexed Markdown characters at two million', async () => {
    const files = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [
      `docs/characters-${index}.md`,
      'a'.repeat(250_000),
    ]))
    const project = await createTrackedRepository(files)

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toHaveLength(8)
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['character_limit_exceeded'])
  })

  it('returns at most 4096 indexed chunks with a fixed warning', async () => {
    const markdown = Array.from({ length: 4_097 }, (_, index) =>
      `# Heading ${index}\nContent ${index}.`,
    ).join('\n')
    const project = await createTrackedRepository({ 'many-headings.md': markdown })

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents).toHaveLength(1)
    expect(snapshot.chunks).toHaveLength(4_096)
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['chunk_limit_exceeded'])

    const changedMarkdown = markdown.replace('Content 4096.', 'Changed beyond indexed chunks.')
    await writeFile(path.join(project.path, 'many-headings.md'), changedMarkdown)
    const changed = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)
    expect(changed.contentHash).not.toBe(snapshot.contentHash)
    expect(changed.chunks).toEqual(snapshot.chunks)
  })

  it('skips a Git index entry whose relative POSIX path exceeds 1024 characters', async () => {
    const project = await createTrackedRepository({ 'seed.md': '# Seed' })
    const { stdout } = await execFile('git', ['hash-object', 'seed.md'], { cwd: project.path })
    const longPath = `${Array.from({ length: 5 }, () => 'x'.repeat(210)).join('/')}/too-long.md`
    await execFile(
      'git',
      ['update-index', '--add', '--cacheinfo', `100644,${stdout.trim()},${longPath}`],
      { cwd: project.path },
    )

    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository }).index(project)

    expect(snapshot.documents.map(({ sourcePath }) => sourcePath)).toEqual(['seed.md'])
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.warnings).toEqual(['path_limit_exceeded'])
  })

  it('returns an empty deterministic snapshot when the repository has no Markdown', async () => {
    const project = await createTrackedRepository({
      'README.txt': 'There is no Markdown here.',
    })
    const service = createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: wholeRepository })

    const snapshot: RepositoryKnowledgeSnapshot = await service.index(project)

    expect(snapshot).toMatchObject({
      projectId: project.id,
      documents: [],
      chunks: [],
      indexedAt,
      truncated: false,
      warnings: [],
      contentHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot)
    await expect(service.index(project)).resolves.toEqual(snapshot)
  })
})

describe('knowledge directory and project instructions (ADR 0025)', () => {
  it('indexes only docs/knowledge by default and records sha256 document digests', async () => {
    const project = await createTrackedRepository({
      'README.md': '# Readme',
      'docs/plans/plan.md': '# Plan',
      'docs/knowledge/standards/testing.md': '---\ntitle: Testing\nstages: [test]\ngate: true\n---\n# Testing',
      'docs/knowledge/adr/nested/decision.markdown': '# Decision',
    })
    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt }).index(project)

    expect(snapshot.knowledgeRoot).toBe('docs/knowledge')
    expect(snapshot.documents.map((document) => document.sourcePath)).toEqual([
      'docs/knowledge/adr/nested/decision.markdown',
      'docs/knowledge/standards/testing.md',
    ])
    expect(snapshot.documents[1]).toMatchObject({
      stages: ['test'],
      gateStages: ['test'],
      contentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
  })

  it('honours a configured knowledge root and falls back to the default for unsafe values', async () => {
    const project = await createTrackedRepository({
      'handbook/guide.md': '# Guide',
      'docs/knowledge/rule.md': '# Rule',
    })
    const custom = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: 'handbook/' }).index(project)
    const unsafe = await createRepositoryKnowledgeService({ now: () => indexedAt, knowledgeRoot: '../outside' }).index(project)

    expect(custom.documents.map((document) => document.sourcePath)).toEqual(['handbook/guide.md'])
    expect(custom.knowledgeRoot).toBe('handbook')
    expect(unsafe.documents.map((document) => document.sourcePath)).toEqual(['docs/knowledge/rule.md'])
  })

  it('reads the root AGENTS.md, falls back to CLAUDE.md, and binds it into the snapshot hash', async () => {
    const project = await createTrackedRepository({
      'AGENTS.md': '# Rules\nUse pnpm.',
      'CLAUDE.md': '# Claude rules',
    })
    const service = createRepositoryKnowledgeService({ now: () => indexedAt })
    const first = await service.index(project)
    expect(first.projectInstructions).toEqual({
      sourcePath: 'AGENTS.md',
      content: '# Rules\nUse pnpm.',
      bytes: Buffer.byteLength('# Rules\nUse pnpm.'),
      contentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      truncated: false,
    })

    await writeFile(path.join(project.path, 'AGENTS.md'), '# Rules\nUse npm.')
    const changed = await service.index(project)
    expect(changed.contentHash).not.toBe(first.contentHash)

    await rm(path.join(project.path, 'AGENTS.md'))
    const fallback = await service.index(project)
    expect(fallback.projectInstructions).toMatchObject({ sourcePath: 'CLAUDE.md', content: '# Claude rules' })
  })

  it('truncates project instructions at 32 KiB and reports no instructions when absent', async () => {
    const large = `# Rules\n${'规'.repeat(12_000)}`
    const project = await createTrackedRepository({ 'AGENTS.md': large })
    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt }).index(project)
    expect(snapshot.projectInstructions).toMatchObject({ truncated: true, bytes: Buffer.byteLength(large) })
    expect(Buffer.byteLength(snapshot.projectInstructions!.content)).toBeLessThanOrEqual(32 * 1024)

    const empty = await createTrackedRepository({ 'README.md': '# Readme' })
    expect((await createRepositoryKnowledgeService({ now: () => indexedAt }).index(empty)).projectInstructions).toBeNull()
  })

  it('does not follow an AGENTS.md symlink outside the repository', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'devflow-knowledge-outside-'))
    tempDirectories.push(outside)
    await writeFile(path.join(outside, 'secret.md'), 'SECRET')
    const project = await createTrackedRepository({ 'README.md': '# Readme' })
    await symlink(path.join(outside, 'secret.md'), path.join(project.path, 'AGENTS.md'))
    const snapshot = await createRepositoryKnowledgeService({ now: () => indexedAt }).index(project)
    expect(snapshot.projectInstructions).toBeNull()
  })
})

describe('link targets for the knowledge checks (K4)', () => {
  it('resolves linked paths outside the index, lists Markdown anchors and keeps the content hash', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'devflow-knowledge-outside-'))
    tempDirectories.push(outside)
    await writeFile(path.join(outside, 'secret.md'), '# SECRET_HEADING')
    const project = await createTrackedRepository({
      'docs/knowledge/a.md': [
        '---', 'title: A', 'stages: [build]', '---',
        '[b](b.md) [adr](../adr/0001.md#context) [folder](../adr/) [gone](../missing.md)',
        '[image](../img/flow.png) [link](../linked.md) [web](https://example.com)',
      ].join('\n'),
      'docs/knowledge/b.md': '# B',
      'docs/adr/0001.md': '<a id="context"></a>\n# Decision',
      'docs/img/flow.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    })
    await symlink(path.join(outside, 'secret.md'), path.join(project.path, 'docs/linked.md'))
    const service = createRepositoryKnowledgeService({ now: () => indexedAt })
    const snapshot = await service.index(project)

    expect(snapshot.linkTargets).toEqual([
      { path: 'docs/adr', kind: 'directory' },
      { path: 'docs/adr/0001.md', kind: 'file', anchors: ['context', 'decision'] },
      { path: 'docs/img/flow.png', kind: 'file' },
      { path: 'docs/linked.md', kind: 'unsupported' },
      { path: 'docs/missing.md', kind: 'missing' },
    ])
    expect(JSON.stringify(snapshot)).not.toContain('SECRET_HEADING')

    // Link targets inform the knowledge page only; they do not change the Gate-relevant hash.
    await rm(path.join(project.path, 'docs/adr/0001.md'))
    const changed = await service.index(project)
    expect(changed.linkTargets).toContainEqual({ path: 'docs/adr/0001.md', kind: 'missing' })
    expect(changed.contentHash).toBe(snapshot.contentHash)
  })
})

it('invalidates unchanged knowledge on tracked code and package changes, including cached and exact Hindsight paths', async () => {
  const source = 'export const ttl = 12\n'
  const digest = createHash('sha256').update(source).digest('hex')
  const guard = 'docs/knowledge/test.md'
  const manifest = { scripts: { 'test:api': 'echo private-command' }, devDependencies: { '@org/lib': '1.4.0' }, packageManager: 'pnpm@9.15.0' }
  const project = await createTrackedRepository({
    'src/api.ts': source, 'package.json': JSON.stringify(manifest),
    [guard]: ['---','stages: [test]','gate: true','requires_scripts: [test:api]','requires_package_manager: pnpm@9.15.0',
      'requires_dependencies: [@org/lib@1.4.0]', 'requires_sources: [src/api.ts@sha256:' + digest + ']','---','# Current test rule','Run the private-command test'].join('\n'),
    'docs/knowledge/plain.md': '# No preconditions',
  })
  const read = () => readSelectedKnowledgeSource(project.path, 'docs/knowledge', guard)
  const cache = createRepositoryKnowledgeCache()
  const ready = await cache.load(project)
  expect(ready.documents).toHaveLength(2)
  expect(ready.sourceChecks).toEqual([{ sourcePath: guard, gateStages: ['test'], status: 'verified' }])
  expect(await read()).toMatchObject({ status: 'current' })
  await writeFile(path.join(project.path,'src/api.ts'), 'export const ttl = 3')
  const drift = await cache.load(project)
  expect(drift.contentHash).not.toBe(ready.contentHash)
  expect(drift.sourceChecks).toEqual([{ sourcePath: guard, gateStages: ['test'], status: 'source_changed', target: 'src/api.ts' }])
  expect(drift.documents.map(item => item.sourcePath)).toEqual(['docs/knowledge/plain.md'])
  expect(JSON.stringify(drift)).not.toContain('private-command')
  expect(await read()).toEqual({ status: 'unverified' })
  await writeFile(path.join(project.path,'src/api.ts'), source)
  for (const [overrides, status] of [
    [{ scripts: {} }, 'missing_script'], [{ packageManager: 'pnpm@8' }, 'package_manager_mismatch'],
    [{ devDependencies: { '@org/lib': '^1.4.0' } }, 'dependency_mismatch'],
  ] as const) {
    await writeFile(path.join(project.path,'package.json'), JSON.stringify({ ...manifest, ...overrides }))
    expect((await cache.load(project)).sourceChecks?.[0]?.status).toBe(status)
    expect(await read()).toEqual({ status: 'unverified' })
  }
  await writeFile(path.join(project.path,'package.json'), JSON.stringify(manifest))
  expect((await cache.load(project)).contentHash).toBe(ready.contentHash)
})

it('fails closed for malformed, untracked and symlinked evidence without leaking source content', async () => {
  const hash = createHash('sha256').update('hidden-raw-input').digest('hex')
  const policies = ['requires_scripts: []', 'requires_sources: ../private.ts@sha256:' + hash,
    'requires_scripts: test\nrequires_scripts: lint', 'requires_sources: external.ts@sha256:' + hash,
    'requires_sources: link.ts@sha256:' + hash, 'requires_dependencies: true', 'requires_sources: .env@sha256:' + hash,
    'requires_scripts: build']
  const project = await createTrackedRepository(Object.fromEntries(policies.map((field,i) => [
    'docs/knowledge/' + i + '.md', ['---',field,'---','# Unusable policy','hidden-rule'].join('\n'),
  ])))
  await writeFile(path.join(project.path,'external.ts'), 'hidden-raw-input')
  await writeFile(path.join(project.path,'package.json'), JSON.stringify({scripts:{build:'false'}}))
  await symlink(path.join(project.path,'external.ts'), path.join(project.path,'link.ts'))
  await execFile('git', ['add','link.ts'], { cwd: project.path })
  const snapshot = await createRepositoryKnowledgeService().index(project)
  expect(snapshot.documents).toEqual([])
  expect(snapshot.sourceChecks?.map(check => check.status)).toEqual([
    'invalid_requirement','invalid_requirement','invalid_requirement','source_unavailable','source_unavailable',
    'invalid_requirement','invalid_requirement','manifest_unavailable',
  ])
  expect(JSON.stringify(snapshot)).not.toMatch(/hidden-raw-input|hidden-rule|\.env/)
})
