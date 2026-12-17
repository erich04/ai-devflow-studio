import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, expect } from '@playwright/test'
import { isolatedE2eEnv, isolatedElectronEnv, resolveE2eRuntime } from './e2e-runtime.mjs'
import { stopNativeSmokeProcess } from './native-smoke-process.mjs'
import { runBuildTestScenario } from './build-test-electron-scenarios.mjs'

const buildTestSmoke = process.env.DEVFLOW_BUILD_TEST_SMOKE === '1'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const desktopDir = path.join(rootDir, 'apps/desktop')
const manualAcceptance = process.argv.includes('--manual-acceptance')
const liveRoot = process.env.DEVFLOW_CODING_CLOSURE_ROUND
let liveRelay, liveEvidence, livePage, liveCodingRunId, livePassed = false
const legacyFixture = buildTestSmoke || process.argv.includes('--legacy-approval')
const desktopMemory = process.argv.includes('--experience') ? await import('./studio-cases/memory-desktop.mjs') : undefined
const syntaxRepair = process.argv.includes('--syntax-repair') ? await import('./native-coding-syntax-smoke.mjs') : undefined
const editEvidence = syntaxRepair?.correction ?? 'native-tool-4'
const nativeMode = (syntaxRepair || desktopMemory || liveRoot || process.argv.includes('--harness-v3') || manualAcceptance) ? 'agent'
  : process.argv.includes('--fast') ? 'fast' : 'auto'
if (!desktopMemory && process.argv.includes('--vector-index')) throw new Error('The isolated index requires --experience')
if (liveRoot && legacyFixture) throw new Error('A compatibility fixture cannot use a live provider')
let legacyDir
const fast = nativeMode === 'fast'
const auto = nativeMode === 'auto'
const comparing = process.argv.includes('--compare-tests')
const drafting = process.argv.includes('--draft-cases')
if (drafting && (!buildTestSmoke || liveRoot || !/^node@sha256:[a-f0-9]{64}$/u.test(process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? '')))
  throw Error('Draft smoke requires the isolated build/test fixture and a locally pinned Node image')
const weak = process.argv.includes('--weak-regression')
if (syntaxRepair && (desktopMemory || liveRoot || legacyFixture || manualAcceptance || comparing || process.argv.includes('--fast')))
  throw new Error('Syntax repair smoke requires an isolated native fixture')
if (desktopMemory && (comparing || liveRoot || legacyFixture || manualAcceptance || process.argv.includes('--fast')))
  throw new Error('Experience smoke requires an isolated native fixture')
if (
  (weak && !comparing) ||
  (comparing &&
    (!auto ||
      liveRoot ||
      legacyFixture ||
      !/^node@sha256:[a-f0-9]{64}$/u.test(process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? '')))
)
  throw new Error('Test comparison smoke requires Auto, an isolated fixture and a pinned Node image')
const addedTest = 'src/message.test.mjs'
const testSource =
  "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\nimport {message} from './message.js'\n" +
  (weak ? "test('message',()=>assert.ok(message.length > 0))" : "test('message',()=>assert.equal(message,'new'))")
const corepack = process.platform === 'win32' ? 'corepack.cmd' : 'corepack'
const {
  apiPort,
  webPort: modelPort,
  desktopPort,
  apiUrl,
  desktopUrl,
} = await resolveE2eRuntime()
const modelUrl = `http://127.0.0.1:${modelPort}/v1`
const sessionSecret = 'native-coding-electron-smoke-session-secret-32'
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'devflow-native-coding-electron-'))
const repositoryPath = path.join(tempRoot, 'fixture-repository')
const userDataDir = path.join(tempRoot, 'user-data')
const testCounterPath = path.join(tempRoot, 'test-command-count')
const modelRequests = []

function browserSessionHeaders(authAccountId) {
  const claims = {
    v: 1,
    authAccountId,
    expiresAt: Math.floor(Date.now() / 1_000) + 60 * 60,
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signature = createHmac('sha256', sessionSecret).update(payload).digest('base64url')
  return { cookie: `devflow_session=${payload}.${signature}` }
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: rootDir,
      stdio: 'inherit',
      shell: process.platform === 'win32' && command.endsWith('.cmd'),
      ...options,
    })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))
    })
  })
}

