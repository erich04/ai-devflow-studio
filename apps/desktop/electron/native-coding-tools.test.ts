// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CodingCandidateWorkspace, codingDigest } from './coding-candidate-workspace'
import { createNativeCodingTools } from './native-coding-tools'
import { CodingCommandRunner } from './coding-command-runner'
import { createLocalStore } from './local-store'
import { createNativeCodingSession, mutateNativeCodingSession } from './native-coding-session'

const directories: string[] = []
it('pages beyond the initial files and applies a digest-bound edit through the existing native tool authority', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-tools-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  for (let index = 0; index < 15; index++) await writeFile(path.join(delivery, `${index.toString().padStart(2, '0')}.txt`), `value ${index}`)
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Edit late file', providerId: 'deepseek', model: 'deepseek-flash', now })
  session.status = 'running'; await store.saveNativeCodingSession(session, 0)
  const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
    authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth-session', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(), allowCandidateEdits: true, commands: [] },
    assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
  const context = (operationId: string) => ({ session, operationId, signal: new AbortController().signal })
  const page = await tools.execute('glob_files', { pattern: '*.txt', offset: 10, limit: 5 }, context('list')) as { files: Array<{ path: string }> }
  expect(page.files.map(file => file.path)).toEqual(['10.txt', '11.txt', '12.txt', '13.txt', '14.txt'])
  const file = await tools.execute('read_file', { path: '14.txt' }, context('read')) as { hash: string }
  const proposed = { path: 'added.test.mjs', content: 'export const value = 1', expectedHash: file.hash }
  await expect(tools.execute('write_file', proposed, context('wrong-create-hash'))).rejects.toThrow(/new file.*expectedHash=""/)
  await expect(workspace.read(proposed.path)).rejects.toMatchObject({code:'ENOENT'})
  await expect(tools.execute('apply_patch', { path:proposed.path, before:'a', after:'b', expectedHash:file.hash },
    context('absent-patch'))).rejects.toThrow(/Check the path/)
  await expect(tools.execute('write_file', {...proposed,expectedHash:''}, context('create-new'))).resolves.toMatchObject({changedPaths:[proposed.path]})
  await expect(tools.execute('write_file', {...proposed,content:'replace',expectedHash:''},
    context('race-create'))).rejects.toThrow(/Read the file again/)
  expect((await workspace.read(proposed.path)).hash).toBe(codingDigest(proposed.content))
  const removed = { path: '12.txt', expectedHash: codingDigest('value 12') }
  await tools.execute('delete_file', removed, context('removed-base'))
  await expect(tools.execute('write_file', { ...removed, content: 'outdated' },
    context('stale-deleted'))).rejects.toThrow(/target does not exist/)
  const noChange = { path: '14.txt', content: 'value 14', expectedHash: file.hash }
  expect(await tools.execute('write_file', noChange, context('same-bytes'))).toMatchObject({ changedPaths: [] })
  expect(await tools.execute('write_file', { ...noChange, mode: 0o755 }, context('change-mode'))).toMatchObject({ changedPaths: ['14.txt'] })
  await tools.execute('write_file', { path: '14.txt', content: 'updated', expectedHash: file.hash }, context('write'))
  const currentHash = codingDigest('updated')
  await expect(tools.execute('write_file', { path: '14.txt', content: 'stale', expectedHash: file.hash }, context('stale'))).rejects.toThrow(`File hash mismatch; current file hash is ${currentHash}`)
  await expect(tools.execute('apply_patch', { path: '14.txt', before: 'updated', after: 'wrong', expectedHash: currentHash.slice(1) }, context('mistyped-hash'))).rejects.toThrow(`File hash mismatch; current file hash is ${currentHash}`)
  await expect(tools.execute('apply_patch', { path: '14.txt', before: 'absent', after: 'wrong', expectedHash: currentHash }, context('missing-context'))).rejects.toThrow('Patch context was not found')
  await expect(tools.execute('apply_patch', { path: '14.txt', before: 'd', after: 'wrong', expectedHash: currentHash }, context('ambiguous-context'))).rejects.toThrow('Patch context matched more than once')
  expect((await workspace.read('14.txt')).bytes.toString()).toBe('updated')
  const refreshed = await tools.execute('read_file', { path: '14.txt' }, context('refresh')) as { hash: string }
  await tools.execute('apply_patch', { path: '14.txt', before: 'updated', after: 'repaired', expectedHash: refreshed.hash }, context('repair'))
  const multi = {
    path: '13.txt',
    expectedHash: codingDigest('value 13'),
    before: 'value ',
    after: 't',
    additional: [{ before: '13', after: 'ail' }],
  }
  await expect(
    tools.execute(
      'apply_patch',
      { ...multi, additional: [{ before: 'private-absent', after: 'z' }] },
      context('bad-part'),
    ),
  ).rejects.toThrow('Patch context was not found')
  expect((await workspace.read('13.txt')).bytes.toString()).toBe('value 13')
  await tools.execute('apply_patch', multi, context('multi'))
  expect((await workspace.read('13.txt')).bytes.toString()).toBe('tail')
  await expect(tools.execute('apply_patch', multi, context('stale-multi'))).rejects.toThrow('File hash mismatch')
  // Arbitrary handler errors still use the registry's redacted failure boundary.
  await expect(tools.execute('read_file', { path: '../private-secret-name' }, context('outside-scope'))).rejects.toThrow('Native Tool execution failed: handler_failed')
  // Safe diagnostics must stay inside the same audited failure boundary.
  for (const [id, file] of [['dot', './14.txt'], ['absolute', '/private-not-for-the-model/14.txt'], ['drive', 'C:/private-not-for-the-model/14.txt']] as const) {
    await expect(tools.execute('read_file', { path: file }, context(id))).rejects.toMatchObject({
      message: 'Use a repository-relative file path such as README.md or src/index.ts, without a leading ./, drive or workspace prefix.',
    })
  }
  await expect(tools.execute('read_ranges', { path: 'missing-folder/14.txt', ranges:[{ startLine:1, limit:2 }] }, context('no-file'))).rejects.toMatchObject({
    message: 'File unavailable. Check the exact name and spelling relative to the repository root before retrying.',
  })
  await expect(tools.execute('read_file', { path: '.env' }, context('sensitive'))).rejects.toThrow('Native Tool execution failed: handler_failed')
  await expect(tools.execute('write_file', { path: '.env.local', content: 'hidden', expectedHash: '' }, context('private-create'))).rejects.toThrow('handler_failed')
  await expect(tools.execute('rename_file', { path: '14.txt', destination: 'sub/.aws/config', expectedHash: codingDigest('repaired') }, context('private-move'))).rejects.toThrow('handler_failed')
  expect(await tools.execute('read_file', { path:'14.txt' }, context('fixed-path'))).toMatchObject({ content:'repaired' })
  const authorized = await tools.authorize!('write_file', { path: '14.txt', content: 'late', expectedHash: codingDigest('repaired') }, context('late'))
  await mutateNativeCodingSession(store, session.id, draft => { draft.status = 'paused' })
  await expect(authorized()).rejects.toThrow('superseded')
  expect((await workspace.read('14.txt')).bytes.toString()).toBe('repaired')
  expect((await store.getNativeCodingSession(session.id))!.toolAuthorities.some(record => record.audit.some(event => event.status === 'succeeded'))).toBe(true)
  expect((await store.getNativeCodingSession(session.id))!.toolAuthorities.some(record => record.audit.some(event => event.status === 'failed' && event.code === 'handler_failed'))).toBe(true)
  await store.close()
})
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

it('lets a task stop its running command while denying another task command and records the real cancelled result', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-tool-command-cancel-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery); await writeFile(path.join(delivery, 'value.txt'), 'before')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  const commands = new CodingCommandRunner(path.join(root, 'commands'))
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Stop my slow command', providerId: 'fake', model: 'test', now })
    session.status = 'running'; await store.saveNativeCodingSession(session, 0)
    const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands,
      authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60000).toISOString(), allowCandidateEdits: true, commands: [] }, assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
    const plan = { executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 15000, profile: { kind: 'trusted_local' as const } }
    const owned = await commands.start('session:owned', plan, workspace.candidatePath)
    const other = await commands.start('another-session:owned', plan, workspace.candidatePath)
    const call = (id: string, operationId: string) => tools.execute('cancel_command', { id }, { session, operationId, signal: new AbortController().signal })
    await expect(call(other.id, 'reject-other')).rejects.toThrow('outside this task')
    expect(commands.isActive(other.id)).toBe(true)
    expect(await call(owned.id, 'cancel-owned')).toMatchObject({ id: owned.id, status: 'cancelled' })
    expect(() => process.kill(owned.pid!, 0)).toThrow()
    expect(commands.isActive(other.id)).toBe(true)
    expect((await store.getNativeCodingSession(session.id))!.toolAuthorities.some(record => record.audit.some(event => event.status === 'succeeded'))).toBe(true)
    const pendingReceipt = (id: string) => ({ id: 'cancel-recovery', name: 'cancel_command', input: { id }, inputDigest: codingDigest(JSON.stringify({ id })), objectiveVersion: session.objectiveVersion, effect: 'command' as const, status: 'started' as const })
    expect(await tools.reconcile!(pendingReceipt(owned.id), session)).toMatchObject({ state: 'completed', result: { id: owned.id, status: 'cancelled' } })
    expect(await tools.reconcile!(pendingReceipt(other.id), session)).toEqual({ state: 'not_executed' })
  } finally { await commands.cancelAll(); await store.close() }
})