function spawnQuiet(command, args, env = {}) {
  return spawn(command, args, {
    cwd: rootDir,
    shell: process.platform === 'win32' && command.endsWith('.cmd'),
    env: isolatedE2eEnv(process.env, env),
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // Continue until the bounded startup deadline.
    }
    await delay(500)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function readRequestBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Native v2 sends one shared system prompt; the user JSON's phase field selects the contract.
function nativePhaseOf(body) {
  const userContent = body?.messages?.find((message) => message.role === 'user')?.content
  try {
    return JSON.parse(userContent).phase
  } catch {
    return undefined
  }
}

function modelContentFor(phase) {
  if (phase === 'change_review') {
    const first = buildTestSmoke && !modelRequests.some(request => nativePhaseOf(request) === 'revision')
    return JSON.stringify({ stateVersion: 2, findings: first ? [{ path: 'src/message.js', line: 1, lineText: 'export const message = \"new\"', importance: 'suggestion', consequence: '消息文字还可以更明确', reason: '保留原有导出，只修订消息值', item: '将消息改成 revised，保留原有导出', becomes: 'export const message = \"revised\"' }] : [] })
  }
  if (phase === 'analysis') {
    return JSON.stringify({
      stateVersion: 2,
      files: ['src/message.js'],
      searches: [],
      summary: 'Inspect the bounded message module.',
    })
  }
  return [
    '```json',
    JSON.stringify({
      stateVersion: 2,
      changes: [{
        path: 'src/message.js',
        replacements: [{ oldText: phase === 'repair' ? 'message = "revised"' : 'message = "old"', newText: phase === 'repair' ? 'message = "fixed"' : phase === 'revision' ? 'message = "revised"' : 'message = "new"' }],
      }],
      summary: 'Apply the exact requested message change.',
    }),
    '```',
  ].join('\n')
}

function repositoryReviewContent(body) {
  const input = JSON.parse(body.messages[1].content)
  if (!input.observations?.length) return JSON.stringify({ tool: { name: 'repo_read', args: { path: 'src/message.js' } } })
  expect(input.observations[0].result.content).toContain('message = "old"')
  return JSON.stringify({
    conclusion: 'pass', summary: 'Verified the original message before implementation.',
    confidence: 1, risks: [], missingEvidence: [], suggestedTests: [],
    repositoryFindings: { version: 1, repositoryDigest: '',
      citations: [{ id: 'source', path: 'src/message.js', contentDigest: '', lineStart: 1, lineEnd: 1 }],
      verifiedFacts: [{ id: 'message', statement: 'The original message is old.', citationIds: ['source'] }],
      assumptions: [], openQuestions: [], uncheckedScopes: [],
    },
  })
}

const modelServer = createServer(async (request, response) => {
  try {
    if (desktopMemory && request.url !== '/v1/chat/completions') return await desktopMemory.memoryEndpoint(request, response, readRequestBody)
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const body = await readRequestBody(request)
    const systemPrompt = body?.messages?.[0]?.content
    if (
      request.headers.authorization !== 'Bearer sk-native-electron-smoke' ||
      body?.model !== 'deepseek-flash' ||
      typeof systemPrompt !== 'string'
    ) {
      response.writeHead(400).end()
      return
    }
    modelRequests.push(body)
    if (liveRelay && body.tools?.some(tool => ['propose_changeset', 'compact_context', 'submit_independent_checks'].includes(tool.function.name))) {
      const real = await liveRelay.complete(body)
      response.writeHead(real.status, { 'content-type': real.type }).end(real.body)
      return
    }
    if (!legacyFixture && body.tools?.some(tool => tool.function.name === 'submit_independent_checks')) {
      const input = JSON.parse(body.messages.find(message => message.role === 'user').content)
      const tool_calls = [{ id: `acceptance-${modelRequests.length}`, type: 'function', function: { name: 'submit_independent_checks', arguments: JSON.stringify({ checks: input.source.criteria.map(criterion => ({ criterionId: criterion.id, ...(input.source.nodeBaseline && {baselineExpectation:'fail'}), body: desktopMemory?.acceptance ?? 'const { message } = await import("./src/message.js"); check(message === "new");' })) }) } }]
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, reasoning_content: 'Freeze behavioral acceptance before implementation.', tool_calls }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 120 } }))
      return
    }
    const peer = body.tools?.some(tool => tool.function.name === 'report_findings')
    if (!legacyFixture && (peer || body.tools?.some(tool => tool.function.name === 'read_file'))) {
      const results = body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content))
      const read = ['read_file', { path: 'src/message.js' }]
      const write = ['write_file', { path: 'src/message.js', expectedHash: results[syntaxRepair?.finalRead ?? (auto || fast ? 0 : 1)]?.hash, content: 'export const message = "new"\n' }]
      const operations = desktopMemory?.operationsFor(results) ?? (peer ? [
        ['inspect_diff', { path: 'src/message.js' }],
        ...(comparing ? [['inspect_diff', { path: addedTest }]] : []),
        ['report_findings', { summary: '已查看消息导出，修改与确认的目标一致。', verdict: 'ready', sources: comparing ? ['src/message.js', addedTest] : ['src/message.js'] }],
      ] : fast ? [read, write] : [
        ...(auto ? [read, ['request_agent', { reason: 'more_context' }]] : [['glob_files', { pattern: 'src/**' }], read]),
        ['update_plan', { objectiveVersion: 1, expectedVersion: 0, id: 'edit-message', kind: 'implement', title: '更新消息导出', status: 'in_progress', writeScope: syntaxRepair?.writeScope ?? ['src/message.js'] }],
        ...(syntaxRepair?.edits(results, read) ?? []),
        ['request_user_input', { text: 'Should the message become new?', options: ['Yes'] }],
        ...(syntaxRepair ? [syntaxRepair.cleanup(results), read] : []),
        write,
        ...(comparing ? [['write_file', { path: addedTest, expectedHash: '', content: testSource }]] : []),
        ['update_plan', { objectiveVersion: 1, expectedVersion: 1, id: 'edit-message', status: 'done', evidenceRefs: [editEvidence] }],
        ['propose_changeset', { summary: 'Updated the human-confirmed message using source evidence.' }],
      ])
      if (results.some(result => result.error) || results.length >= operations.length) throw new Error(`Unexpected tool history: ${JSON.stringify(results)}`)
      if (peer && results.length) {
        expect(results[0].content).toContain('old')
        expect(results[0].content).toContain('new')
        expect(body.tools.map((tool) => tool.function.name)).not.toContain('write_file')
      }
      const [name, input] = operations[results.length]
      if (syntaxRepair) syntaxRepair.checkTurn(results, name, body.tools)
      const args = JSON.stringify(input), half = Math.floor(args.length / 2)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const delta of [
        { reasoning_content: 'Investigate the exact source and use host tools.' },
        { tool_calls: [{ index: 0, id: `native-tool-${results.length}`, type: 'function', function: { name, arguments: args.slice(0, half) } }] },
        { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] },
      ]) response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 120 } })}\n\n`)
      response.end('data: [DONE]\n\n')
      return
    }
    const payload = JSON.stringify({
      choices: [{ message: { content: nativePhaseOf(body) === undefined
        ? repositoryReviewContent(body) : modelContentFor(nativePhaseOf(body)) }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 40 + modelRequests.length,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 0,
        prompt_cache_miss_tokens: 40 + modelRequests.length,
      },
    })
    response.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    })
    response.end(payload)
  } catch {
    response.writeHead(500).end()
  }
})

async function listenModelServer() {
  await new Promise((resolve, reject) => {
    modelServer.once('error', reject)
    modelServer.listen(modelPort, '127.0.0.1', resolve)
  })
}

async function closeModelServer() {
  await new Promise((resolve) => {
    if (!modelServer.listening) resolve()
    else modelServer.close(() => resolve())
  })
}

async function createTeamProject() {
  const response = await fetch(`${apiUrl}/api/team/projects`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...browserSessionHeaders('acct-demo-u-erich'),
    },
    body: JSON.stringify({
      name: 'DevFlow Native Electron Smoke',
      slug: `native-coding-${Date.now()}`,
      description: 'Isolated no-cost DevFlow Native Electron acceptance project.',
      repository: 'local/native-coding-electron-smoke',
    }),
  })
  if (response.status !== 201) {
    throw new Error(`Unable to create smoke Team Project: ${response.status} ${await response.text()}`)
  }
  return response.json()
}

async function createPairingCode(projectId) {
  const response = await fetch(`${apiUrl}/api/team/projects/${encodeURIComponent(projectId)}/pairing-codes`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...browserSessionHeaders('acct-demo-u-erich'),
    },
    body: '{}',
  })
  if (response.status !== 201) {
    throw new Error(`Unable to create smoke pairing code: ${response.status} ${await response.text()}`)
  }
  const body = await response.json()
  return body.code
}

function workflowNodes(run) {
  const find = (stage, kind) => run.nodes.find((node) => node.stage === stage && node.kind === kind)
  const result = {
    clarify: find('clarify', 'agent'),
    clarifyGate: find('clarify', 'gate'),
    design: find('design', 'agent'),
    designGate: find('design', 'gate'),
    build: find('build', 'task'),
  }
  if (Object.values(result).some((node) => !node)) {
    throw new Error('DevFlow Native Electron smoke workflow shape is unavailable')
  }
  return result
}

async function completePreBuildWorkflow(page, run, projectId) {
  const nodes = workflowNodes(run)
  let current = run
  for (const [agentNode, gateNode] of [
    [nodes.clarify, nodes.clarifyGate],
    [nodes.design, nodes.designGate],
  ]) {
    const completed = await page.evaluate(async (input) => {
      return window.aiDevFlowDesktop.completeWorkflowAgentNode({
        runId: input.runId,
        nodeId: input.nodeId,
        userId: 'u-erich',
        userName: 'Erich',
        providerId: 'fake-knowledge-review',
      })
    }, { runId: current.id, nodeId: agentNode.id })
    current = completed.run
    const initialReview = await page.evaluate(async (input) => {
      return window.aiDevFlowDesktop.runKnowledgeReview({
        runId: input.runId,
        nodeId: input.nodeId,
        projectId: input.projectId,
        requestedBy: 'u-erich',
        runtime: 'electron',
        providerId: 'fake-knowledge-review',
      })
    }, { runId: current.id, nodeId: gateNode.id, projectId })
    if (gateNode.stage === 'design') {
      await page.evaluate(() => window.aiDevFlowDesktop.saveSettings({ knowledgeReviewExecutor: 'native-agent' }))
      const reviewed = await page.evaluate((input) => window.aiDevFlowDesktop.runKnowledgeReview(input), {
        runId: current.id, nodeId: gateNode.id, projectId, requestedBy: 'u-erich', runtime: 'electron',
        providerId: 'deepseek-native-smoke', executor: 'native-agent',
        previousReviewId: initialReview.review.id,
      })
      expect(reviewed.review.executorKind).toBe('native-agent')
      expect(reviewed.review.repositoryFindings.citations[0]).toMatchObject({
        path: 'src/message.js', contentDigest: expect.stringMatching(/^[a-f0-9]{64}$/), lineStart: 1,
      })
      expect(reviewed.state.runs.find(candidate => candidate.id === current.id).currentNodeId).toBe(gateNode.id)
      expect(await readFile(path.join(repositoryPath, 'src/message.js'), 'utf8')).toBe('export const message = "old"\n')
    }
    const expectedClarificationRevision = completed.artifact.clarificationRevision
      ? {
          artifactId: completed.artifact.id,
          revision: completed.artifact.clarificationRevision.revision,
          revisionDigest: completed.artifact.clarificationRevision.revisionDigest,
        }
      : undefined
    const approved = await page.evaluate(async (input) => {
      const runId = input.runId
      const gateId = input.nodeId
      const isDesignGate = (await window.aiDevFlowDesktop.loadState()).runs.find((candidate) => candidate.id === runId)
        ?.nodes.find((candidate) => candidate.id === gateId)?.stage === 'design'
      return window.aiDevFlowDesktop.approveGate(isDesignGate ? { ...input, expectedDesignRevision: (await (async () => {
      const state = await window.aiDevFlowDesktop.loadState()
      const gate = state.runs.find((candidate) => candidate.id === runId)?.nodes.find((candidate) => candidate.id === gateId)
      const design = state.artifacts.find((artifact) => artifact.runId === runId && artifact.kind === 'design' && gate?.artifactIds.includes(artifact.id))
      if (!design) throw new Error('The design linked to the design Gate is missing')
      // Same digest as createDesignRevisionDigest in packages/shared (plan S4, Z1).
      const bytes = new TextEncoder().encode(JSON.stringify({ title: design.title, summary: design.summary, content: design.content }))
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      return { artifactId: design.id, updatedAt: design.updatedAt, contentDigest: digest }
    })()) } : input)
    }, {
      runId: current.id,
      nodeId: gateNode.id,
      ...(expectedClarificationRevision ? { expectedClarificationRevision } : {}),
    })
    current = approved.run
  }
  expect(current.currentNodeId).toBe(nodes.build.id)
  return { run: current, buildNode: nodes.build }
}

let apiProcess
let viteProcess
let app

async function launchDesktop(entry) {
  app = await electron.launch({
    // Startup reads the saved team and provider credentials before the first window.
    timeout: 45_000,
    args: [
      '-r',
      path.join(rootDir, 'scripts/native-coding-smoke-bootstrap.cjs'),
      entry,
      ...(process.platform === 'linux' && process.env.CI === 'true' && process.env.DEVFLOW_CODING_SMOKE_NO_SANDBOX === 'true' ? ['--no-sandbox'] : []),
    ],
    cwd: desktopDir,
    env: isolatedElectronEnv(process.env, {
      DEVFLOW_NATIVE_SMOKE_MODEL_URL: modelUrl,
      ...(desktopMemory && await desktopMemory.environment()),
      DEVFLOW_USER_DATA_DIR: userDataDir,
      DEVFLOW_DATA_PROFILE_REGISTRY_PATH: path.join(userDataDir, 'data-profiles.json'),
      DEVFLOW_API_BASE_URL: apiUrl,
      DEVFLOW_ENABLE_FAKE_RUNTIME: 'true',
      DEVFLOW_CODING_ENGINE: '',
      DEVFLOW_CODING_EXECUTOR: '',
      DEVFLOW_NATIVE_CODING_PROVIDER_ID: '',
      DEVFLOW_OPENCODE_BIN: path.join(tempRoot, 'opencode-not-installed'),
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      VITE_DEV_SERVER_URL: desktopUrl,
    }),
  })
  app.process().stderr?.on('data', chunk => process.stderr.write(chunk))
  app.on('close', () => console.log('Isolated Native Electron application closed.'))
  const page = await app.firstWindow({ timeout: 30_000 })
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] })
  }, repositoryPath)
  return page
}

const watchdog = setTimeout(() => {
  console.error('Native smoke timed out; closing only its isolated Electron application.', { modelRequests: modelRequests.length })
  void app?.close()
// The isolated index does a cold vector build and two distinct desktop workflows.
}, liveRoot ? 480_000 : desktopMemory && process.argv.includes('--vector-index') ? 360_000 : 180_000)
try {
  await mkdir(path.join(repositoryPath, 'src'), { recursive: true })
  if (drafting) await writeFile(path.join(repositoryPath, 'show.mjs'), 'import { message } from "./src/message.js"\nconsole.log(message)\n')
  await writeFile(path.join(repositoryPath, '.gitignore'), 'node_modules\n', 'utf8')
  await writeFile(path.join(repositoryPath, 'src/message.js'), 'export const message = "old"\n', 'utf8')
  await writeFile(
    path.join(repositoryPath, 'test.js'),
    "const fs = require('node:fs'); if (fs.readFileSync('src/message.js', 'utf8') !== 'export const message = \\\"new\\\"\\n') process.exit(1)\n",
    'utf8',
  )
  if (buildTestSmoke) await writeFile(path.join(repositoryPath, 'test.js'), `require('node:fs').writeFileSync(${JSON.stringify(testCounterPath)}, String(Number(require('node:fs').existsSync(${JSON.stringify(testCounterPath)}) ? require('node:fs').readFileSync(${JSON.stringify(testCounterPath)}, 'utf8') : 0) + 1)); const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('node:fs'); test('消息符合保存的测试要求', () => assert.equal(fs.readFileSync('src/message.js', 'utf8'), 'export const message = \"fixed\"\\n'))\n`)
  await writeFile(path.join(repositoryPath, 'package.json'), JSON.stringify({
    name: 'native-coding-electron-smoke',
    version: '1.0.0',
    scripts: { test: comparing ? 'node --test ' + addedTest : 'node test.js' },
  }, null, 2), 'utf8')
  await writeFile(path.join(repositoryPath, 'package-lock.json'), JSON.stringify({
    name: 'native-coding-electron-smoke',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'native-coding-electron-smoke', version: '1.0.0' } },
  }, null, 2), 'utf8')
  await runCommand('git', ['init', '-b', 'main'], { cwd: repositoryPath })
  await runCommand('git', ['config', 'user.email', 'native-coding-smoke@example.invalid'], { cwd: repositoryPath })
  await runCommand('git', ['config', 'user.name', 'DevFlow Native Smoke'], { cwd: repositoryPath })
  await runCommand('git', ['add', '.'], { cwd: repositoryPath })
  await runCommand('git', ['commit', '-m', 'baseline'], { cwd: repositoryPath })
  if (desktopMemory) await desktopMemory.setup(repositoryPath, runCommand)

  if (!process.argv.includes('--built-desktop')) {
    await runCommand(corepack, ['pnpm', '--filter', '@ai-devflow/desktop', 'build'])
  }
  // Check the actual distribution before creating any legacy test build.
  const dist = path.join(desktopDir, 'dist-electron')
  let continuationIncluded = false
  for (const filename of await readdir(dist)) {
    if (!filename.endsWith('.js')) continue
    const chunk = await readFile(path.join(dist, filename), 'utf8')
    if (chunk.includes('DevFlow Native v2 repository manifest is empty')) throw new Error('Legacy V2 startup bundled in ' + filename)
    if (chunk.includes('Legacy Native tasks can only be continued')) continuationIncluded = true
  }
  expect(continuationIncluded).toBe(true)
  if (legacyFixture) {
    // The shipping app has no V2-start switch. Only this temporary test app
    // can create a historical approval, using a fixture for its initial turn.
    const { build } = await import('vite')
    await mkdir(path.join(desktopDir, 'out'), { recursive: true })
    legacyDir = await mkdtemp(path.join(desktopDir, 'out', 'legacy-approval-'))
    await build({ root: desktopDir, configFile: path.join(desktopDir, 'vite.electron.config.ts'),
      resolve: { alias: [{ find: /^\.\/native-coding-harness\.js$/, replacement: path.join(rootDir, 'scripts/native-coding-legacy-start.fixture.ts') }] },
      build: { outDir: legacyDir } })
    await copyFile(path.join(desktopDir, 'dist-electron/preload.cjs'), path.join(legacyDir, 'preload.cjs'))
    await writeFile(path.join(legacyDir, 'package.json'), JSON.stringify({ main: 'main.js', type: 'module', name: 'devflow-legacy-approval-test' }))
  }
  await listenModelServer()
  apiProcess = spawnQuiet(corepack, ['pnpm', '--filter', '@ai-devflow/api', 'dev'], {
    DATABASE_URL: '',
    DEVFLOW_DATABASE_URL: '',
    DEVFLOW_API_DIAGNOSTICS_PATH: path.join(tempRoot, 'api-diagnostics.json'),
    DEVFLOW_ENABLE_DEMO_DATA: 'true',
    DEV_AUTH_ENABLED: 'true',
    DEVFLOW_SESSION_SECRET: sessionSecret,
    PORT: String(apiPort),
  })
  viteProcess = spawnQuiet(corepack, [
    'pnpm', '--filter', '@ai-devflow/desktop', 'exec', 'vite',
    '--host', '127.0.0.1', '--port', String(desktopPort), '--strictPort',
  ])
  await Promise.all([waitForServer(`${apiUrl}/health`), waitForServer(desktopUrl)])
  const teamProject = await createTeamProject()
  const pairingCode = await createPairingCode(teamProject.id)

  if (comparing || drafting) {
    await mkdir(userDataDir, { recursive: true })
    await writeFile(path.join(userDataDir, 'native-coding-profile.json'), JSON.stringify({
      version: 1, container: { kind: 'container', image: process.env.DEVFLOW_ACCEPTANCE_IMAGE, network: 'none' },
    }))
  }
  let page = await launchDesktop(legacyDir ?? '.')
  livePage = page
  const project = await page.evaluate(async () => window.aiDevFlowDesktop.selectLocalProject())
  expect(project?.path).toBe(repositoryPath)
  await page.evaluate(async (input) => window.aiDevFlowDesktop.pairDesktop(input), {
    code: pairingCode,
    localProjectId: project.id,
  })
  await page.evaluate(async (input) => window.aiDevFlowDesktop.saveAgentProviderCredential(input), {
    providerId: 'deepseek-native-smoke',
    apiKey: 'sk-native-electron-smoke',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
  })
  const configuration = await page.evaluate(async (input) => {
    return window.aiDevFlowDesktop.saveCodingRuntimeConfiguration(input)
  }, {
    projectId: project.id,
    executor: 'native-model',
    providerId: 'deepseek-native-smoke',
    ...(legacyFixture ? {} : process.argv.includes('--harness-v3') ? { nativeVersion: 3 } : { nativeMode }),
  })
  expect(configuration).toMatchObject({ version: 1, executor: 'native-model', nativeMode: legacyFixture ? 'fast' : nativeMode })
  expect(configuration.nativeVersion).toBeUndefined()
  const policy = await page.evaluate(async (projectId) => {
    return window.aiDevFlowDesktop.saveCodingRuntimeBudgetPolicy({
      projectId,
      enabled: true,
      monthlyLimitUsd: 5,
      warningThresholdUsd: 2.5,
    })
  }, project.id)
  expect(policy).toMatchObject({ enabled: true, monthlyLimitUsd: 5, warningThresholdUsd: 2.5 })

  if (desktopMemory) await desktopMemory.enable(page, project.id, modelUrl)
  const createdRun = await page.evaluate(async ({projectId,request}) => {
    return window.aiDevFlowDesktop.createRun({
      title: 'DevFlow Native Electron smoke',
      request: request ?? 'Change the bounded message from old to new and keep the saved test passing.',
      projectId,
      creatorId: 'u-erich',
      branchName: 'devflow/native-coding-electron-smoke',
    })
  }, {projectId:project.id,request:desktopMemory?.requirement})
  const preBuildReadiness = await page.evaluate(async ({ run, projectId }) => window.aiDevFlowDesktop.getCodingRuntimeReadiness({
    runId: run.id, nodeId: run.currentNodeId, projectId, requestedBy: 'u-erich',
  }), { run: createdRun, projectId: project.id })
  expect(preBuildReadiness.budgetPolicy).toMatchObject({ enabled: true, monthlyLimitUsd: 5 })
  expect(preBuildReadiness.checks.find(check => check.code === 'budget_policy_missing')?.status).toBe('ready')
  expect(preBuildReadiness.checks.some(check => check.code === 'budget_not_evaluated')).toBe(true)
  expect(preBuildReadiness.status).not.toBe('ready')
  const { run, buildNode } = await completePreBuildWorkflow(page, createdRun, project.id)
  const readiness = await page.evaluate(async (input) => {
    return window.aiDevFlowDesktop.getCodingRuntimeReadiness(input)
  }, {
    runId: run.id,
    nodeId: buildNode.id,
    projectId: project.id,
    requestedBy: 'u-erich',
  })
  expect(readiness.status, JSON.stringify(readiness)).toBe('ready')
  expect(readiness).toMatchObject({
    engine: 'native',
    providerId: 'deepseek-native-smoke',
    configVersion: 1,
  })

  if (desktopMemory) {
    await desktopMemory.run({page,project,run,buildNode,modelRequests,repositoryPath,completePreBuildWorkflow})
  } else if (buildTestSmoke) {
    const download = drafting ? path.join(tempRoot, 'tests.draft.json') : undefined
    if (download) await app.evaluate(({ session }, file) => {
      session.defaultSession.once('will-download', (_event, item) => item.setSavePath(file))
    }, download)
    await runBuildTestScenario({ page, run, buildNode, project, modelRequests, repositoryPath, testCounterPath, download })
  } else {
  let livePrompt
  if (liveRoot) {
    const { createClosureRelay, closureElectronPrompt } = await import('./native-coding-closure-live.mts')
    liveRelay = await createClosureRelay(liveRoot, process.env.DEVFLOW_CODING_CLOSURE_KEY_FILE)
    livePrompt = closureElectronPrompt
  }
  const started = await page.evaluate(async (input) => {
    return window.aiDevFlowDesktop.runCodingAgent(input)
  }, {
    runId: run.id,
    nodeId: buildNode.id,
    projectId: project.id,
    requestedBy: 'u-erich',
    userInstruction: livePrompt ?? 'Change the message from old to new.',
  })
  liveCodingRunId = started.codingRun.id
  if (!legacyFixture) {
    const command = input => page.evaluate(input => window.aiDevFlowDesktop.codingHarness(input), { protocolVersion: 2, codingRunId: started.codingRun.id, ...input })
    const get = () => command({ type: 'get' })
    const initial = await get()
    expect(initial.status).toBe('waiting_permission')
    expect(initial.policy).toEqual({ mode: nativeMode, strategy: auto || fast ? 'fast' : 'agent' })
    await page.reload()
    // Windows has no OS backend in this phase. Exercise its explicitly selected
    // legacy profile, never an automatic fallback from a failed sandbox.
    if (process.platform === 'win32') await page.getByLabel('命令执行方式').selectOption('trusted_local')
    if (comparing) await page.getByLabel('命令执行方式').selectOption('container')
    if (manualAcceptance) {
      await page.getByRole('checkbox', { name: '本任务没有适用的自动测试，事先选择人工验收' }).check()
      await page.getByRole('textbox', { name: '人工验收计划', exact: true }).fill('Inspect src/message.js in the frozen diff and confirm the export changed from old to new.')
    }
    const capture = async (name, width = 1440, height = 900) => {
      if (liveRoot || !process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT) return
      const output = path.resolve(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT)
      await mkdir(output, { recursive: true })
      await page.setViewportSize({ width, height })
      await page.getByRole('region', { name: 'Native 编码任务', exact: true }).first().evaluate(element => element.scrollIntoView({ block: 'start' }))
      if (name === 'authorization-compact' && process.platform === 'darwin' && nativeMode === 'agent' && !manualAcceptance && !syntaxRepair) {
        // A click would scroll the nested inspector and mask a hidden first action.
        await expect(page.getByRole('button', { name: '授权并开始', exact: true })).toBeInViewport({ ratio: 0.99 })
      }
      await page.screenshot({ path: path.join(output, (manualAcceptance ? 'manual' : nativeMode) + '-' + name + '.png'), fullPage: true })
    }
    await page.getByRole('button', { name: '授权并开始', exact: true }).waitFor({ timeout: 15000 })
    await capture('authorization-compact', 1120, 800)
    await capture('authorization')
    await page.getByRole('button', { name: '授权并开始', exact: true }).click({ timeout: 15000 })
    if (!fast) {
      await expect.poll(async () => (await get()).status, { timeout: liveRoot ? 180000 : 30000 }).toBe('waiting_input')
      const question = await get()
      if (liveRoot) {
        expect(question.question.text.length).toBeGreaterThan(0)
        await page.screenshot({ path: path.join(liveRelay.directory, 'question.png'), fullPage: true })
      } else {
        expect(question.question.text).toBe('Should the message become new?')
        expect(question.plan.nodes[0]).toMatchObject({ id: 'edit-message', status: 'in_progress' })
        await page.reload()
        await expect.poll(() => page.getByRole('region', { name: '任务计划' }).innerText()).toContain('更新消息导出')
        expect((await get()).plan).toEqual(question.plan)
        await capture('question')
        if (syntaxRepair) await syntaxRepair.inspect(page, await get(), process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT)
      }
      await page.getByRole('textbox', { name: '补充说明或回答', exact: true }).fill(liveRoot ? 'Yes. The target is new; preserve double quotes and the trailing newline. Continue with the saved tests.' : 'Yes')
      await page.getByRole('button', { name: '回答并继续', exact: true }).click()
    }
    await expect.poll(async () => (await get()).status, { timeout: liveRoot ? 180000 : 30000 }).toBe('review')
    const review = await get()
    if (liveRoot) await page.screenshot({ path: path.join(liveRelay.directory, 'review.png'), fullPage: true })
    if (auto) {
      expect(review.policy).toMatchObject({ mode: 'auto', strategy: 'agent', escalation: { reason: 'more_context' } })
      await expect(page.getByText(/从 Fast 转入 Agent/)).toBeVisible()
    } else expect(review.policy).toEqual(initial.policy)
    if (!liveRoot && !fast) {
      expect(review.plan.nodes[0]).toMatchObject({ status: 'done', evidenceRefs: [editEvidence] })
      expect(review.plan.nodes[1]).toMatchObject({ owner: 'host', status: 'pending' })
    }
    expect(review.revision.files.map(file => file.path).sort()).toEqual(comparing ? ['src/message.js', addedTest] : ['src/message.js'])
    expect(await readFile(path.join(repositoryPath, 'src/message.js'), 'utf8')).toBe('export const message = "old"\n')
    const panel = page.getByRole('region', { name: 'Native 编码任务', exact: true }).first()
    const reviewHeading = panel.getByText(/等待最终改动审查/)
    await expect(reviewHeading).toBeVisible()
    if (syntaxRepair) await expect(panel.getByLabel('写入时的语法诊断')).toHaveCount(0)
    await expect(page.getByText('等待你审查改动', { exact: true })).toBeVisible()
    if (fast && !manualAcceptance) await expect(panel.getByText(/自动返修 0\/1 轮/)).toBeVisible()
    await expect(page.getByTestId('stage-item').filter({ hasText: '开发实现' })).toContainText('待审查')
    await capture('review')
    if (!liveRoot && !comparing && !syntaxRepair) {
      await panel.getByRole('button', { name: '批注 src/message.js 新版第 1 行', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: /src\/message\.js · 新版第 1 行/ })
      await dialog.getByLabel('修改意见').fill('请保留双引号和末尾换行。')
      await dialog.getByRole('button', { name: '加入修订清单' }).click()
      const notes = page.getByRole('region', { name: '当前修订意见' })
      await expect(notes).toContainText('请保留双引号和末尾换行。')
      await expect(page.locator('#workspace-revisions')).toContainText('src/message.js · 新版第 1 行')
      const stages = page.getByTestId('stage-item')
      await expect(stages).toHaveCount(6)
      expect(await stages.evaluateAll(items => items.every((button, index) => {
        const bounds = button.getBoundingClientRect()
        const label = button.querySelector('small').getBoundingClientRect()
        return label.right <= bounds.right + 1 && (!items[index + 1] || bounds.right <= items[index + 1].getBoundingClientRect().left)
      }))).toBe(true)
      await capture('opinion')
      await notes.getByRole('button', { name: '前往核对与退回' }).click()
      await expect(notes).toBeHidden()
      await panel.getByRole('button', { name: '退回继续改进' }).click()
      const preview = page.getByRole('dialog', { name: '确认返修内容' })
      await expect(preview).toContainText('src/message.js · 新版第 1 行')
      await expect(preview).toContainText(review.revision.digest.slice(0, 12))
      await capture('confirmation')
      await preview.getByRole('button', { name: '返回检查' }).click()
      expect((await get()).version).toBe(review.version)
      await panel.getByRole('button', { name: '修订清单 1', exact: true }).click()
      await notes.getByRole('button', { name: '移出' }).click()
      await panel.getByRole('button', { name: '修订清单 0', exact: true }).click()
    }
    if (auto && !liveRoot) {
      const ask = panel.getByRole('button', { name: '请求独立审查', exact: true })
      await ask.click()
      await expect(panel.getByText('独立审查 · 未发现阻塞问题', { exact: true })).toBeVisible({ timeout: 30000 })
      const audited = await get()
      expect(audited.peerReview).toMatchObject({
        revisionDigest: review.revision.digest,
        verdict: 'ready',
        sources: comparing ? ['src/message.js', addedTest] : ['src/message.js'],
      })
      expect(audited.children).toHaveLength(1)
      expect(audited.children[0]).toMatchObject({role:'reviewer', attempts:comparing ? 3 : 2, inputTokens:comparing ? 360 : 240, outputTokens:comparing ? 90 : 60})
      const result = panel.getByRole('region', { name: '独立审查结论' })
      if (process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT) {
        await result.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await result.screenshot({ path: path.join(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT, 'review-opinion.png') })
        await page.setViewportSize({ width: 1000, height: 820 })
        await result.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        expect(await result.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
        await result.screenshot({ path: path.join(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT, 'review-narrow.png') })
        await page.setViewportSize({ width: 1440, height: 900 })
      }
    }
    if (comparing) {
      const before = modelRequests.length
      const ask = panel.getByRole('button', { name: '对照运行新增测试' })
      await ask.click()
      await expect.poll(async () => (await get()).testComparison?.status, {timeout: 60000}).toBe(weak ? 'unchanged' : 'changed')
      const card = panel.getByRole('region', {name:'新增测试对照'})
      await expect(card).toContainText(weak ? '两版都通过了新增测试' : '原版触发断言，修改版通过')
      expect((await get()).testComparison).toMatchObject({tests:1,failedBefore:weak?0:1,failedAfter:0,attempts:1,revisionDigest:review.revision.digest})
      expect(modelRequests).toHaveLength(before)
      if (process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT) {
        for(const width of [1440,1000]){
          await page.setViewportSize({width,height:850})
          await card.evaluate(el=>el.scrollIntoView({block:'center'}))
          expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
          await card.screenshot({path:path.join(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT, 'test-' + (weak?'weak-':'strong-') + width + '.png')})
        }
        await page.setViewportSize({width:1440,height:900})
      }
    }
    for (const checkbox of await panel.getByRole('checkbox').all()) await checkbox.check()
    if(weak){
      await expect(panel.getByRole('button',{name:'批准最终改动'})).toBeDisabled()
      await panel.getByLabel('保留当前修改的依据').fill('新增测试仅检查已有行为，独立验收验证精确消息。')
    }
    if (manualAcceptance) await panel.getByRole('textbox', { name: '实际人工检查依据', exact: true }).fill('Checked the exact frozen diff: message is exported as new. No automated test was performed.')
    await panel.getByRole('button', { name: manualAcceptance ? '确认人工验收并批准' : '批准最终改动', exact: true }).click()
    await expect.poll(async () => (await get()).status, { timeout: 30000 }).toBe('completed')
    const approved = await get()
    expect(approved.status).toBe('completed')
    if (auto && !liveRoot) expect(approved.peerReview.decision).toBe('accepted')
    if (comparing) {
      expect(approved.testComparison.decision.decision).toBe(weak?'overridden':'accepted')
      expect(approved.independentVerification.lastResult).toBe('passed')
    }
    if (!liveRoot && !fast) expect(approved.plan.nodes[1]).toMatchObject({ kind: 'verify', status: 'done', evidenceRefs: [approved.evidence.at(-1).id] })
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.aiDevFlowDesktop.loadState())
      return { coding: state.codingRuns.find(item => item.id === started.codingRun.id)?.status, build: state.runs.find(item => item.id === run.id)?.nodes.find(item => item.id === buildNode.id)?.status }
    }, { timeout: 15000 }).toEqual({ coding: 'completed', build: 'success' })
    const state = await page.evaluate(() => window.aiDevFlowDesktop.loadState())
    const saved = state.codingRuns.find(item => item.id === started.codingRun.id)
    expect(saved.status).toBe('completed')
    expect(state.runs.find(item => item.id === run.id).nodes.find(item => item.id === buildNode.id).status).toBe('success')
    if (manualAcceptance) {
      expect(saved.testEvidenceId).toBeUndefined()
      expect(state.testEvidence.filter(item => item.runId === run.id && item.nodeId === buildNode.id)).toHaveLength(0)
      expect(approved.evidence.at(-1).status).toBe('manual_accepted')
      expect(saved.summary).toContain('未执行自动测试')
      expect(state.runs.find(item => item.id === run.id).nodes.find(item => item.kind === 'test').status).not.toBe('success')
    } else {
      const proof = state.testEvidence.find(item => item.id === saved.testEvidenceId)
      expect(proof.codingVerification).toMatchObject({ executionLocation: 'private_verification', revisionDigest: review.revision.digest })
      expect(proof.status).toBe('passed')
    }
    const workspace = state.managedCodingWorkspaces.find(item => item.id === saved.managedWorkspaceId)
    expect(await readFile(path.join(workspace.worktreePath, 'src/message.js'), 'utf8')).toBe('export const message = "new"\n')
    if (liveRoot) {
      await page.screenshot({ path: path.join(liveRelay.directory, 'completed.png'), fullPage: true })
      liveEvidence = { model: 'deepseek-flash', realElectron: true, backend: 'isolated demo team; real SQLite and Git; no claim of PostgreSQL end-to-end coverage', review, approved, codingRun: saved, testEvidence: state.testEvidence.find(item => item.id === saved.testEvidenceId), deliveredContent: await readFile(path.join(workspace.worktreePath, 'src/message.js'), 'utf8') }
    } else expect(modelRequests.filter(request => request.tools?.some(tool => tool.function.name === 'read_file') && !request.tools?.some(tool => tool.function.name === 'report_findings'))).toHaveLength(syntaxRepair?.calls ?? (fast ? 2 : comparing ? 8 : 7))
    const migrated = await page.evaluate(input => window.aiDevFlowDesktop.saveCodingRuntimeConfiguration(input), { projectId: project.id, executor: 'native-model', providerId: 'deepseek-native-smoke', nativeVersion: 2 })
    expect(migrated.nativeMode).toBe('fast')
    expect(migrated.nativeVersion).toBeUndefined()
    expect((await get()).revision.digest).toBe(review.revision.digest)
    expect((await get()).policy).toEqual(review.policy)
    if (manualAcceptance) console.log('Native v3 manual acceptance smoke passed: preselected plan, exact revision, human notes, archived acceptance; no automated test evidence or workflow test exemption.')
    else if (liveRoot) console.log('Native v3 Electron real-model acceptance passed: UI authorization, question/answer, frozen approval, independent test and delivery.')
    else console.log('Native ' + nativeMode + ' Electron smoke passed with isolated model replies, exact approval, independent real tests, archived evidence and workflow advancement.')
  } else {
  expect(started.codingRun).toMatchObject({
    status: 'waiting_permission',
    engine: 'native',
    providerId: 'deepseek-native-smoke',
    configVersion: 1,
  })
  const waitingState = await page.evaluate(async () => window.aiDevFlowDesktop.loadState())
  const permission = waitingState.codingPermissionRequests.find((candidate) =>
    candidate.codingRunId === started.codingRun.id && candidate.status === 'pending')
  expect(permission).toMatchObject({
    changeSetId: expect.any(String),
    changeSetDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(permission).not.toHaveProperty('diffPreview')
  expect(permission).not.toHaveProperty('filePath')
  const changeSetPreview = await page.evaluate(async (input) =>
    window.aiDevFlowDesktop.getCodingChangeSetPreview(input), {
    changeSetId: permission.changeSetId,
    codingRunId: permission.codingRunId,
  })
  expect(changeSetPreview).toMatchObject({
    id: permission.changeSetId,
    codingRunId: permission.codingRunId,
    changedPaths: ['src/message.js'],
    changeSetDigest: permission.changeSetDigest,
  })
  expect(changeSetPreview.unifiedDiff).toContain('diff --git a/src/message.js b/src/message.js')

  await expect.poll(async () => (await page.evaluate(runId => window.aiDevFlowDesktop.getCodingChangeHistory({ runId }), run.id)).reviews.at(-1)?.status).toBe('completed')
  const pendingWorkspace = waitingState.managedCodingWorkspaces.find(item => item.codingRunId === started.codingRun.id)
  expect(pendingWorkspace).toBeDefined()
  const pendingFile = path.join(pendingWorkspace.worktreePath, 'src/message.js')
  const original = 'export const message = "old"\n'
  expect(await readFile(pendingFile, 'utf8')).toBe(original)
  const requestsAtShutdown = modelRequests.length
  const oldPid = app.process().pid
  await app.close()
  app = undefined
  page = await launchDesktop('.')
  expect(app.process().pid).not.toBe(oldPid)
  // Pending approval must survive a new Electron main process, with no
  // legacy-start alias. A new prompt, grant, proposal or local edit is a failure.
  expect(await app.evaluate(({ app }) => app.getAppPath())).toBe(desktopDir)
  const reads = () => page.evaluate(() => window.aiDevFlowDesktop.listCredentialAccess())
  await expect.poll(reads).toEqual(expect.arrayContaining(
    ['team', 'provider'].map(category => expect.objectContaining({ category, operation: 'decrypt', state: 'succeeded' })),
  ))
  expect((await reads()).filter(item => !['waiting', 'succeeded'].includes(item.state))).toEqual([])
  const recovered = await page.evaluate(async () => window.aiDevFlowDesktop.loadState())
  expect(recovered.codingRuns.filter(item => item.id === started.codingRun.id)).toMatchObject([{
    status: 'waiting_permission', changeSetId: permission.changeSetId,
  }])
  expect(recovered.codingPermissionRequests.filter(item =>
    item.codingRunId === permission.codingRunId && item.status === 'pending')).toEqual([permission])
  const restoredPreview = await page.evaluate(input =>
    window.aiDevFlowDesktop.getCodingChangeSetPreview(input), {
    changeSetId: permission.changeSetId, codingRunId: permission.codingRunId,
  })
  expect(restoredPreview).toEqual(changeSetPreview)
  expect(await readFile(pendingFile, 'utf8')).toBe(original)
  expect(recovered.codingPermissionDecisions.filter(item => item.requestId === permission.id)).toEqual([])
  expect(modelRequests).toHaveLength(requestsAtShutdown)
  await page.evaluate(async (input) => window.aiDevFlowDesktop.replyCodingPermission(input), {
    requestId: permission.id,
    codingRunId: permission.codingRunId,
    decidedBy: 'u-erich',
    decision: 'approved',
    comment: 'Approve the exact Native v2 Change Set once.',
  })
  const completedState = await page.evaluate(async () => window.aiDevFlowDesktop.loadState())
  const codingRun = completedState.codingRuns.find((candidate) => candidate.id === started.codingRun.id)
  expect(codingRun).toMatchObject({
    status: 'completed',
    engine: 'native',
    providerId: 'deepseek-native-smoke',
    changedPaths: ['src/message.js'],
    runtimeCostSummary: { source: 'provider_reported' },
  })
  expect(completedState.codingPermissionDecisions.filter(item => item.requestId === permission.id))
    .toMatchObject([{ codingRunId: codingRun.id, decision: 'approved' }])
  const workspace = completedState.managedCodingWorkspaces.find((candidate) =>
    candidate.codingRunId === codingRun.id)
  expect(workspace.id).toBe(pendingWorkspace.id)
  expect(await readFile(pendingFile, 'utf8')).toBe('export const message = "new"\n')
  expect(await readFile(path.join(repositoryPath, 'src/message.js'), 'utf8'))
    .toBe('export const message = "old"\n')
  expect(completedState.testEvidence.some((evidence) =>
    evidence.id === codingRun.testEvidenceId && evidence.status === 'passed')).toBe(true)
  expect(completedState.codingDiffArtifacts.some((diff) =>
    diff.id === codingRun.diffArtifactId && diff.changedPaths.includes('src/message.js'))).toBe(true)
  expect(completedState.codingEvents.filter((event) => event.codingRunId === codingRun.id).length)
    .toBeGreaterThanOrEqual(4)
  const codingRequests = modelRequests.filter(request => nativePhaseOf(request) !== undefined)
  expect(codingRequests).toHaveLength(3)
  expect(modelRequests).toHaveLength(5)
  expect(modelRequests.every((request) => request.model === 'deepseek-flash')).toBe(true)
  // Through the real HTTP adapter: both phases send the identical system message and open
  // the user JSON with the same brief, so provider prefix caching can reuse it.
  expect(codingRequests.map(nativePhaseOf)).toEqual(['analysis', 'initial', 'change_review'])
  expect(codingRequests[1].messages[0].content).toBe(codingRequests[0].messages[0].content)
  const sentBrief = JSON.parse(codingRequests[0].messages[1].content).brief
  const sharedPrefix = `{"stateVersion":2,"brief":${JSON.stringify(sentBrief)},`
  expect(codingRequests.every((request) => request.messages[1].content.startsWith(sharedPrefix))).toBe(true)
  expect((await page.evaluate(() => window.aiDevFlowDesktop.loadState())).settings.knowledgeReviewExecutor).toBe('native-agent')
  console.log('Native V2 approval resumed after restart in the current desktop without replay. Verified real Main, local model server, built-in repository review without OpenCode, exact approval, managed-worktree edit, saved test, Diff, Trace, Evidence, and provider-reported cost.')
  }
  }
  livePassed = true
} finally {
  clearTimeout(watchdog)
  if (liveRelay) {
    if (!livePassed && livePage && liveCodingRunId) {
      try { liveEvidence = { passed: false, snapshot: await livePage.evaluate(codingRunId => window.aiDevFlowDesktop.codingHarness({ protocolVersion: 2, type: 'get', codingRunId }), liveCodingRunId) }; await livePage.screenshot({ path: path.join(liveRelay.directory, 'stopped.png'), fullPage: true }) } catch { /* Preserve ledger evidence even if the application already closed. */ }
    }
    await liveRelay.finish(livePassed, liveEvidence ?? { failure: 'Electron scenario did not reach all acceptance assertions' })
  }
  if (app) await app.close().catch(() => undefined)
  await Promise.all([
    stopNativeSmokeProcess(viteProcess),
    stopNativeSmokeProcess(apiProcess),
    closeModelServer(),
    desktopMemory?.close(),
  ])
  await rm(tempRoot, { recursive: true, force: true })
  if (legacyDir) await rm(legacyDir, { recursive: true, force: true })
  console.log('Native smoke cleanup completed: isolated API and Vite process trees closed.')
}