it('traces imports, reexports and indirect consumers from current, authorized source files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-impact-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(path.join(delivery, 'src'), { recursive: true })
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'search-session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Find source', providerId: 'fake', model: 'test', now })
    session.status = 'running'; await store.saveNativeCodingSession(session, 0)
    const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
      authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60000).toISOString(), allowCandidateEdits: true, commands: [] }, assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
    const call = (name: string, input: Record<string, unknown>, operationId: string) => tools.execute(name, input, { session, operationId, signal: new AbortController().signal })
    const source = 'export const value = 12'
    await workspace.write('src/example.ts', source, null, 0o644)
    await workspace.write('src/index.ts', "export * from './example.js'", null, 0o644)
    await workspace.write('module.ts', "// import './src/example'\nimport {value} from './src'", null, 0o644)
    await workspace.write('module.test.ts', "import './module'", null, 0o644)
    const rootListing = await call('list_directory', {}, 'list-default')
    expect(await call('list_directory', { path: '.' }, 'list-dot')).toEqual(rootListing)
    expect(await call('list_directory', { path: './' }, 'list-dot-slash')).toEqual(rootListing)
    expect(await call('list_directory', { path: './src/', limit: 1 }, 'list-sub')).toMatchObject({ entries:['example.ts'],nextOffset:1 })
    for (const [index,bad] of ['/', '..', './..', '.git/', './.git', 'src/../', '././', './/', 'src//', '/etc/'].entries()) {
      await expect(call('list_directory', { path:bad }, 'unsafe-'+index)).rejects.toThrow()
    }
    const absent = await call('glob_files', { pattern:'**/*.js' }, 'unknown-language')
    expect(absent).toMatchObject({ emptyReason:'no_matching_files', availableExtensions:expect.arrayContaining([{extension:'.ts',count:4}]) })
    expect(await call('search_text', {query:'needle',glob:'**/*.dart'},'language-hint')).toHaveProperty('availableExtensions')
    expect(await call('search_text', {query:'no-occurrences',glob:'**/*.ts'},'no-hint')).not.toHaveProperty('availableExtensions')
    const trace = { path: 'src/example.ts', expectedHash: codingDigest(source) }
    expect(await call('trace_impact', trace, 'impact-edited')).toMatchObject({
      revision: (await workspace.inspect()).digest,
      importers: [
        { path: 'src/index.ts', line: 1, depth: 1 },
        { path: 'module.ts', via: 'src/index.ts', line: 2, depth: 2 },
        { path: 'module.test.ts', via: 'module.ts', line: 1, depth: 3, test: true },
      ],
    })
    expect(await call('trace_impact', { path: 'src/index.ts', expectedHash: codingDigest("export * from './example.js'") }, 'impact-down')).toMatchObject({
      imports: [{ path: 'src/example.ts', hash: trace.expectedHash, line: 1 }],
    })
    expect(await call('trace_impact', { ...trace, expectedHash: 'a'.repeat(64) }, 'stale-impact')).toMatchObject({ error: 'source_changed' })
    await mkdir(path.join(workspace.candidatePath, 'credentials'))
    await writeFile(path.join(workspace.candidatePath, 'credentials', 'hidden.test.ts'), "import '../src/example'")
    const after = await call('trace_impact', trace, 'after-hidden')
    expect(JSON.stringify(after)).not.toContain('hidden')
    expect(after).toMatchObject({ scanned: 4 })
    const longPath = 'src/guide.ts'
    const guide = '// line\n'.repeat(200) + 'function findSource() {}'
    await workspace.write(longPath, guide, null, 0o644)
    const first = await call('read_file', { path: longPath }, 'guide') as { content: string; suggestedRanges?: unknown }
    expect(first.content).not.toContain('findSource')
    expect(first.suggestedRanges).toEqual([{ startLine:101, limit:32 }, { startLine:197, limit:5 }])
    const follow = await call('read_ranges', { path: longPath, ranges: first.suggestedRanges }, 'guide-follow')
    expect(follow).toMatchObject({ ranges:[{ startLine:101 }, { startLine:197, content:expect.stringContaining('findSource') }] })
    expect(follow).not.toHaveProperty('suggestedRanges')
    session.toolReceipts.push({ id:'guide', name:'read_file', input:{path:longPath}, inputDigest:'c'.repeat(64),
      effect:'read', status:'completed', objectiveVersion:session.objectiveVersion, result:first })
    expect(await call('read_file', { path:longPath }, 'guide-again')).not.toHaveProperty('suggestedRanges')
    await workspace.write(longPath, guide+'\n', codingDigest(guide), 0o644)
    expect(await call('read_file', { path:longPath }, 'guide-revised')).toHaveProperty('suggestedRanges')

    // Three identical matches used to hide the distant implementation from the next tool call.
    const segment = ['// findSource', ...Array<string>(31).fill('// body')].join('\n')
    const repeated = [segment, segment, segment, segment, 'function findSource() {}'].join('\n')
    await workspace.write(longPath, repeated, codingDigest(guide + '\n'), 0o644)
    const page = await call('read_file', { path: longPath, limit: 32 }, 'repeat') as { suggestedRanges: unknown }
    expect(page.suggestedRanges).toEqual([{ startLine: 33, limit: 32 }, { startLine: 129, limit: 1 }])
    expect(await call('read_ranges', { path: longPath, ranges: page.suggestedRanges }, 'repeat-follow')).toMatchObject({
      ranges: [{ startLine: 33, content: segment }, { startLine: 129, content: 'function findSource() {}' }],
    })
  } finally { await store.close() }
})

it('distinguishes an empty file scope from no text matches and exposes the actual search page limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-search-scope-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(path.join(delivery, 'src'), { recursive: true })
  await writeFile(path.join(delivery, 'src/example.ts'), Array.from({ length: 45 }, (_, index) => `needle ${index}`).join('\n'))
  await writeFile(path.join(delivery, 'binary.bin'), Buffer.from([0, 1, 2]))
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'search-session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Find source', providerId: 'fake', model: 'test', now })
    session.status = 'running'; await store.saveNativeCodingSession(session, 0)
    const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
      authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60000).toISOString(), allowCandidateEdits: true, commands: [] }, assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
    const call = (name: string, input: Record<string, unknown>, operationId: string) => tools.execute(name, input, { session, operationId, signal: new AbortController().signal })
    expect(await call('search_text', { query: 'needle', glob: '*.ts' }, 'root-only')).toMatchObject({ matches: [], matchedFiles: 0, emptyReason: 'no_matching_files', totalMatches: 0 })
    expect(await call('search_text', { query: 'absent', glob: '**/*.ts' }, 'no-text')).toMatchObject({ matches: [], matchedFiles: 1, scannedTextFiles: 1, emptyReason: 'no_text_matches' })
    expect(await call('search_text', { query: 'needle|absent', glob: '**/*.ts' }, 'literal-pattern')).toMatchObject({ matches: [], regex: false, hint: expect.stringContaining('regex=true') })
    const clue = await call('search_text', {query:'needle|absent', glob:'**/*.ts'},'clue')
    expect(clue).toMatchObject({totalMatches:0,matches:[],emptyReason:'no_text_matches',nearby:{
      candidates:[{path:'src/example.ts',line:1,basis:'terms'}],
    }})
    expect(await call('search_text', {query:'example.ts',glob:'**/*.ts'},'leaf')).toMatchObject({
      totalMatches:0,nearby:{candidates:[{path:'src/example.ts',basis:'filename'}]},
    })
    for (const [id,args] of [
      ['excluded',{query:'example.ts',glob:'*.ts'}], ['offset',{query:'example.ts',offset:3}],
      ['exact',{query:'needle'}], ['explicit',{query:'example.ts',regex:true}],
    ] as const)expect(await call('search_text',args,id)).not.toHaveProperty('nearby')
    expect(await call('search_text', { query: 'needle|absent', regex: true, glob: '**/*.ts' }, 'explicit-pattern')).toMatchObject({ totalMatches: 45, regex: true })
    expect(await call('search_text', { query: 'needle', limit: 200 }, 'first-page')).toMatchObject({ totalMatches: 45, returned: 30, pageSize: 30, matchedFiles: 2, scannedTextFiles: 1, binaryFilesSkipped: 1, nextOffset: 30 })
    expect(await call('search_text', { query: 'needle', offset: 30, limit: 200 }, 'last-page')).toMatchObject({ totalMatches: 45, returned: 15, nextOffset: null })
    expect(await call('glob_files', { pattern: '*.ts' }, 'glob-root')).toMatchObject({ files: [], totalFiles: 0, emptyReason: 'no_matching_files' })
    expect(await call('glob_files', { pattern: '**/*.ts' }, 'glob-recursive')).toMatchObject({ totalFiles: 1, returned: 1, nextOffset: null })
    await mkdir(path.join(workspace.candidatePath, 'credentials'))
    await writeFile(path.join(workspace.candidatePath, 'credentials', 'hidden.test.ts'), 'private')
    await writeFile(path.join(workspace.candidatePath, 'vite.config.ts'), 'config')
    const missing = await call('glob_files', { pattern: '**/*.test.ts' }, 'test-scope')
    expect(missing).toMatchObject({totalFiles:0, visibleScope:{
      readableFiles:3, testOrFixturePaths:0, configurationPaths:1, hint:expect.stringContaining('naming'),
    }})
    expect(JSON.stringify(missing)).not.toContain('hidden')
    expect(await call('glob_files', {pattern:'**/*.js'},'no-js')).not.toHaveProperty('visibleScope')
    expect(await call('glob_files', {pattern:'**/*.ts',offset:99},'exhausted')).not.toHaveProperty('visibleScope')
    await writeFile(path.join(workspace.candidatePath, 'src', 'example.spec.ts'), 'new test')
    expect(await call('search_text', {query:'needle',glob:'**/*.test.js'},'test-scope-after-edit')).toMatchObject({
      matchedFiles:0, visibleScope:{readableFiles:4, testOrFixturePaths:1, configurationPaths:1},
    })
    expect(await call('glob_files', {pattern:'**/*.spec.ts'},'visible-spec')).not.toHaveProperty('visibleScope')
    const longSource = 'find-me '.padEnd(495, ' ') + 'sk-' + 'z'.repeat(20)
    const block = ['-----BEGIN PRIVATE KEY-----', 'inside-block', '-----END PRIVATE KEY-----']
    await writeFile(path.join(workspace.candidatePath, 'src', 'boundary.ts'), [longSource, ...block].join('\n'))
    const found = await call('search_text', { query: 'find-me', contextLines: 2 }, 'long-search') as {matches:{text:string;context:string[]}[]}
    expect(found).toMatchObject({ totalMatches: 1, displayedLinesTruncated: true })
    expect(found.matches[0]!.text.length).toBeLessThanOrEqual(500)
    expect(found.matches[0]!.text).toContain('find-me')
    expect(JSON.stringify(found)).not.toMatch(/sk-zz|inside-block/)
    const partials = [
      await call('search_text',{query:'inside-block'},'inside-key'),
      await call('read_file',{path:'src/boundary.ts',startLine:3,limit:1},'inside-one'),
      await call('read_ranges',{path:'src/boundary.ts',ranges:[{startLine:3,limit:1}]},'inside-ranges'),
    ]
    for(const page of partials) {
      expect(JSON.stringify(page)).not.toContain('inside-block')
      expect(JSON.stringify(page)).toContain('[REDACTED:private_key]')
    }
  } finally { await store.close() }
})

it('redacts structured tool content without corrupting JSON escapes around quoted paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-tool-json-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery); await writeFile(path.join(delivery, 'value.txt'), 'before')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'json-session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Inspect sources', providerId: 'fake', model: 'test', now })
    session.status = 'running'; await store.saveNativeCodingSession(session, 0)
    const content = 'Compare "alpha"/"beta". API_TOKEN=fixture-private-value'
    const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
      authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60000).toISOString(), allowCandidateEdits: true, commands: [] }, assertAuthority: async () => {}, sources: [{ id: 'source', version: '1', title: 'Fixture', content }], testPlanDigest: 'b'.repeat(64) })
    const result = await tools.execute('read_source', { id: 'source' }, { session, operationId: 'quoted-source', signal: new AbortController().signal }) as { content: string }
    expect(result.content).toContain('"alpha"/"beta"')
    expect(result.content).not.toContain('fixture-private-value')
    expect(result.content).toContain('[REDACTED:')
    const input = { summary: content }, operationId = 'quoted-freeze'
    const proposal = await tools.execute('propose_changeset', input, { session, operationId, signal: new AbortController().signal }) as { summary: string }
    expect(proposal.summary).toBe(result.content)
    const saved = (await store.getNativeCodingSession(session.id))!
    const recovered = await tools.reconcile!({ id: operationId, name: 'propose_changeset', input, inputDigest: codingDigest(JSON.stringify(input)), objectiveVersion: session.objectiveVersion, effect: 'write', status: 'started' }, saved)
    expect(recovered).toEqual({ state: 'completed', result: proposal })
    expect((await store.getNativeCodingSession(session.id))!.toolAuthorities.some(record => record.audit.some(event => event.status === 'succeeded' && event.redactionState === 'applied'))).toBe(true)
  } finally { await store.close() }
})

it('authorizes a legitimate read when separate clock observations straddle a millisecond', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-tool-clock-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  await writeFile(path.join(delivery, 'value.txt'), 'real content')
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), instant = Date.now(), now = new Date(instant).toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'clock-session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Read file', providerId: 'deepseek', model: 'deepseek-flash', now })
    session.status = 'running'; await store.saveNativeCodingSession(session, 0)
    const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
      authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth-session', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(instant + 3600000).toISOString(), allowCandidateEdits: true, commands: [] },
      assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(instant)
    // Reproduce a clock tick between new Date() and Date.now(), without sleeps
    // or changing real filesystem scheduling.
    vi.spyOn(Date, 'now').mockReturnValue(instant + 1)
    expect(await tools.execute('read_file', { path: 'value.txt' }, { session, operationId: 'clock-read', signal: new AbortController().signal })).toMatchObject({ content: 'real content' })
    const runtime = (await store.getNativeCodingSession(session.id))!.toolAuthorities[0]!.runtime
    expect(Date.parse(runtime.deadline) - Date.parse(runtime.requestedAt)).toBe(runtime.bounds.maxWallTimeMs)
  } finally { vi.restoreAllMocks(); vi.useRealTimers(); await store.close() }
})

it('reads only one archived result by call id with a stable digest and no unrelated reasoning', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-tools-')); directories.push(root)
  const delivery = path.join(root, 'delivery'); await mkdir(delivery)
  const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
  const store = await createLocalStore({ dbPath: path.join(root, 'local.sqlite') }), now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: delivery, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'coding', workflowRunId: 'run', nodeId: 'build', objective: 'Edit late file', providerId: 'deepseek', model: 'deepseek-flash', now })
  const body = 'A'.repeat(601) + 'third line verified'
  session.transcript.push(
    { role: 'assistant', content: null, reasoning_content: 'hidden', tool_calls: [{ id: 'archived', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'archived', content: body })
  session.status = 'running'; await store.saveNativeCodingSession(session, 0)
  const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
    authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'user', sessionId: 'auth-session', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(), allowCandidateEdits: true, commands: [] },
    assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
  const context = (operationId: string) => ({ session, operationId, signal: new AbortController().signal })

  try {
    const page = await tools.execute('read_history', { toolCallId: 'archived', offset: 600, limit: 7 }, context('read-1'))
    expect(page).toMatchObject({ toolCallId: 'archived', content: 'Athird ', sourceDigest: codingDigest(body), nextOffset: 607 })
    expect(JSON.stringify(page)).not.toContain('hidden')
    const last = await tools.execute('read_history', { toolCallId: 'archived', offset: 607 }, context('read-2'))
    expect(last).toMatchObject({ content: 'line verified', sourceDigest: codingDigest(body), nextOffset: null })
    const match = await tools.execute('read_history', { toolCallId:'archived', needle:'third line' }, context('read-needle'))
    expect(match).toMatchObject({ matchOffset:601, nextMatchOffset:null, sourceDigest:codingDigest(body) })
    expect((match as {content:string}).content.length).toBeLessThanOrEqual(480)
    expect(await tools.execute('read_history', { needle:'third line' }, context('read-unscoped'))).toEqual({ error:'needle_requires_tool_call_id' })
    const byIndex = await tools.execute('read_history', { messageIndex: 2, needle:'third line' }, context('index-tool'))
    expect(byIndex).toMatchObject({ role:'tool', messageIndex:2, toolCallId:'archived', matchOffset:601, sourceDigest:codingDigest(body) })
    const assistant = await tools.execute('read_history', { messageIndex:1 }, context('index-assistant'))
    expect(assistant).toMatchObject({ role:'assistant', messageIndex:1 })
    expect(JSON.stringify(assistant)).not.toMatch(/hidden|reasoning_content/)
    expect(await tools.execute('read_history', { messageIndex:0 }, context('index-first'))).toMatchObject({ role:'user', messageIndex:0 })
    expect(await tools.execute('read_history', { messageIndex:3 }, context('index-invalid'))).toEqual({ error:'message_unavailable' })
    expect(await tools.execute('read_history', { messageIndex:2, toolCallId:'archived' }, context('mixed-index'))).toEqual({ error:'ambiguous_history_target' })
    const missing = await tools.execute('read_history', { toolCallId: 'other-session' }, context('read-3'))
    expect(missing).toEqual({ error: 'tool_result_unavailable' })
  } finally { await store.close() }
})
