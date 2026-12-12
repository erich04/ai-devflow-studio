import { execFile, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { promisify } from 'node:util'
import { _electron as electron, chromium, expect } from '@playwright/test'
import { resolveE2eRuntime } from './e2e-runtime.mjs'
import { createIsolatedNextBuild } from './e2e-next-build.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const desktopDir = path.join(rootDir, 'apps/desktop')
const nextBuild = await createIsolatedNextBuild(path.join(rootDir, 'apps/web'))
const corepack = process.platform === 'win32' ? 'corepack.cmd' : 'corepack'
const {
  apiPort,
  webPort,
  desktopPort,
  apiUrl: apiServerUrl,
  webUrl: webServerUrl,
  desktopUrl: devServerUrl,
} = await resolveE2eRuntime()
const smokeReviewProviderId = 'fake-knowledge-review'
const sessionSecret = 'electron-smoke-session-secret-non-production-32-plus'
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'devflow-electron-smoke-'))
const repoDir = path.join(tempRoot, 'fixture-repo')
const userDataDir = path.join(tempRoot, 'user-data')
const controlledOpencodePath = path.join(tempRoot, 'controlled-opencode')
const controlledOpencodeLogPath = path.join(tempRoot, 'controlled-opencode-events.ndjson')
const electronDiagnostics = []
const launchedApps = new Set()
const blockedCommand = 'powershell Remove-Item -Recurse -Force C:\\devflow'
const demoSessionHeaders = {
  'x-devflow-session-source': 'demo',
  'x-devflow-organization-id': 'org-demo',
  'x-devflow-user-id': 'u-erich',
  'x-devflow-user-role': 'owner',
  'x-devflow-project-roles': 'p-payments:owner,p-admin:owner',
}
const execFileAsync = promisify(execFile)

async function readOptionalUtf8(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function captureCheckoutAuthority(repositoryPath) {
  const [{ stdout: head }, { stdout: status }, message, value] = await Promise.all([
    execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repositoryPath }),
    execFileAsync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repositoryPath }),
    readFile(path.join(repositoryPath, 'src/message.ts'), 'utf8'),
    readFile(path.join(repositoryPath, 'src/value.ts'), 'utf8'),
  ])
  return {
    head: head.trim(),
    status,
    message,
    value,
  }
}
function createBrowserSessionHeaders(authAccountId) {
  const claims = {
    v: 1,
    authAccountId,
    expiresAt: Math.floor(Date.now() / 1_000) + 8 * 60 * 60,
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signature = createHmac('sha256', sessionSecret)
    .update(payload)
    .digest('base64url')
  return { cookie: `devflow_session=${payload}.${signature}` }
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: rootDir,
      stdio: 'inherit',
      ...options,
    })

    child.on('exit', (code) => {
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))
      }
    })
  })
}

function spawnQuiet(command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: rootDir,
    env: { ...process.env, ...env },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.devflowClosed = false
  child.once('close', () => { child.devflowClosed = true })
  return child
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithRetry(url, options, label) {
  let lastError
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await fetch(url, options)
    } catch (error) {
      lastError = error
      await delay(500)
    }
  }

  throw new Error(`${label} failed after retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        return
      }
    } catch {
      // keep waiting
    }

    await delay(1000)
  }

  throw new Error(`Timed out waiting for ${url}`)
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

async function stopSpawnedProcess(child) {
  if (!child || child.devflowClosed) {
    return
  }

  const kill = (signal) => {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, signal)
    } else {
      child.kill(signal)
    }
  }

  try {
    kill('SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }

  let timeout
  const exited = await Promise.race([
    new Promise((resolve) => child.once('close', resolve)),
    new Promise((resolve) => { timeout = setTimeout(() => resolve(false), 3_000) }),
  ])
  clearTimeout(timeout)

  if (exited === false && !child.devflowClosed) {
    try {
      kill('SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

async function assertSmokePortsAvailable() {
  const ports = [apiPort, webPort, desktopPort]
  const occupied = []
  for (const port of ports) {
    if (await isPortOpen(port)) {
      occupied.push(port)
    }
  }

  if (occupied.length > 0) {
    throw new Error(
      `Electron smoke requires clean dev ports, but these are already listening: ${occupied.join(', ')}`,
    )
  }
}

async function launchApp({ useProjectCodingRuntime = false } = {}) {
  const electronEnv = {
    ...process.env,
    DEVFLOW_USER_DATA_DIR: userDataDir,
    DEVFLOW_DATA_PROFILE_REGISTRY_PATH: path.join(userDataDir, 'data-profiles.json'),
    DEVFLOW_API_BASE_URL: apiServerUrl,
    DEVFLOW_ENABLE_FAKE_RUNTIME: 'true',
    DEVFLOW_OPENCODE_BIN: controlledOpencodePath,
    DEVFLOW_INITIAL_THEME: 'dark',
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    VITE_DEV_SERVER_URL: devServerUrl,
  }
  if (useProjectCodingRuntime) {
    delete electronEnv.DEVFLOW_CODING_ENGINE
    delete electronEnv.DEVFLOW_CODING_EXECUTOR
  } else {
    electronEnv.DEVFLOW_CODING_ENGINE = 'fake'
  }
  const app = await electron.launch({
    args: ['.'],
    cwd: desktopDir,
    env: electronEnv,
  })
  app.process().stderr?.on('data', (chunk) => {
    electronDiagnostics.push(chunk.toString())
  })

  launchedApps.add(app)
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

function enforcementRule(target, category, statusOrSeverity, action, updatedAt, options = {}) {
  return {
    ruleKey: `${target}:${category}:${statusOrSeverity}`,
    target,
    category,
    statusOrSeverity,
    defaultAction: action,
    floorAction: options.floorAction ?? 'ignore',
    overridable: options.overridable ?? true,
    ...(options.remediation ? { remediation: options.remediation } : {}),
    updatedAt,
  }
}

function createRecommendedEnforcementPolicy(version, updatedAt) {
  return {
    id: 'enforcement-policy-org-demo-recommended',
    organizationId: 'org-demo',
    name: 'Recommended enforcement preset',
    version,
    updatedAt,
    rules: [
      enforcementRule('missing_agent_review', 'protected_gate', 'missing', 'block', updatedAt, {
        floorAction: 'block',
        remediation: 'Run the knowledge-grounded Gate Review for this protected Gate.',
      }),
      enforcementRule('governance_check', 'testing_standard', 'needs_evidence', 'block', updatedAt, {
        floorAction: 'block',
        remediation: 'Attach passing test evidence for the affected Run.',
      }),
      enforcementRule('governance_check', 'testing_standard', 'violated', 'block', updatedAt, {
        floorAction: 'block',
        remediation: 'Fix the failing test evidence and rerun the configured test command.',
      }),
      enforcementRule('governance_check', 'api_contract', 'violated', 'block', updatedAt, {
        floorAction: 'block',
        remediation: 'Update the implementation or design artifact to satisfy the API contract.',
      }),
      enforcementRule('governance_check', 'review_checklist', 'needs_evidence', 'warn', updatedAt),
      enforcementRule('agent_finding', 'missing_evidence', 'medium', 'warn', updatedAt),
      enforcementRule('agent_finding', 'test_risk', 'high', 'warn', updatedAt),
      enforcementRule('agent_finding', 'api_contract_risk', 'high', 'warn', updatedAt),
      enforcementRule('agent_finding', 'security_risk', 'high', 'warn', updatedAt),
      enforcementRule('agent_finding', 'review_gap', 'low', 'warn', updatedAt),
    ],
  }
}

async function saveRecommendedEnforcementPolicy() {
  const response = await fetchWithRetry(
    `${apiServerUrl}/api/enforcement/policy`,
    {
      method: 'PUT',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...demoSessionHeaders,
      },
      body: JSON.stringify({
        organizationPolicy: createRecommendedEnforcementPolicy(1, new Date().toISOString()),
      }),
    },
    'save recommended enforcement policy',
  )

  if (!response.ok) {
    throw new Error(`Unable to save Electron smoke enforcement policy: ${response.status} ${await response.text()}`)
  }
}

async function saveAgentFindingBlockingPolicy() {
  const updatedAt = new Date().toISOString()
  const policy = createRecommendedEnforcementPolicy(2, updatedAt)
  policy.id = 'enforcement-policy-org-demo-agent-finding-block'
  policy.name = 'Agent finding blocking smoke policy'
  policy.rules = policy.rules.map((rule) =>
    rule.ruleKey === 'agent_finding:review_gap:low'
      ? {
          ...rule,
          defaultAction: 'block',
          floorAction: 'block',
          remediation: 'Address the Gate Review finding with a focused implementation retry.',
          updatedAt,
        }
      : { ...rule, updatedAt },
  )

  const response = await fetchWithRetry(
    `${apiServerUrl}/api/enforcement/policy`,
    {
      method: 'PUT',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...createBrowserSessionHeaders('acct-demo-u-ling'),
      },
      body: JSON.stringify({ organizationPolicy: policy }),
    },
    'save agent finding blocking policy',
  )

  if (!response.ok) {
    throw new Error(`Unable to save Electron smoke retry enforcement policy: ${response.status} ${await response.text()}`)
  }
}

async function createSmokePairingCode() {
  const response = await fetchWithRetry(
    `${apiServerUrl}/api/team/projects/p-payments/pairing-codes`,
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...createBrowserSessionHeaders('acct-demo-u-ling'),
      },
      body: JSON.stringify({}),
    },
    'create desktop pairing code',
  )

  if (!response.ok) {
    throw new Error(`Unable to create Electron smoke pairing code: ${response.status} ${await response.text()}`)
  }

  const body = await response.json()
  if (typeof body.code !== 'string' || !body.code.includes('.')) {
    throw new Error('Electron smoke pairing code was not returned as a copy-once secret.')
  }

  return body.code
}

async function showProjectRuns(page) {
  await page.locator('aside[aria-label="Primary navigation"]').getByRole('button', { name: /^任务中心/ }).click()
  await expect(page.getByRole('region', { name: '任务中心', exact: true })).toBeVisible()
}

// The top bar project menu holds the local project panel and the project overview (plan L1).
async function setTopbarProjectMenuOpen(page, open) {
  const menu = page.locator('.topbar-project-menu')
  await expect(menu).toBeVisible()
  if ((await menu.getAttribute('open') !== null) !== open) await menu.locator(':scope > summary').click()
}

const selectedTaskTitles = new WeakMap()
async function selectRunByTitle(page, title) {
  selectedTaskTitles.set(page, title)
  await showProjectRuns(page)
  const row = page.getByRole('article', { name: title, exact: true })
  await expect(row).toBeVisible()
  const next = row.getByRole('button', { name: `继续任务：${title}`, exact: true })
  if (await next.count()) await next.click()
  else {
    await row.getByRole('button', { name: title, exact: true }).click()
    await page.getByRole('dialog', { name: '任务详情', exact: true }).getByRole('button', { name: '打开任务详情', exact: true }).click()
  }
  await expect(page.getByTestId('workflow-canvas')).toBeVisible()
}

/** Return to the currently selected task through the task center. */
async function clickPrimaryNav(page, name) {
  if (name === '任务') {
    const summary = page.locator('.workbench-project-menu > summary')
    const selected = await summary.count() ? await summary.textContent() : selectedTaskTitles.get(page)
    await showProjectRuns(page)
    const selectedRow = selected ? page.getByRole('article', { name: selected.trim(), exact: true }) : null
    if (selectedRow && await selectedRow.count()) await selectRunByTitle(page, selected.trim())
    else {
      const next = page.getByRole('button', { name: /^继续任务：/ })
      if (await next.count()) await next.first().click()
    }
    return
  }
  const current = page.locator('.workbench-project-menu > summary')
  if (await current.count()) selectedTaskTitles.set(page, (await current.textContent()).trim())
  await page.locator('aside[aria-label="Primary navigation"]').getByRole('button', { name, exact: true }).click()
}

const settingsSectionIds = {
  本地项目: 'project',
  模型与执行方式: 'models',
  扩展能力: 'extensions',
  团队连接: 'team',
  外观: 'appearance',
  高级: 'advanced',
}

/** Agents, Skills, MCP, tests, diagnostics and the theme are settings sections (plan Y2). */
async function openSettingsSection(page, name) {
  if ((await page.getByTestId('settings-view').count()) === 0) await clickPrimaryNav(page, '设置')
  await page.getByRole('navigation', { name: '设置分区' }).getByRole('button', { name, exact: true }).click()
  const section = page.getByTestId(`settings-section-${settingsSectionIds[name]}`)
  await expect(section).toBeVisible()
  return section
}

/** Opens a folded settings disclosure by its summary text. */
async function openSettingsDisclosure(scope, summaryText) {
  const details = scope.locator('details.runtime-settings').filter({ has: scope.page().locator('summary', { hasText: summaryText }) })
  await expect(details).toHaveCount(1)
  if ((await details.getAttribute('open')) === null) await details.locator(':scope > summary').click()
  await expect(details).toHaveAttribute('open', '')
  return details
}

/** The board display mode is chosen in the task menu (plan Y6). */
async function chooseBoardView(page, name) {
  const viewClass = { 精简导航: 'compact', 流程视图: 'flow', 列表视图: 'list' }[name]
  if (await page.getByTestId('workflow-canvas').evaluate((element, className) => element.classList.contains(className), `workflow-view--${viewClass}`)) return
  const menu = page.locator('.workbench-project-menu')
  if (await menu.getAttribute('open') === null) await menu.locator(':scope > summary').click()
  await page.getByTestId('task-menu-usage').getByRole('group', { name: '看板展示方式' }).getByRole('button', { name, exact: true }).click()
  await page.locator('.workbench-project-menu > summary').click()
}

function resolveWorkflowNodes(run) {
  const findNode = (stage, kind) => run.nodes.find((node) => node.stage === stage && node.kind === kind)
  const nodes = {
    clarifyAgent: findNode('clarify', 'agent'),
    clarifyGate: findNode('clarify', 'gate'),
    designAgent: findNode('design', 'agent'),
    designGate: findNode('design', 'gate'),
    build: findNode('build', 'task'),
    test: findNode('test', 'test'),
    pr: findNode('pr', 'pr'),
    accept: findNode('accept', 'acceptance'),
  }

  for (const [label, node] of Object.entries(nodes)) {
    if (!node) {
      throw new Error(`Electron smoke could not resolve ${label} node for Run ${run.id}`)
    }
  }

  return nodes
}

/**
 * Display names the desktop shows for stored template titles; mirrors `legacyNodeTitleLabels`
 * in apps/desktop/src/app/node-inspector-view-model.ts. Stored titles stay unchanged.
 */
const templateNodeDisplayTitles = {
  'Implement locally': '开发实现',
  'Run tests': '运行测试',
  'Prepare PR draft': '准备 PR 草稿',
  'Acceptance signoff': '业务验收',
}
async function selectWorkflowNode(page, testId, storedTitle) {
  const expectedTitle = templateNodeDisplayTitles[storedTitle] ?? storedTitle
  await chooseBoardView(page, '流程视图')
  const node = page.getByTestId(testId)
  const inspector = page.getByTestId('node-inspector')

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(node).toBeAttached()
    await node.dispatchEvent('click')

    try {
      await expect(node).toHaveAttribute('aria-pressed', 'true', { timeout: 2_000 })
      const decision = inspector.getByTestId('gate-decision-bar')
      if (await decision.count() && /^[BT]\d+$/u.test(await decision.getAttribute('data-row') ?? '')) await expect(decision).toBeVisible()
      else await expect(inspector).toContainText(expectedTitle, { timeout: 2_000 })
      return
    } catch (error) {
      if (attempt === 2) {
        throw error
      }
    }
  }
}

async function selectThemePreference(page, preference) {
  const appearance = await openSettingsSection(page, '外观')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await page.locator('html').getAttribute('data-theme-preference')) === preference) break
    await appearance.getByTestId('theme-toggle').click()
  }

  await expect(page.locator('html')).toHaveAttribute('data-theme-preference', preference)
  await clickPrimaryNav(page, '任务')
}

async function persistThemePreference(page, preference) {
  await selectThemePreference(page, preference)
  await page.evaluate(async (themePreference) => {
    await window.aiDevFlowDesktop.saveSettings({ themePreference })
  }, preference)
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        return (await window.aiDevFlowDesktop.loadState()).settings.themePreference
      }),
    )
    .toBe(preference)
}

async function runKnowledgeReviewViaDesktopApi(
  page,
  { runId, nodeId, projectId, runTitle, nodeTitle },
) {
  const persistedReview = await page.evaluate(async (input) => {
    const result = await window.aiDevFlowDesktop.runKnowledgeReview({
      runId: input.runId,
      nodeId: input.nodeId,
      projectId: input.projectId,
      requestedBy: 'renderer-spoofed-review-user',
      runtime: 'electron',
      providerId: input.providerId,
    })
    const reviews = await window.aiDevFlowDesktop.listAgentReviews({ runId: input.runId })
    const matched = reviews.find((review) => review.id === result.review.id)
    if (!matched) {
      throw new Error(`Gate Review was not persisted for ${input.nodeId}`)
    }
    const pairing = await window.aiDevFlowDesktop.loadDesktopPairing()
    const usage = result.state.agentTokenUsage.find((row) => row.id === result.tokenUsage.id)
    return {
      id: matched.id,
      nodeId: matched.nodeId,
      usage,
      trustedUserId: pairing?.userId,
    }
  }, { runId, nodeId, projectId, providerId: smokeReviewProviderId })

  expect(persistedReview.nodeId).toBe(nodeId)
  expect(persistedReview.trustedUserId).toBeTruthy()
  expect(persistedReview.trustedUserId).not.toBe('renderer-spoofed-review-user')
  expect(persistedReview.usage).toMatchObject({
    userId: persistedReview.trustedUserId,
    executorKind: 'direct-provider',
    providerId: smokeReviewProviderId,
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await showProjectRuns(page)
  await expect(page.locator('.task-center-list').getByText(runTitle, { exact: true })).toBeVisible({ timeout: 20_000 })
  await selectRunByTitle(page, runTitle)
  await clickPrimaryNav(page, '任务')
  // The result is read in the task, not on the Agents page (plan W2).
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
}

/**
 * The gate page layout in Electron itself (design §3.13, §11): with the 答疑 panel open the
 * mode follows the measured width; repeated with an injected 15 px classic scrollbar. Logs both widths.
 */
async function checkGateLayout(page) {
  const toggle = page.locator('button.discussion-toggle')
  const wasOpen = await toggle.getAttribute('aria-expanded') === 'true'
  if (!wasOpen) await toggle.click()
  await expect(page.locator('#workbench-discussion')).toBeVisible()
  const workspace = page.locator('.gate-workspace')
  const measure = async (label) => {
    let reading
    await expect.poll(async () => {
      reading = await page.evaluate(() => ({
        content: document.documentElement.clientWidth,
        width: document.querySelector('.gate-workspace')?.getBoundingClientRect().width ?? 0,
        layout: document.querySelector('.gate-workspace')?.getAttribute('data-layout'),
      }))
      return reading.layout === (reading.width >= 772 ? 'wide' : 'narrow')
    }, { timeout: 10_000 }).toBe(true)
    console.log(`Gate page layout (${label}): window content ${reading.content} px, .gate-workspace ${Math.round(reading.width * 100) / 100} px, ${reading.layout}.`)
    if (reading.content >= 1440) {
      expect(reading.width).toBeGreaterThanOrEqual(776)
      expect(reading.layout).toBe('wide')
    }
    return reading
  }
  await expect(workspace).toBeVisible()
  const native = await measure('default scrollbars')
  const style = await page.addStyleTag({ content: '::-webkit-scrollbar { width: 15px; height: 15px; } ::-webkit-scrollbar-thumb { background: rgba(0,0,0,.35); } ::-webkit-scrollbar-track { background: transparent; }' })
  const classic = await measure('injected 15 px scrollbars')
  await style.evaluate((element) => element.remove())
  if (!wasOpen) await toggle.click()
  return { native, classic }
}

/** Runs the design Gate Review from the decision bar and verifies the persisted, trusted record (W2, design §3.21). */
async function runKnowledgeReviewInTask(page, { runId, nodeId, nodeTitle }) {
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
  const bar = page.getByTestId('node-inspector').getByTestId('gate-decision-bar')
  await expect(bar).toContainText('方案 v1 · 你的决定', { timeout: 20_000 })
  const runReview = page.getByTestId('gate-decision-bar').getByRole('button', { name: '审查方案 v1', exact: true })
  await expect(runReview).toBeEnabled({ timeout: 20_000 })
  await runReview.click()
  await expect(page.getByTestId('toast')).toContainText('门禁审查已完成', { timeout: 30_000 })
  await expect(page.getByTestId('settings-view')).toHaveCount(0)
  await expect(page.getByTestId('node-inspector')).toContainText(templateNodeDisplayTitles[nodeTitle] ?? nodeTitle)
  const persisted = await page.evaluate(async (input) => {
    const reviews = await window.aiDevFlowDesktop.listAgentReviews({ runId: input.runId })
    const pairing = await window.aiDevFlowDesktop.loadDesktopPairing()
    const state = await window.aiDevFlowDesktop.loadState()
    const review = reviews.find((candidate) => candidate.nodeId === input.nodeId)
    const usage = review ? state.agentTokenUsage.find((row) => row.runId === input.runId && row.nodeId === input.nodeId) : undefined
    return { reviewCount: reviews.filter((candidate) => candidate.nodeId === input.nodeId).length, usageUserId: usage?.userId, trustedUserId: pairing?.userId }
  }, { runId, nodeId })
  expect(persisted.reviewCount).toBe(1)
  expect(persisted.trustedUserId).toBeTruthy()
  expect(persisted.usageUserId).toBe(persisted.trustedUserId)
}

async function runCodingAgentViaDesktopApi(
  page,
  { runId, nodeId, projectId, runTitle, nodeTitle },
) {
  const codingRun = await page.evaluate(async (input) => {
    const result = await window.aiDevFlowDesktop.runCodingAgent({
      runId: input.runId,
      nodeId: input.nodeId,
      projectId: input.projectId,
      requestedBy: 'renderer-spoofed-coding-user',
      userInstruction: 'Electron smoke should archive a fake implementation diff.',
    })
    if (result.codingRun.nodeId !== input.nodeId) {
      throw new Error(`Coding run started for unexpected node: ${result.codingRun.nodeId}`)
    }
    return {
      id: result.codingRun.id,
      status: result.codingRun.status,
      requestedBy: result.codingRun.requestedBy,
      permissionRequestId: result.state.codingPermissionRequests.find(
        (request) => request.codingRunId === result.codingRun.id && request.status === 'pending',
      )?.id,
    }
  }, { runId, nodeId, projectId })

  expect(codingRun.status).toBe('waiting_permission')
  expect(typeof codingRun.permissionRequestId).toBe('string')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await showProjectRuns(page)
  await expect(page.locator('.task-center-list').getByText(runTitle, { exact: true })).toBeVisible({ timeout: 20_000 })
  await selectRunByTitle(page, runTitle)
  await clickPrimaryNav(page, '任务')
  // The permission request is handled in the task (plan W3).
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
  return codingRun
}

async function startRetryAttemptViaDesktopApi(
  page,
  { runId, nodeId, projectId, runTitle, nodeTitle },
) {
  const candidateId = `remediation-candidate-${runId}-${nodeId}-1`
  const retryAttempt = await page.evaluate(async (input) => {
    const result = await window.aiDevFlowDesktop.startRetryAttempt({
      runId: input.runId,
      nodeId: input.nodeId,
      projectId: input.projectId,
      requestedBy: 'u-erich',
      candidateIds: [input.candidateId],
      userInstruction: 'Electron smoke should retry coding from the remediation candidate.',
    })
    if (!result.retryAttempt.candidateIds.includes(input.candidateId)) {
      throw new Error(`Retry attempt did not include candidate ${input.candidateId}`)
    }
    return {
      id: result.retryAttempt.id,
      status: result.retryAttempt.status,
      codingRunId: result.retryAttempt.codingRunId,
    }
  }, { runId, nodeId, projectId, candidateId })

  expect(retryAttempt.status).toBe('started')
  expect(typeof retryAttempt.codingRunId).toBe('string')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await showProjectRuns(page)
  await expect(page.locator('.task-center-list').getByText(runTitle, { exact: true })).toBeVisible({ timeout: 20_000 })
  await selectRunByTitle(page, runTitle)
  await clickPrimaryNav(page, '任务')
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
}

/** Confirms the exact saved result without executing the command a second time. */
async function runProjectTestsInTask(page, { runId, nodeId, nodeTitle }) {
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
  const inspector = page.getByTestId('node-inspector'), bar = inspector.getByTestId('gate-decision-bar')
  const confirm = bar.getByRole('button', { name: '确认测试证据，进入 PR 交付', exact: true })
  await expect(bar).toContainText('第 1 次测试报告 · 你的决定')
  await expect(confirm).toBeEnabled({ timeout: 20_000 })
  const before = await page.evaluate(async runId => {
    const state = await window.aiDevFlowDesktop.loadState()
    const evidence = state.testEvidence.filter(e => e.runId === runId && e.status === 'passed').at(-1)
    const workspace = state.managedCodingWorkspaces.find(w => w.id === evidence?.sourceTree?.workspaceId)
    return { evidence, count: state.testEvidence.length, testedTreePath: workspace?.worktreePath }
  }, runId)
  // The legacy fake executor runs its marker check; the Native v2 smoke covers the saved npm test command.
  expect(before.evidence?.command).toContain('Fake coding marker verified')
  expect(before.evidence?.sourceTree?.digest).toMatch(/^[0-9a-f]{64}$/)
  expect(before.testedTreePath).toBeTruthy()
  const probe = path.join(before.testedTreePath, 'devflow-freshness-probe.txt')
  await writeFile(probe, 'changed after the test\n')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(bar).toContainText('测试证据已过期', { timeout: 20_000 })
  await expect(confirm).toBeDisabled()
  await rm(probe)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(confirm).toBeEnabled({ timeout: 20_000 })
  await confirm.click()
  await expect.poll(async () => page.evaluate(async ({ runId, nodeId }) => (await window.aiDevFlowDesktop.loadState()).runs.find(r => r.id === runId)?.nodes.find(n => n.id === nodeId)?.status, { runId, nodeId })).toBe('success')
  const execution = await page.evaluate(async ({ runId, nodeId }) => {
    const state = await window.aiDevFlowDesktop.loadState()
    return { evidence: state.testEvidence.filter(e => e.runId === runId && e.nodeId === nodeId).at(-1), count: state.testEvidence.length, run: state.runs.find(r => r.id === runId) }
  }, { runId, nodeId })
  expect(execution.count).toBe(before.count + 1)
  expect(execution.evidence.reusedFrom.evidenceId).toBe(before.evidence.id)
  expect(execution.evidence.command).toBe(before.evidence.command)
  expect(execution.evidence.sourceTree.digest).toBe(before.evidence.sourceTree.digest)
  await selectWorkflowNode(page, `flow-node-${nodeId}`, nodeTitle)
  await expect(bar).toContainText('测试证据已确认')
  await expect(bar.getByRole('button', { name: /确认测试证据/ })).toHaveCount(0)
  await expect(page.getByTestId('settings-view')).toHaveCount(0)
  return { ...execution, testedTreePath: before.testedTreePath }
}

async function prepareOpenCodeWorkflowAtBuild(page, { projectId, creatorId }) {
  const prepared = await page.evaluate(async (input) => {
    const run = await window.aiDevFlowDesktop.createRun({
      title: 'Controlled OpenCode Main lifecycle',
      request: 'Change both source modules in the managed worktree and verify the canonical test.',
      projectId: input.projectId,
      creatorId: input.creatorId,
      branchName: 'devflow/controlled-opencode-main',
    })
    const findNode = (stage, kind) => {
      const node = run.nodes.find((candidate) => candidate.stage === stage && candidate.kind === kind)
      if (!node) throw new Error(`Controlled OpenCode workflow omitted ${stage}/${kind}`)
      return node
    }
    const nodes = {
      clarifyAgent: findNode('clarify', 'agent'),
      clarifyGate: findNode('clarify', 'gate'),
      designAgent: findNode('design', 'agent'),
      designGate: findNode('design', 'gate'),
      build: findNode('build', 'task'),
      test: findNode('test', 'test'),
    }

    const clarified = await window.aiDevFlowDesktop.completeWorkflowAgentNode({
      runId: run.id,
      nodeId: nodes.clarifyAgent.id,
      userId: input.creatorId,
      userName: 'Electron Smoke Owner',
      providerId: input.reviewProviderId,
    })
    await window.aiDevFlowDesktop.runKnowledgeReview({
      runId: run.id,
      nodeId: nodes.clarifyGate.id,
      projectId: input.projectId,
      requestedBy: input.creatorId,
      runtime: 'electron',
      providerId: input.reviewProviderId,
    })
    const clarificationRevision = clarified.artifact.clarificationRevision
    if (!clarificationRevision) throw new Error('Controlled OpenCode clarification revision is missing')
    const afterClarify = await window.aiDevFlowDesktop.approveGate({
      runId: run.id,
      nodeId: nodes.clarifyGate.id,
      expectedClarificationRevision: {
        artifactId: clarified.artifact.id,
        revision: clarificationRevision.revision,
        revisionDigest: clarificationRevision.revisionDigest,
      },
    })
    if (afterClarify.run.currentNodeId !== nodes.designAgent.id) {
      throw new Error('Controlled OpenCode workflow did not advance to design')
    }

    await window.aiDevFlowDesktop.completeWorkflowAgentNode({
      runId: run.id,
      nodeId: nodes.designAgent.id,
      userId: input.creatorId,
      userName: 'Electron Smoke Owner',
      providerId: input.reviewProviderId,
    })
    await window.aiDevFlowDesktop.runKnowledgeReview({
      runId: run.id,
      nodeId: nodes.designGate.id,
      projectId: input.projectId,
      requestedBy: input.creatorId,
      runtime: 'electron',
      providerId: input.reviewProviderId,
    })
    const afterDesign = await window.aiDevFlowDesktop.approveGate({
      runId: run.id,
      nodeId: nodes.designGate.id,
      expectedDesignRevision: (await (async () => {
      const state = await window.aiDevFlowDesktop.loadState()
      const gate = state.runs.find((candidate) => candidate.id === run.id)?.nodes.find((candidate) => candidate.id === nodes.designGate.id)
      const design = state.artifacts.find((artifact) => artifact.runId === run.id && artifact.kind === 'design' && gate?.artifactIds.includes(artifact.id))
      if (!design) throw new Error('The design linked to the design Gate is missing')
      // Same digest as createDesignRevisionDigest in packages/shared (plan S4, Z1).
      const bytes = new TextEncoder().encode(JSON.stringify({ title: design.title, summary: design.summary, content: design.content }))
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      return { artifactId: design.id, updatedAt: design.updatedAt, contentDigest: digest }
    })()),
    })
    return {
      run: afterDesign.run,
      nodes: Object.fromEntries(Object.entries(nodes).map(([key, node]) => [key, node.id])),
    }
  }, {
    projectId,
    creatorId,
    reviewProviderId: smokeReviewProviderId,
  })

  expect(prepared.run.currentNodeId).toBe(prepared.nodes.build)
  expect(prepared.run.status).toBe('building')
  return prepared
}

let vite
let api
let web

try {
  await assertSmokePortsAvailable()

  await mkdir(repoDir, { recursive: true })
  await writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'electron-smoke-fixture',
      version: '1.0.0',
      scripts: {
        test: 'node test.js',
      },
    }),
  )
  await writeFile(
    path.join(repoDir, 'package-lock.json'),
    JSON.stringify({
      name: 'electron-smoke-fixture',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': {
          name: 'electron-smoke-fixture',
          version: '1.0.0',
        },
      },
    }),
  )
  await mkdir(path.join(repoDir, 'src'))
  await writeFile(path.join(repoDir, 'src/message.ts'), 'export const message = "old"\n')
  await writeFile(path.join(repoDir, 'src/value.ts'), 'export const value = 1\n')
  await writeFile(
    path.join(repoDir, 'test.js'),
    [
      "const { readFileSync } = require('node:fs')",
      "const message = readFileSync('src/message.ts', 'utf8')",
      "const value = readFileSync('src/value.ts', 'utf8')",
      "const baseline = message === 'export const message = \"old\"\\n' && value === 'export const value = 1\\n'",
      "const changed = message === 'export const message = \"new\"\\n' && value === 'export const value = 2\\n'",
      "if (!baseline && !changed) process.exit(1)",
      "console.log(changed ? 'controlled OpenCode canonical test passed' : 'smoke passed')",
      '',
    ].join('\n'),
  )
  await writeFile(
    controlledOpencodePath,
    [
      '#!/usr/bin/env node',
      "const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')",
      "const { createServer } = require('node:http')",
      "const { join } = require('node:path')",
      "const args = process.argv.slice(2)",
      `const eventLogPath = ${JSON.stringify(controlledOpencodeLogPath)}`,
      "const record = (event) => appendFileSync(eventLogPath, JSON.stringify(event) + '\\n')",
      "const sendJson = (response, value, statusCode = 200) => {",
      "  const body = JSON.stringify(value)",
      "  response.writeHead(statusCode, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })",
      "  response.end(body)",
      "}",
      "const readJson = (request) => new Promise((resolve, reject) => {",
      "  const chunks = []",
      "  request.on('data', (chunk) => chunks.push(chunk))",
      "  request.on('end', () => {",
      "    try {",
      "      const body = Buffer.concat(chunks).toString('utf8')",
      "      resolve(body ? JSON.parse(body) : {})",
      "    } catch (error) { reject(error) }",
      "  })",
      "  request.on('error', reject)",
      "})",
      "if (args.length === 1 && args[0] === '--version') console.log('1.18.15')",
      "else if (args.join(' ') === 'auth list --pure') console.log('\\u250c  Credentials /controlled/auth.json\\n\\u2502\\n\\u25cf  OpenAI api\\n\\u2502\\n\\u2514  1 credential')",
      "else if (args.join(' ') === 'models openai --pure') console.log('openai/gpt-4.1-mini')",
      "else if (args[0] === 'serve') {",
      "  const hostname = args[args.indexOf('--hostname') + 1]",
      "  const port = Number(args[args.indexOf('--port') + 1])",
      "  if (!hostname || !Number.isSafeInteger(port) || port <= 0) {",
      "    console.error('controlled opencode received invalid serve arguments')",
      "    process.exit(64)",
      "  }",
      "  const sessionId = 'controlled-main-session'",
      "  let session",
      "  const password = process.env.OPENCODE_SERVER_PASSWORD",
      "  if (!password || process.env.OPENCODE_SERVER_USERNAME !== 'opencode') process.exit(64)",
      "  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')",
      "  const server = createServer(async (request, response) => {",
      "    try {",
      "      if (request.headers.authorization !== auth) return sendJson(response, { error: 'unauthorized' }, 401)",
      "      const url = new URL(request.url || '/', `http://${hostname}:${port}`)",
      "      const directory = url.searchParams.get('directory')",
      "      if (request.method === 'GET' && url.pathname === '/question') return sendJson(response, [])",
      "      if (request.method === 'GET' && url.pathname === '/permission') return sendJson(response, [])",
      "      if (request.method === 'POST' && url.pathname === '/session') {",
      "        const body = await readJson(request)",
      "        if (!directory) return sendJson(response, { error: 'directory_required' }, 400)",
      "        session = { ...body, id: sessionId, directory }",
      "        return sendJson(response, session)",
      "      }",
      "      if (request.method === 'GET' && url.pathname === `/session/${sessionId}`) return sendJson(response, session)",
      "      if (request.method === 'GET' && url.pathname === `/session/${sessionId}/children`) return sendJson(response, [])",
      "      if (request.method === 'PATCH' && url.pathname === `/session/${sessionId}`) { session.metadata = (await readJson(request)).metadata; return sendJson(response, session) }",
      "      if (request.method === 'POST' && url.pathname === `/session/${sessionId}/message`) {",
      "        await readJson(request)",
      "        if (!directory) return sendJson(response, { error: 'directory_required' }, 400)",
      "        mkdirSync(join(directory, 'src'), { recursive: true })",
      "        writeFileSync(join(directory, 'src/message.ts'), 'export const message = \"new\"\\n')",
      "        writeFileSync(join(directory, 'src/value.ts'), 'export const value = 2\\n')",
      "        record({ event: 'message', directory, changedPaths: ['src/message.ts', 'src/value.ts'] })",
      "        return sendJson(response, { info: {}, parts: [] })",
      "      }",
      "      if (request.method === 'GET' && url.pathname === `/session/${sessionId}/message`) return sendJson(response, [])",
      "      if (request.method === 'GET' && url.pathname === '/session/status') return sendJson(response, { [sessionId]: { type: 'idle' } })",
      "      if (request.method === 'GET' && url.pathname === `/session/${sessionId}/diff`) {",
      "        return sendJson(response, [{ file: 'src/message.ts', patch: 'diff --git a/src/message.ts b/src/message.ts\\n+untrusted OpenCode summary\\n' }])",
      "      }",
      "      if (request.method === 'POST' && url.pathname === `/session/${sessionId}/abort`) return sendJson(response, true)",
      "      return sendJson(response, { error: 'not_found' }, 404)",
      "    } catch (error) {",
      "      record({ event: 'request_error', name: error instanceof Error ? error.name : 'UnknownError' })",
      "      return sendJson(response, { error: 'controlled_request_failed' }, 500)",
      "    }",
      "  })",
      "  server.listen(port, hostname, () => record({ event: 'serve', hostname, port }))",
      "  const shutdown = () => {",
      "    server.closeAllConnections?.()",
      "    server.close(() => process.exit(0))",
      "  }",
      "  process.on('SIGTERM', shutdown)",
      "  process.on('SIGINT', shutdown)",
      "}",
      "else { console.error('controlled opencode received an unexpected command'); process.exitCode = 64 }",
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  await run('git', ['init'], { cwd: repoDir })
  await run('git', ['config', 'user.email', 'devflow@example.com'], { cwd: repoDir })
  await run('git', ['config', 'user.name', 'DevFlow Smoke'], { cwd: repoDir })
  await run('git', ['add', '.'], { cwd: repoDir })
  await run('git', ['commit', '-m', 'fixture'], { cwd: repoDir })

  await run(corepack, ['pnpm', '--filter', '@ai-devflow/desktop', 'build'])

  api = spawnQuiet(corepack, ['pnpm', '--filter', '@ai-devflow/api', 'dev'], {
    DEVFLOW_ENABLE_DEMO_DATA: 'true',
    DEV_AUTH_ENABLED: 'true',
    DEVFLOW_SESSION_SECRET: sessionSecret,
    PORT: String(apiPort),
  })
  web = spawnQuiet(
    corepack,
    [
      'pnpm',
      '--filter',
      '@ai-devflow/web',
      'exec',
      'next',
      'dev',
      nextBuild.directory,
      '-H',
      '127.0.0.1',
      '-p',
      String(webPort),
    ],
    {
      DEVFLOW_ENABLE_DEMO_DATA: 'true',
      DEVFLOW_API_BASE_URL: apiServerUrl,
      NEXT_PUBLIC_DEVFLOW_API_URL: apiServerUrl,
      ...nextBuild.env,
    },
  )
  vite = spawnQuiet(corepack, [
    'pnpm',
    '--filter',
    '@ai-devflow/desktop',
    'exec',
    'vite',
    '--host',
    '127.0.0.1',
    '--port',
    String(desktopPort),
    '--strictPort',
  ])
  await Promise.all([
    waitForServer(`${apiServerUrl}/health`),
    waitForServer(webServerUrl),
    waitForServer(devServerUrl),
  ])
  await saveRecommendedEnforcementPolicy()
  const pairingCode = await createSmokePairingCode()

  const first = await launchApp()
  await persistThemePreference(first.page, 'dark')
  await first.app.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [selectedPath],
    })
  }, repoDir)

  const security = await first.page.evaluate(() => ({
    hasApi: typeof window.aiDevFlowDesktop === 'object',
    hasRequire: typeof window.require !== 'undefined',
    hasProcess: typeof window.process !== 'undefined',
  }))
  expect(security).toEqual({ hasApi: true, hasRequire: false, hasProcess: false })
  const providerCatalog = await first.page.evaluate(async () => {
    return window.aiDevFlowDesktop.listAgentProviders()
  })
  expect(providerCatalog).toEqual([
    expect.objectContaining({
      id: smokeReviewProviderId,
      kind: 'fake',
      model: 'fake',
    }),
  ])
  // The data source badge is part of 设置／高级 (plan Y2).
  await expect((await openSettingsSection(first.page, '高级')).getByTestId('runtime-source-badge')).toContainText('本地暂无任务')
  await clickPrimaryNav(first.page, '任务')
  await expect(first.page.getByRole('region', { name: '任务中心', exact: true })).toContainText('当前项目还没有任务。')

  await setTopbarProjectMenuOpen(first.page, true)
  await first.page.getByRole('button', { name: /选择本地仓库/ }).click()
  await expect(first.page.locator('.local-project-panel').getByText('electron-smoke-fixture')).toBeVisible()
  await setTopbarProjectMenuOpen(first.page, false)
  const localProjectId = await first.page.evaluate(async (repoPath) => {
    const state = await window.aiDevFlowDesktop.loadState()
    const project = state.projects.find((candidate) => candidate.path === repoPath)
    if (!project) {
      throw new Error(`Local project not found for smoke repo: ${repoPath}`)
    }
    return project.id
  }, repoDir)
  await first.page.evaluate(async (projectId) => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await window.aiDevFlowDesktop.unwatchProjectGitStatus({ projectId })
      await window.aiDevFlowDesktop.watchProjectGitStatus({ projectId })
    }
  }, localProjectId)
  await first.page.evaluate(async ({ code, projectId }) => {
    await window.aiDevFlowDesktop.pairDesktop({
      code,
      localProjectId: projectId,
    })
  }, { code: pairingCode, projectId: localProjectId })
  const trustedPairingUserId = await first.page.evaluate(async () => {
    const pairing = await window.aiDevFlowDesktop.loadDesktopPairing()
    if (!pairing) throw new Error('Electron smoke pairing was not persisted')
    return pairing.userId
  })
  expect(trustedPairingUserId).not.toBe('renderer-spoofed-coding-user')
  const costRecovery = await first.page.evaluate(async (projectId) => {
    const before = await window.aiDevFlowDesktop.getModelCostRecovery({ projectId })
    const after = await window.aiDevFlowDesktop.retryModelCostSettlements({ projectId })
    let wrongScopeRejected = false
    try { await window.aiDevFlowDesktop.retryModelCostSettlements({ projectId: 'unpaired-cost-project' }) }
    catch { wrongScopeRejected = true }
    return { teamProjectId: before.overview.projectId, beforeCount: before.overview.records.length,
      afterCount: after.overview.records.length, local: after.local, wrongScopeRejected }
  }, localProjectId)
  expect(costRecovery.teamProjectId).toBe('p-payments')
  expect(costRecovery.afterCount).toBe(costRecovery.beforeCount)
  expect(costRecovery.local).toEqual([])
  expect(costRecovery.wrongScopeRejected).toBe(true)
  await first.page.evaluate(async (projectId) => {
    await window.aiDevFlowDesktop.saveCodingRuntimeBudgetPolicy({
      projectId,
      enabled: true,
      monthlyLimitUsd: 0.20,
      warningThresholdUsd: 0.10,
    })
  }, localProjectId)

  // The test command is edited in 设置／本地项目 (plan Y4).
  const projectSettings = await openSettingsSection(first.page, '本地项目')
  await expect(projectSettings.getByLabel('测试命令')).toHaveValue('npm test')
  const environment = projectSettings.getByRole('region', { name: '测试环境预览' })
  await expect(environment).toContainText('本机可信执行')
  await expect(environment).toContainText('当前提交未配置验收计划')
  const refreshEnvironment = environment.getByRole('button', { name: '刷新测试环境' })
  const previewProfile = path.join(userDataDir, 'native-coding-profile.json')
  const previewPlan = path.join(repoDir, '.devflow', 'acceptance.json')
  const previewImage = process.env.DEVFLOW_ACCEPTANCE_IMAGE
  // The temporary fixture is never a source of execution authority. Inspect the
  // image if requested and show that an uncommitted plan is not in the Git base.
  await mkdir(path.dirname(previewPlan), { recursive: true })
  await writeFile(previewPlan, '{}', { flag: 'wx' })
  if (previewImage) await writeFile(previewProfile, JSON.stringify({ version:1, testExecution:'container',
    container:{ kind:'container', network:'none', image:previewImage } }), { flag:'wx', mode:0o600 })
  try {
    await refreshEnvironment.click()
    await expect(environment).toContainText('发现尚未提交的 .devflow/acceptance.json')
    if (previewImage) await expect(environment).toContainText('已找到本地镜像')
    await environment.screenshot({ path: path.join(rootDir, 'out', 'electron-smoke', 'test-environment.png') })
  } finally {
    await rm(previewPlan)
    if (previewImage) await rm(previewProfile)
  }
  await refreshEnvironment.click()
  await expect(environment).toContainText('本机可信执行')
  await expect(environment).toContainText('当前提交未配置验收计划')
  await expect(projectSettings.getByText(/safe/i)).toBeVisible()

  await clickPrimaryNav(first.page, '知识')
  await expect(first.page.getByTestId('knowledge-view')).toContainText('知识治理')
  // K4: the knowledge directory and its checks come from the real main-process index.
  await expect(first.page.getByTestId('knowledge-directory')).toContainText('docs/knowledge')
  // The fixture repository has no knowledge documents yet.
  await expect(first.page.getByTestId('knowledge-directory-empty')).toContainText('知识目录中还没有文档')
  await expect(first.page.getByTestId('knowledge-stage-budget')).toHaveCount(0)
  await expect(first.page.getByTestId('knowledge-checks')).toContainText('不会阻断任何步骤或 Gate')
  await first.page.getByLabel('搜索当前项目').fill('api')
  await expect(first.page.getByTestId('knowledge-view')).toContainText('没有匹配的知识文档')
  await expect(first.page.getByTestId('knowledge-view')).toContainText('没有匹配的知识节点')
  await expect(first.page.getByTestId('search-results')).toContainText('没有匹配结果')
  await first.page.getByLabel('搜索当前项目').fill('')
  await clickPrimaryNav(first.page, '任务')

  await persistThemePreference(first.page, 'light')
  await persistThemePreference(first.page, 'dark')

  // Skills and MCP are 设置／扩展能力 (plan Y2).
  await openSettingsSection(first.page, '扩展能力')
  await expect(first.page.getByTestId('mcp-view')).toContainText('本机工具连接器')
  const firstDisableMcpButton = first.page.getByRole('button', { name: /^停用 / }).first()
  if ((await firstDisableMcpButton.count()) > 0) {
    await firstDisableMcpButton.click()
    await expect(first.page.getByRole('button', { name: /^启用 / }).first()).toBeVisible()
  } else {
    await expect(first.page.getByTestId('mcp-view')).toContainText('未加载本地 MCP 连接器')
  }

  await clickPrimaryNav(first.page, '任务')
  await first.page.getByRole('button', { name: '新建任务', exact: true }).click()
  const createRunDialog = first.page.getByRole('dialog', { name: '新建任务', exact: true })
  await createRunDialog.getByLabel('标题').fill('重构 GitHub webhook 重试策略')
  await createRunDialog.getByLabel('一句话需求').fill('请先澄清 webhook retry 的失败边界，再设计实现方案。')
  await createRunDialog.getByRole('button', { name: '创建任务', exact: true }).click()
  // D2: the dialog closes only after the task is persisted, and no model has been called yet.
  await expect(createRunDialog).toBeHidden({ timeout: 20_000 })
  await expect(first.page.getByTestId('toast')).toContainText('任务已创建，尚未调用模型')
  await showProjectRuns(first.page)
  await expect(first.page.locator('.task-center-list').getByText('重构 GitHub webhook 重试策略')).toBeVisible()
  await selectRunByTitle(first.page, '重构 GitHub webhook 重试策略')
  await clickPrimaryNav(first.page, '团队')
  await first.page.getByTestId('team-overview').getByRole('button', { name: '更新团队数据', exact: true }).click()
  await expect(first.page.getByTestId('team-sync-feedback')).toContainText('团队数据已更新 · 策略 v1', { timeout: 20_000 })
  await expect(first.page.getByTestId('team-overview')).toBeVisible()
  // Team connection, team data and uploads are separate facts in one popover (plan §6.5).
  const teamConnectionTrigger = first.page.getByRole('button', { name: /^团队连接：/ })
  await expect(teamConnectionTrigger).not.toContainText('同步失败')
  await teamConnectionTrigger.click()
  const teamConnection = first.page.getByRole('dialog', { name: '团队连接', exact: true })
  await expect(teamConnection).toContainText('已连接到')
  await expect(teamConnection).toContainText('最近成功读取：')
  await expect(teamConnection.getByRole('button', { name: '更新团队数据', exact: true })).toBeEnabled()
  await first.page.keyboard.press('Escape')
  await expect(teamConnection).toBeHidden()
  await clickPrimaryNav(first.page, '任务')
  await showProjectRuns(first.page)
  await expect(first.page.locator('.task-center-list').getByText('重构 GitHub webhook 重试策略')).toBeVisible()
  await setTopbarProjectMenuOpen(first.page, true)
  await expect(first.page.getByTestId('project-overview')).toContainText('本地')
  await setTopbarProjectMenuOpen(first.page, false)
  await expect((await openSettingsSection(first.page, '高级')).getByTestId('runtime-source-badge')).toContainText('团队数据与本地数据')
  await clickPrimaryNav(first.page, '任务')
  await selectRunByTitle(first.page, '重构 GitHub webhook 重试策略')

  let localRun = await first.page.evaluate(async () => {
    const state = await window.aiDevFlowDesktop.loadState()
    const localRuns = state.runs
      .filter((run) => run.title === '重构 GitHub webhook 重试策略')
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    return localRuns[0]
  })
  expect(localRun?.id, 'Electron smoke local Run was not persisted before Gate approval.').toBeTruthy()
  const localNodes = resolveWorkflowNodes(localRun)
  expect(localRun.currentNodeId).toBe(localNodes.clarifyAgent.id)

  const completedClarify = await first.page.evaluate(async ({ runId, nodeId, providerId }) => {
    const result = await window.aiDevFlowDesktop.completeWorkflowAgentNode({
      runId,
      nodeId,
      userId: 'u-erich',
      userName: 'Erich',
      providerId,
    })
    const state = await window.aiDevFlowDesktop.loadState()
    return {
      run: result.run,
      artifact: result.artifact,
      event: result.event,
      persistedArtifact: state.artifacts.find((artifact) => artifact.id === result.artifact.id),
    }
  }, { runId: localRun.id, nodeId: localNodes.clarifyAgent.id, providerId: smokeReviewProviderId })
  expect(completedClarify.run.currentNodeId).toBe(localNodes.clarifyGate.id)
  expect(completedClarify.artifact.kind).toBe('clarification')
  expect(completedClarify.artifact.content).toContain('Acceptance Criteria')
  expect(completedClarify.artifact.clarificationRevision).toBeTruthy()
  expect(completedClarify.event.kind).toBe('thinking')
  expect(completedClarify.persistedArtifact?.id).toBe(completedClarify.artifact.id)
  localRun = completedClarify.run

  await runKnowledgeReviewViaDesktopApi(first.page, {
    runId: localRun.id,
    nodeId: localNodes.clarifyGate.id,
    projectId: localProjectId,
    runTitle: '重构 GitHub webhook 重试策略',
    nodeTitle: localNodes.clarifyGate.title,
  })
  await expect(first.page.getByTestId('node-inspector')).toContainText('基于知识的门禁审查已生成审查意见')
  // Review evidence is read in the Gate's 执行记录 (plan Y3); settings has no execution entry (W5).
  await first.page.getByTestId('node-inspector').getByRole('tab', { name: '执行记录', exact: true }).click()
  const clarifyEvidence = first.page.getByTestId('agent-evidence-groups')
  await clarifyEvidence.locator(':scope > summary').click()
  await expect(clarifyEvidence).toContainText('门禁审查记录')
  await expect(clarifyEvidence).toContainText('Gate Review ready')
  await expect(clarifyEvidence).toContainText('Reviewed 1 complete subject Artifact')
  await expect(clarifyEvidence).toContainText('provider_reported')
  const clarifyModels = await openSettingsSection(first.page, '模型与执行方式')
  await expect(clarifyModels.getByRole('button', { name: /^(运行门禁审查|审查当前.+|重新审查|停止门禁审查)$/ })).toHaveCount(0)
  await clickPrimaryNav(first.page, '任务')
  await expect(first.page.getByTestId('settings-view')).toHaveCount(0)
  await selectWorkflowNode(first.page, `flow-node-${localNodes.clarifyGate.id}`, localNodes.clarifyGate.title)
  await expect(first.page.getByTestId('node-inspector')).toContainText('基于知识的门禁审查已生成审查意见')
  // The clarify Gate is the requirement decision page (UX batch 1, design §3.2).
  await expect(first.page.getByTestId('gate-decision-bar')).toContainText('需求 v1 · 你的决定', { timeout: 20_000 })
  await checkGateLayout(first.page)
  const clarifyGateDecision = await first.page.evaluate(async ({ runId, nodeId, projectId }) => {
    return window.aiDevFlowDesktop.evaluateGateEnforcement({
      runId,
      nodeId,
      projectId,
    })
  }, { runId: localRun.id, nodeId: localNodes.clarifyGate.id, projectId: localProjectId })
  expect(clarifyGateDecision.blocksApproval).toBe(false)

  const approvedClarify = await first.page.evaluate(async ({ runId, nodeId, expectedClarificationRevision }) => {
    return window.aiDevFlowDesktop.approveGate({
      runId,
      nodeId,
      expectedClarificationRevision,
    })
  }, {
    runId: localRun.id,
    nodeId: localNodes.clarifyGate.id,
    expectedClarificationRevision: {
      artifactId: completedClarify.artifact.id,
      revision: completedClarify.artifact.clarificationRevision.revision,
      revisionDigest: completedClarify.artifact.clarificationRevision.revisionDigest,
    },
  })
  expect(approvedClarify.event.kind).toBe('approval')
  expect(approvedClarify.run.currentNodeId).toBe(localNodes.designAgent.id)
  localRun = approvedClarify.run

  const completedDesign = await first.page.evaluate(async ({ runId, nodeId, providerId }) => {
    return window.aiDevFlowDesktop.completeWorkflowAgentNode({
      runId,
      nodeId,
      userId: 'u-erich',
      userName: 'Erich',
      providerId,
    })
  }, { runId: localRun.id, nodeId: localNodes.designAgent.id, providerId: smokeReviewProviderId })
  expect(completedDesign.run.currentNodeId).toBe(localNodes.designGate.id)
  expect(completedDesign.artifact.kind).toBe('design')
  expect(completedDesign.event.kind).toBe('thinking')
  localRun = completedDesign.run

  // The design Gate Review runs from the task status row, through the real renderer (plan W2).
  await first.page.reload({ waitUntil: 'domcontentloaded' })
  await showProjectRuns(first.page)
  await selectRunByTitle(first.page, '重构 GitHub webhook 重试策略')
  await runKnowledgeReviewInTask(first.page, {
    runId: localRun.id,
    nodeId: localNodes.designGate.id,
    nodeTitle: localNodes.designGate.title,
  })
  await expect(first.page.getByTestId('node-inspector')).toContainText('基于知识的门禁审查已生成审查意见')
  const designGateDecision = await first.page.evaluate(async ({ runId, nodeId, projectId }) => {
    return window.aiDevFlowDesktop.evaluateGateEnforcement({
      runId,
      nodeId,
      projectId,
    })
  }, { runId: localRun.id, nodeId: localNodes.designGate.id, projectId: localProjectId })
  expect(designGateDecision.blocksApproval).toBe(false)

  const legacyOverridePayloadError = await first.page.evaluate(async ({ runId, nodeId, projectId }) => {
    try {
      await window.aiDevFlowDesktop.saveGateOverride({
        runId,
        nodeId,
        reason: 'Legacy renderer trust fields must be rejected.',
        projectId,
        userId: 'spoofed-owner',
        role: 'owner',
        blockedReasonIds: [],
        policyVersion: 999,
        provisional: false,
      })
      return ''
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }, { runId: localRun.id, nodeId: localNodes.designGate.id, projectId: localProjectId })
  expect(legacyOverridePayloadError).toMatch(/unexpected field/i)

  // The real Main process rejects a design approval without the version on screen, or with a
  // stale one, and leaves the Run unchanged (plan S4, Z2).
  const rejectedDesign = await first.page.evaluate(async ({ runId, nodeId }) => {
    const expected = (await (async () => {
      const state = await window.aiDevFlowDesktop.loadState()
      const gate = state.runs.find((candidate) => candidate.id === runId)?.nodes.find((candidate) => candidate.id === nodeId)
      const design = state.artifacts.find((artifact) => artifact.runId === runId && artifact.kind === 'design' && gate?.artifactIds.includes(artifact.id))
      if (!design) throw new Error('The design linked to the design Gate is missing')
      // Same digest as createDesignRevisionDigest in packages/shared (plan S4, Z1).
      const bytes = new TextEncoder().encode(JSON.stringify({ title: design.title, summary: design.summary, content: design.content }))
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      return { artifactId: design.id, updatedAt: design.updatedAt, contentDigest: digest }
    })())
    const attempt = async (input) => {
      try {
        await window.aiDevFlowDesktop.approveGate(input)
        return 'applied'
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    const missing = await attempt({ runId, nodeId })
    const stale = await attempt({ runId, nodeId, expectedDesignRevision: { ...expected, contentDigest: '0'.repeat(64) } })
    const run = (await window.aiDevFlowDesktop.loadState()).runs.find((candidate) => candidate.id === runId)
    return { missing, stale, currentNodeId: run?.currentNodeId, gateStatus: run?.nodes.find((node) => node.id === nodeId)?.status }
  }, { runId: localRun.id, nodeId: localNodes.designGate.id })
  expect(rejectedDesign.missing).toMatch(/design material is missing, changed, or no longer current/)
  expect(rejectedDesign.stale).toMatch(/design material is missing, changed, or no longer current/)
  expect(rejectedDesign.currentNodeId).toBe(localNodes.designGate.id)
  expect(rejectedDesign.gateStatus).not.toBe('success')
  const approvedDesign = await first.page.evaluate(async ({ runId, nodeId }) => {
    return window.aiDevFlowDesktop.approveGate({
      runId,
      nodeId,
      expectedDesignRevision: (await (async () => {
      const state = await window.aiDevFlowDesktop.loadState()
      const gate = state.runs.find((candidate) => candidate.id === runId)?.nodes.find((candidate) => candidate.id === nodeId)
      const design = state.artifacts.find((artifact) => artifact.runId === runId && artifact.kind === 'design' && gate?.artifactIds.includes(artifact.id))
      if (!design) throw new Error('The design linked to the design Gate is missing')
      // Same digest as createDesignRevisionDigest in packages/shared (plan S4, Z1).
      const bytes = new TextEncoder().encode(JSON.stringify({ title: design.title, summary: design.summary, content: design.content }))
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      return { artifactId: design.id, updatedAt: design.updatedAt, contentDigest: digest }
    })()),
    })
  }, { runId: localRun.id, nodeId: localNodes.designGate.id })
  expect(approvedDesign.event.designAudit).toMatchObject({ action: 'approved', actorId: trustedPairingUserId })
  expect(approvedDesign.event.kind).toBe('approval')
  expect(approvedDesign.run.currentNodeId).toBe(localNodes.build.id)
  localRun = approvedDesign.run

  const codingAuthority = await runCodingAgentViaDesktopApi(first.page, {
    runId: localRun.id,
    nodeId: localNodes.build.id,
    projectId: localProjectId,
    runTitle: '重构 GitHub webhook 重试策略',
    nodeTitle: localNodes.build.title,
  })
  expect(codingAuthority.requestedBy).toBe(trustedPairingUserId)
  // The permission request is shown and decided in the task; reject and stop stay visible (W3, §3).
  const buildInspector = first.page.getByTestId('node-inspector')
  const permissionCard = buildInspector.locator('[data-card-id^="permission:"]')
  await expect(permissionCard).toContainText('要改的文件：')
  await expect(permissionCard).toContainText('devflow-fake-change.txt')
  await expect(permissionCard).not.toContainText('Apply fake coding diff', { useInnerText: true })
  await expect(permissionCard).not.toContainText('不改文件')
  await expect(permissionCard.getByRole('button', { name: '拒绝', exact: true })).toBeVisible()
  await expect(buildInspector.getByTestId('gate-decision-bar').getByRole('button', { name: '停止', exact: true })).toBeVisible()
  await permissionCard.getByRole('button', { name: '允许一次', exact: true }).click()
  await expect.poll(async () => first.page.evaluate(async id => (await window.aiDevFlowDesktop.loadState()).codingRuns.find(r => r.id === id)?.status, codingAuthority.id), { timeout: 30_000 }).toBe('completed')
  await expect(first.page.getByTestId('settings-view')).toHaveCount(0)
  await selectWorkflowNode(first.page, `flow-node-${localNodes.build.id}`, localNodes.build.title)
  await buildInspector.getByRole('tab', { name: '执行记录', exact: true }).click()
  await expect(buildInspector).toContainText('devflow-fake-change.txt')
  const codingRecords = buildInspector.getByTestId('coding-run-records')
  await expect(codingRecords).toContainText('completed')
  await expect(codingRecords).toContainText('Test evidence passed')
  await expect(codingRecords.getByRole('button', { name: /^(批准本次|仅批准本次|拒绝|取消当前 Run|停止执行)$/ })).toHaveCount(0)
  const permissionAuthority = await first.page.evaluate(async ({ codingRunId, requestId }) => {
    const state = await window.aiDevFlowDesktop.loadState()
    const decision = state.codingPermissionDecisions.find(
      (candidate) => candidate.codingRunId === codingRunId && candidate.requestId === requestId,
    )
    return decision ? { decidedBy: decision.decidedBy, decision: decision.decision } : null
  }, {
    codingRunId: codingAuthority.id,
    requestId: codingAuthority.permissionRequestId,
  })
  expect(permissionAuthority).toEqual({
    decidedBy: trustedPairingUserId,
    decision: 'approved',
  })
  await expect
    .poll(async () =>
      first.page.evaluate(async (runId) => {
        const state = await window.aiDevFlowDesktop.loadState()
        return state.runs.find((run) => run.id === runId)?.currentNodeId
      }, localRun.id),
    )
    .toBe(localNodes.test.id)
  localRun = await first.page.evaluate(async (runId) => {
    const state = await window.aiDevFlowDesktop.loadState()
    return state.runs.find((run) => run.id === runId)
  }, localRun.id)
  expect(localRun.currentNodeId).toBe(localNodes.test.id)
  expect(localRun.nodes.find((node) => node.id === localNodes.build.id)?.status).toBe('success')
  expect(localRun.nodes.find((node) => node.id === localNodes.test.id)?.status).toBe('running')

  // 设置／本地项目 keeps command editing and history; its execution entry hands back (W5, Y4).
  const testsPage = await openSettingsSection(first.page, '本地项目')
  await expect(testsPage).toContainText('本机测试证据')
  await expect(testsPage).toContainText('devflow-fake-change.txt')
  await expect(testsPage.getByRole('button', { name: /^(执行测试|执行本地测试|运行检查)$/ })).toHaveCount(0)
  await testsPage.getByRole('button', { name: '在任务中处理', exact: true }).click()
  await expect(first.page.getByTestId('settings-view')).toHaveCount(0)

  const completedTest = await runProjectTestsInTask(first.page, {
    runId: localRun.id,
    nodeId: localNodes.test.id,
    nodeTitle: localNodes.test.title,
  })
  localRun = completedTest.run
  expect(localRun.currentNodeId).toBe(localNodes.pr.id)
  expect(localRun.nodes.find((node) => node.id === localNodes.test.id)?.status).toBe('success')
  const testHistory = await openSettingsSection(first.page, '本地项目')
  await expect(testHistory).toContainText('本机测试证据')
  await expect(testHistory).toContainText('已通过')
  await expect(testHistory).toContainText('npm test')

  const createdPrDraft = await first.page.evaluate(async ({ runId, nodeId }) => {
    return window.aiDevFlowDesktop.createPrDraft({ runId, nodeId })
  }, { runId: localRun.id, nodeId: localNodes.pr.id })
  expect(createdPrDraft.artifact.kind).toBe('pr')
  expect(createdPrDraft.event.kind).toBe('thinking')
  expect(createdPrDraft.artifact.redacted).toBe(true)
  expect(createdPrDraft.artifact.githubDeliverySource).toMatchObject({
    stateVersion: 1,
    headBranch: expect.stringMatching(/^devflow\//),
    codingRunId: expect.any(String),
    workspaceId: expect.any(String),
    diffArtifactId: expect.any(String),
    testEvidenceId: expect.any(String),
  })
  expect(createdPrDraft.run.status).toBe('paused_at_gate')
  expect(createdPrDraft.run.currentNodeId).toBe(localNodes.pr.id)
  expect(createdPrDraft.run.pullRequestUrl).toBeUndefined()
  expect(createdPrDraft.run.nodes.find((node) => node.id === localNodes.pr.id)).toMatchObject({
    status: 'running',
    artifactIds: expect.arrayContaining([createdPrDraft.artifact.id]),
  })
  expect(createdPrDraft.run.nodes.find((node) => node.id === localNodes.accept.id)?.status).toBe(
    'pending',
  )
  localRun = createdPrDraft.run
  const localDeliveryIntents = await first.page.evaluate(async (runId) => {
    const state = await window.aiDevFlowDesktop.loadState()
    return state.githubDeliveryIntents.filter((intent) => intent.runId === runId)
  }, localRun.id)
  expect(localDeliveryIntents).toEqual([])

  await clickPrimaryNav(first.page, '任务')
  await selectWorkflowNode(first.page, `flow-node-${localNodes.pr.id}`, localNodes.pr.title)
  await expect(first.page.getByTestId('github-delivery-panel')).toContainText('ready_to_prepare')
  const prematureAcceptanceError = await first.page.evaluate(async ({ runId, nodeId }) => {
    try {
      await window.aiDevFlowDesktop.createAcceptanceBundle({ runId, nodeId })
      return ''
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }, { runId: localRun.id, nodeId: localNodes.accept.id })
  expect(prematureAcceptanceError).toMatch(/Only the current Acceptance node/i)

  const rendererUploadSurface = await first.page.evaluate(() => ({
    run: 'uploadRunSummary' in window.aiDevFlowDesktop,
    testEvidence: 'uploadTestEvidenceSummary' in window.aiDevFlowDesktop,
    coding: 'uploadCodingAgentSummary' in window.aiDevFlowDesktop,
  }))
  expect(rendererUploadSurface).toEqual({
    run: false,
    testEvidence: false,
    coding: false,
  })

  await expect.poll(async () => {
    const response = await fetch(
      `${apiServerUrl}/api/team/overview`,
      { headers: demoSessionHeaders },
    )
    if (!response.ok) {
      return false
    }
    const overview = await response.json()
    const run = overview.runs.find((candidate) => candidate.id === localRun.id)
    const evidence = overview.testEvidenceSummaries.find(
      (candidate) => candidate.runId === localRun.id && candidate.nodeId === localNodes.test.id,
    )
    return (
      run?.status === 'paused_at_gate' &&
      run.version === localRun.version &&
      Boolean(evidence)
    )
  }, { timeout: 20_000 }).toBe(true)

  const overviewResponse = await fetchWithRetry(
    `${apiServerUrl}/api/team/overview`,
    { headers: demoSessionHeaders },
    'team overview after governed PR package sync',
  )
  expect(overviewResponse.ok).toBe(true)
  const syncedOverview = await overviewResponse.json()
  const syncedRun = syncedOverview.runs.find((run) => run.id === localRun.id)
  const syncedEvidence = syncedOverview.testEvidenceSummaries.find(
    (evidence) => evidence.runId === localRun.id && evidence.nodeId === localNodes.test.id,
  )
  expect(syncedRun).toMatchObject({
    title: '重构 GitHub webhook 重试策略',
    version: localRun.version,
    status: 'paused_at_gate',
    currentNodeId: localNodes.pr.id,
  })
  expect(syncedEvidence).toMatchObject({
    command: completedTest.evidence.command,
    status: 'passed',
  })
  expect(JSON.stringify(syncedOverview)).not.toContain(repoDir)
  expect(JSON.stringify(syncedOverview)).not.toContain('smoke passed')

  const browser = await chromium.launch()
  try {
    const webPage = await browser.newPage()
    // Plan S5, Q1: projectId + runId opens the synced task detail directly.
    const webTaskUrl = new URL(webServerUrl)
    webTaskUrl.searchParams.set('projectId', syncedRun.projectId)
    webTaskUrl.searchParams.set('runId', localRun.id)
    await expect
      .poll(async () => {
        await webPage.goto(webTaskUrl.toString())
        return (await webPage.locator('body').textContent()) ?? ''
      }, { timeout: 20_000 })
      .toContain('重构 GitHub webhook 重试策略')
    await expect(webPage.getByRole('region', { name: '进度与材料' })).toBeVisible()
    await expect(webPage.getByRole('region', { name: '审批', exact: true })).toBeVisible()
    await expect(webPage.locator('body')).not.toContainText(repoDir)
    await expect(webPage.locator('body')).not.toContainText('smoke passed')
  } finally {
    await browser.close()
  }

  await clickPrimaryNav(first.page, '任务')
  const blockedSettings = await openSettingsSection(first.page, '本地项目')
  await blockedSettings.getByLabel('测试命令').fill(blockedCommand)
  await expect(blockedSettings.getByText('安全检查：blocked', { exact: true })).toBeVisible()
  await first.page.getByRole('button', { name: /保存测试命令/ }).click()
  await expect(first.page.getByTestId('toast')).toContainText('测试命令已阻断')
  // Governed OpenCode must resolve a saved project Provider, even when the
  // controlled CLI performs no model calls. Keep its upstream loopback-only.
  await first.page.evaluate(async () => {
    await window.aiDevFlowDesktop.saveAgentProviderCredential({
      providerId: 'openai', name: 'Controlled OpenCode Provider', model: 'gpt-4.1-mini',
      apiKey: 'fixture-only-opencode-key', baseUrl: 'http://127.0.0.1:1/v1',
    })
  })
  const opencodeMainAuthority = await first.page.evaluate(async ({ projectId, runId, nodeId }) => {
    const discovery = await window.aiDevFlowDesktop.detectCodingRuntimeEngines({ projectId })
    const candidate = discovery.candidates.find((item) => item.executor === 'opencode-http')
    if (!candidate?.binaryPath || !candidate.version || candidate.status !== 'available') {
      throw new Error('Controlled OpenCode candidate was not discovered by Electron Main')
    }
    let staleConfirmationError = ''
    try {
      await window.aiDevFlowDesktop.saveCodingRuntimeConfiguration({
        projectId,
        executor: 'opencode-http',
        providerId: 'openai',
        binaryPath: '/renderer/forged/opencode',
        modelId: 'gpt-4.1-mini',
        detectedVersion: candidate.version,
      })
    } catch (error) {
      staleConfirmationError = error instanceof Error ? error.message : String(error)
    }
    const configuration = await window.aiDevFlowDesktop.saveCodingRuntimeConfiguration({
      projectId,
      executor: 'opencode-http',
      providerId: 'openai',
      binaryPath: candidate.binaryPath,
      modelId: 'gpt-4.1-mini',
      detectedVersion: candidate.version,
    })
    return { candidate, configuration, staleConfirmationError }
  }, {
    projectId: localProjectId,
    runId: localRun.id,
    nodeId: localNodes.pr.id,
  })
  expect(opencodeMainAuthority.staleConfirmationError).toMatch(/confirmation is stale/i)
  expect(opencodeMainAuthority.configuration).toMatchObject({
    executor: 'opencode-http',
    providerId: 'openai',
    binaryPath: opencodeMainAuthority.candidate.binaryPath,
    detectedVersion: opencodeMainAuthority.candidate.version,
    modelId: 'gpt-4.1-mini',
  })
  const controlledOpenCodeWorkflow = await prepareOpenCodeWorkflowAtBuild(first.page, {
    projectId: localProjectId,
    creatorId: trustedPairingUserId,
  })
  const sourceCheckoutAuthority = await captureCheckoutAuthority(repoDir)
  expect(sourceCheckoutAuthority).toMatchObject({
    status: '',
    message: 'export const message = "old"\n',
    value: 'export const value = 1\n',
  })
  expect(await readOptionalUtf8(controlledOpencodeLogPath)).toBeUndefined()
  await persistThemePreference(first.page, 'dark')
  const durableIdentityBeforeRestart = await first.page.evaluate(async (runId) => {
    const [state, profile, pairing, providers] = await Promise.all([
      window.aiDevFlowDesktop.loadState(),
      window.aiDevFlowDesktop.loadDataProfileDiagnostics(),
      window.aiDevFlowDesktop.loadDesktopPairing(),
      window.aiDevFlowDesktop.listAgentProviders(),
    ])
    const run = state.runs.find((candidate) => candidate.id === runId)
    return {
      profile,
      run: run
        ? { id: run.id, currentNodeId: run.currentNodeId, version: run.version }
        : null,
      pairing: pairing
        ? {
            tokenId: pairing.tokenId,
            organizationId: pairing.organizationId,
            projectId: pairing.projectId,
            localProjectId: pairing.localProjectId,
            userId: pairing.userId,
          }
        : null,
      providers: providers.map((provider) => ({
        id: provider.id,
        kind: provider.kind,
        model: provider.model,
        enabled: provider.enabled,
      })),
    }
  }, localRun.id)
  expect(durableIdentityBeforeRestart.run?.id).toBe(localRun.id)
  expect(durableIdentityBeforeRestart.profile.runCount).toBeGreaterThan(0)
  expect(durableIdentityBeforeRestart.profile.latestRunUpdatedAt).toBeTruthy()
  expect(durableIdentityBeforeRestart.pairing?.localProjectId).toBe(localProjectId)
  await first.app.close()

  const second = await launchApp({ useProjectCodingRuntime: true })
  await expect
    .poll(async () =>
      second.page.evaluate(async () => {
        return (await window.aiDevFlowDesktop.loadState()).settings.themePreference
      }),
      { timeout: 20_000 },
    )
    .toBe('dark')
  await expect(second.page.locator('html')).toHaveAttribute('data-theme-preference', 'dark', {
    timeout: 20_000,
  })
  const opencodeReadinessAuthority = await second.page.evaluate(async ({ projectId, runId, nodeId }) => {
    return window.aiDevFlowDesktop.getCodingRuntimeReadiness({
      projectId,
      runId,
      nodeId,
      requestedBy: 'renderer-spoofed-readiness-user',
    })
  }, {
    projectId: localProjectId,
    runId: localRun.id,
    nodeId: localNodes.pr.id,
  })
  expect(opencodeReadinessAuthority).toMatchObject({
    engine: 'opencode-http',
    executor: 'opencode-http',
    providerId: 'openai',
  })
  for (const code of [
    'binary_missing',
    'version_incompatible',
    'auth_unavailable',
    'profile_unavailable',
    'model_unavailable',
  ]) {
    expect(opencodeReadinessAuthority.checks.find((check) => check.code === code)?.status).toBe('ready')
  }

  const controlledOpenCodeStart = await second.page.evaluate(async (input) => {
    const result = await window.aiDevFlowDesktop.runCodingAgent({
      runId: input.runId,
      nodeId: input.buildNodeId,
      projectId: input.projectId,
      requestedBy: 'renderer-spoofed-opencode-user',
      userInstruction: 'Change src/message.ts to new and src/value.ts to 2, then run the saved canonical test.',
    })
    const permission = result.state.codingPermissionRequests.find(
      (candidate) => candidate.codingRunId === result.codingRun.id && candidate.status === 'pending',
    )
    const workspace = result.state.managedCodingWorkspaces.find(
      (candidate) => candidate.id === result.codingRun.managedWorkspaceId,
    )
    return { codingRun: result.codingRun, permission, workspace }
  }, {
    runId: controlledOpenCodeWorkflow.run.id,
    buildNodeId: controlledOpenCodeWorkflow.nodes.build,
    projectId: localProjectId,
  })
  expect(controlledOpenCodeStart.codingRun).toMatchObject({
    engine: 'opencode-http',
    status: 'waiting_permission',
    requestedBy: trustedPairingUserId,
  })
  expect(controlledOpenCodeStart.permission).toMatchObject({
    origin: 'execution_authorization',
    permission: 'write',
    status: 'pending',
  })
  expect(controlledOpenCodeStart.workspace?.worktreePath).toBeTruthy()
  expect(path.dirname(controlledOpenCodeStart.workspace.worktreePath)).toBe(
    path.join(userDataDir, 'coding-worktrees'),
  )
  expect(await readOptionalUtf8(controlledOpencodeLogPath)).toBeUndefined()
  const preAuthorizationWorktree = await captureCheckoutAuthority(
    controlledOpenCodeStart.workspace.worktreePath,
  )
  expect(preAuthorizationWorktree).toEqual(sourceCheckoutAuthority)
  expect(await captureCheckoutAuthority(repoDir)).toEqual(sourceCheckoutAuthority)

  const controlledOpenCodeExecution = await second.page.evaluate(async (input) => {
    await window.aiDevFlowDesktop.replyCodingPermission({
      requestId: input.executionAuthorizationId,
      codingRunId: input.codingRunId,
      decidedBy: 'renderer-spoofed-opencode-approver',
      decision: 'approved',
      comment: 'Authorize the controlled OpenCode process only in the managed worktree.',
    })
    const state = await window.aiDevFlowDesktop.loadState()
    const codingRun = state.codingRuns.find((candidate) => candidate.id === input.codingRunId)
    const workflowRun = state.runs.find((candidate) => candidate.id === input.runId)
    const workspace = state.managedCodingWorkspaces.find(
      (candidate) => candidate.id === codingRun?.managedWorkspaceId,
    )
    const diff = state.codingDiffArtifacts.find((candidate) => candidate.id === codingRun?.diffArtifactId)
    const changeAcceptance = state.codingPermissionRequests.find(
      (candidate) =>
        candidate.codingRunId === input.codingRunId &&
        candidate.origin === 'change_acceptance' &&
        candidate.status === 'pending',
    )
    const evidence = state.testEvidence.find(
      (candidate) => candidate.id === (changeAcceptance?.testEvidenceId ?? codingRun?.testEvidenceId),
    )
    const executionDecision = state.codingPermissionDecisions.find(
      (candidate) => candidate.requestId === input.executionAuthorizationId,
    )
    const events = state.codingEvents.filter((candidate) => candidate.codingRunId === input.codingRunId)
    return {
      codingRun,
      workflowRun,
      workspace,
      diff,
      evidence,
      changeAcceptance,
      executionDecision,
      events,
    }
  }, {
    runId: controlledOpenCodeWorkflow.run.id,
    codingRunId: controlledOpenCodeStart.codingRun.id,
    executionAuthorizationId: controlledOpenCodeStart.permission.id,
  })
  expect(controlledOpenCodeExecution.executionDecision).toMatchObject({
    decidedBy: trustedPairingUserId,
    decision: 'approved',
  })
  expect(controlledOpenCodeExecution.codingRun).toMatchObject({
    status: 'waiting_permission',
    changedPaths: ['src/message.ts', 'src/value.ts'],
  })
  expect(controlledOpenCodeExecution.workspace?.worktreePath).toBe(
    controlledOpenCodeStart.workspace.worktreePath,
  )
  expect(controlledOpenCodeExecution.diff).toMatchObject({
    changedPaths: ['src/message.ts', 'src/value.ts'],
    truncated: false,
  })
  expect(controlledOpenCodeExecution.diff.patch).toContain('diff --git a/src/message.ts b/src/message.ts')
  expect(controlledOpenCodeExecution.diff.patch).toContain('diff --git a/src/value.ts b/src/value.ts')
  expect(controlledOpenCodeExecution.diff.patch).not.toContain('untrusted OpenCode summary')
  expect(controlledOpenCodeExecution.evidence).toMatchObject({
    command: 'npm test',
    cwd: '<workspace>',
    status: 'passed',
  })
  expect(controlledOpenCodeExecution.changeAcceptance).toMatchObject({
    origin: 'change_acceptance',
    permission: 'patch',
    status: 'pending',
    diffArtifactId: controlledOpenCodeExecution.diff.id,
    testEvidenceId: controlledOpenCodeExecution.evidence.id,
    managedWorkspaceId: controlledOpenCodeExecution.workspace.id,
  })
  expect(controlledOpenCodeExecution.events).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: 'diff',
      metadata: expect.objectContaining({
        diffSource: 'managed_worktree_git',
        opencodeDiffStatus: 'mismatch',
      }),
    }),
  ]))
  expect(controlledOpenCodeExecution.workflowRun).toMatchObject({
    currentNodeId: controlledOpenCodeWorkflow.nodes.build,
    status: 'building',
  })
  const modifiedManagedWorktree = await captureCheckoutAuthority(
    controlledOpenCodeExecution.workspace.worktreePath,
  )
  expect(modifiedManagedWorktree).toMatchObject({
    head: sourceCheckoutAuthority.head,
    message: 'export const message = "new"\n',
    value: 'export const value = 2\n',
  })
  expect(modifiedManagedWorktree.status).toContain('src/message.ts')
  expect(modifiedManagedWorktree.status).toContain('src/value.ts')
  expect(await captureCheckoutAuthority(repoDir)).toEqual(sourceCheckoutAuthority)
  const controlledOpenCodeEvents = (await readFile(controlledOpencodeLogPath, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(controlledOpenCodeEvents).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: 'serve' }),
  ]))
  const controlledMessageEvent = controlledOpenCodeEvents.find((event) => event.event === 'message')
  expect(controlledMessageEvent).toMatchObject({
    changedPaths: ['src/message.ts', 'src/value.ts'],
  })
  expect(await realpath(controlledMessageEvent.directory)).toBe(
    await realpath(controlledOpenCodeExecution.workspace.worktreePath),
  )

  const controlledOpenCodeAccepted = await second.page.evaluate(async (input) => {
    await window.aiDevFlowDesktop.replyCodingPermission({
      requestId: input.changeAcceptanceId,
      codingRunId: input.codingRunId,
      decidedBy: 'renderer-spoofed-change-approver',
      decision: 'approved',
      comment: 'Accept the exact authoritative Git diff and passed canonical test.',
    })
    const state = await window.aiDevFlowDesktop.loadState()
    return {
      codingRun: state.codingRuns.find((candidate) => candidate.id === input.codingRunId),
      workflowRun: state.runs.find((candidate) => candidate.id === input.runId),
      decision: state.codingPermissionDecisions.find(
        (candidate) => candidate.requestId === input.changeAcceptanceId,
      ),
    }
  }, {
    runId: controlledOpenCodeWorkflow.run.id,
    codingRunId: controlledOpenCodeStart.codingRun.id,
    changeAcceptanceId: controlledOpenCodeExecution.changeAcceptance.id,
  })
  expect(controlledOpenCodeAccepted.decision).toMatchObject({
    decidedBy: trustedPairingUserId,
    decision: 'approved',
  })
  expect(controlledOpenCodeAccepted.codingRun).toMatchObject({
    status: 'completed',
    changedPaths: ['src/message.ts', 'src/value.ts'],
  })
  expect(controlledOpenCodeAccepted.workflowRun).toMatchObject({
    status: 'testing',
    currentNodeId: controlledOpenCodeWorkflow.nodes.test,
    nodes: expect.arrayContaining([
      expect.objectContaining({ id: controlledOpenCodeWorkflow.nodes.build, status: 'success' }),
      expect.objectContaining({ id: controlledOpenCodeWorkflow.nodes.test, status: 'running' }),
    ]),
  })
  expect(await captureCheckoutAuthority(repoDir)).toEqual(sourceCheckoutAuthority)
  const durableIdentityAfterRestart = await second.page.evaluate(async (runId) => {
    const [state, profile, pairing, providers] = await Promise.all([
      window.aiDevFlowDesktop.loadState(),
      window.aiDevFlowDesktop.loadDataProfileDiagnostics(),
      window.aiDevFlowDesktop.loadDesktopPairing(),
      window.aiDevFlowDesktop.listAgentProviders(),
    ])
    const run = state.runs.find((candidate) => candidate.id === runId)
    return {
      profile,
      run: run
        ? { id: run.id, currentNodeId: run.currentNodeId, version: run.version }
        : null,
      pairing: pairing
        ? {
            tokenId: pairing.tokenId,
            organizationId: pairing.organizationId,
            projectId: pairing.projectId,
            localProjectId: pairing.localProjectId,
            userId: pairing.userId,
          }
        : null,
      providers: providers.map((provider) => ({
        id: provider.id,
        kind: provider.kind,
        model: provider.model,
        enabled: provider.enabled,
      })),
    }
  }, localRun.id)
  const {
    latestRunUpdatedAt: latestRunUpdatedAtBeforeRestart,
    ...profileBeforeRestart
  } = durableIdentityBeforeRestart.profile
  const {
    latestRunUpdatedAt: latestRunUpdatedAtAfterRestart,
    ...profileAfterRestart
  } = durableIdentityAfterRestart.profile
  expect({ ...durableIdentityAfterRestart, profile: profileAfterRestart }).toEqual({
    ...durableIdentityBeforeRestart,
    profile: profileBeforeRestart,
  })
  expect(Date.parse(latestRunUpdatedAtAfterRestart)).toBeGreaterThanOrEqual(
    Date.parse(latestRunUpdatedAtBeforeRestart),
  )
  await showProjectRuns(second.page)
  await expect(
    second.page.locator('.task-center-list').getByText('重构 GitHub webhook 重试策略', { exact: true }),
  ).toBeVisible()
  await selectRunByTitle(second.page, '重构 GitHub webhook 重试策略')
  const restoredWorkflow = await second.page.evaluate(async (runId) => {
    const state = await window.aiDevFlowDesktop.loadState()
    const run = state.runs.find((candidate) => candidate.id === runId)
    const reviews = await window.aiDevFlowDesktop.listAgentReviews({ runId })
    return {
      status: run?.status,
      currentNodeId: run?.currentNodeId,
      pullRequestUrl: run?.pullRequestUrl,
      acceptanceStatus: run?.nodes.find((node) => node.kind === 'acceptance')?.status,
      githubDeliveryIntentIds: state.githubDeliveryIntents
        .filter((intent) => intent.runId === runId)
        .map((intent) => intent.id),
      reviewNodeIds: reviews.map((review) => review.nodeId),
    }
  }, localRun.id)
  expect(restoredWorkflow.status).toBe('paused_at_gate')
  expect(restoredWorkflow.currentNodeId).toBe(localNodes.pr.id)
  expect(restoredWorkflow.pullRequestUrl).toBeUndefined()
  expect(restoredWorkflow.acceptanceStatus).toBe('pending')
  expect(restoredWorkflow.githubDeliveryIntentIds).toEqual([])
  expect(restoredWorkflow.reviewNodeIds).toEqual(
    expect.arrayContaining([
      localNodes.clarifyGate.id,
      localNodes.designGate.id,
    ]),
  )
  expect(restoredWorkflow.reviewNodeIds).not.toContain(localNodes.accept.id)
  await selectWorkflowNode(second.page, `flow-node-${localNodes.pr.id}`, localNodes.pr.title)
  await expect(second.page.getByTestId('github-delivery-panel')).toContainText('ready_to_prepare')
  const restoredOverrides = await second.page.evaluate(async (runId) => {
    return window.aiDevFlowDesktop.listGateOverrides({ runId })
  }, localRun.id)
  expect(
    restoredOverrides.some(
      (override) => override.nodeId === localNodes.clarifyGate.id && override.status === 'accepted',
    ),
  ).toBe(false)
  // After a restart the Coding Run evidence is still in the build step's 执行记录 (plan Y3).
  await selectWorkflowNode(second.page, `flow-node-${localNodes.build.id}`, localNodes.build.title)
  const restoredBuild = second.page.getByTestId('node-inspector')
  await expect(restoredBuild).toContainText('devflow-fake-change.txt')
  await restoredBuild.getByRole('tab', { name: '执行记录', exact: true }).click()
  await expect(restoredBuild.getByTestId('coding-run-records')).toContainText('completed')
  await openSettingsSection(second.page, '扩展能力')
  const secondEnableMcpButton = second.page.getByRole('button', { name: /^(启用|停用) / }).first()
  if ((await secondEnableMcpButton.count()) > 0) {
    await expect(secondEnableMcpButton).toBeVisible()
  } else {
    await expect(second.page.getByTestId('mcp-view')).toContainText('未加载本地 MCP 连接器')
  }
  const restoredTests = await openSettingsSection(second.page, '本地项目')
  await expect(restoredTests).toContainText('本机测试证据')
  await expect(restoredTests).toContainText('已通过')
  expect(electronDiagnostics.join('')).not.toContain('MaxListenersExceededWarning')

  // Real preload/Main/SQLite deletion in this isolated profile; never contact a cloud model.
  // Model providers are 设置／模型与执行方式 (plan Y2).
  await openSettingsDisclosure(await openSettingsSection(second.page, '模型与执行方式'), '模型提供方 · 本机')
  await second.page.getByLabel('Agent Provider Name').fill('Temporary removal smoke')
  await second.page.getByLabel('Agent Provider Base URL').fill('https://example.invalid/v1')
  await second.page.getByLabel('Agent Provider Model').fill('fixture-removal')
  await second.page.getByLabel('Agent Provider API Key').fill('fixture-only-provider-removal-key')
  await second.page.getByRole('button', { name: /保存并使用 Provider/ }).click()
  const removalSelector = second.page.getByLabel('Saved Agent Provider')
  await expect(removalSelector.locator('option:checked')).toContainText('Temporary removal smoke')
  const removalProviderId = await removalSelector.inputValue()
  const thinkingOutput = path.join(rootDir, 'out', 'electron-smoke')
  await mkdir(thinkingOutput, { recursive: true })
  const providersBeforeDisclosure = await second.page.evaluate(() => window.aiDevFlowDesktop.listAgentProviders())
  for (const theme of ['light', 'dark']) {
    await selectThemePreference(second.page, theme)
    await openSettingsDisclosure(await openSettingsSection(second.page, '模型与执行方式'), '模型提供方 · 本机')
    const thinking = second.page.locator('.provider-thinking-settings').first()
    const summary = thinking.locator(':scope > summary')
    await expect(summary).toContainText('展开设置')
    expect((await summary.boundingBox()).height).toBeGreaterThanOrEqual(44)
    await expect(summary.locator('svg')).toBeVisible()
    await summary.focus()
    await summary.press('Enter')
    await expect(thinking).toHaveAttribute('open', '')
    await summary.press('Space')
    await expect(thinking).not.toHaveAttribute('open', '')
    await summary.click()
    await expect(thinking).toHaveAttribute('open', '')
    await summary.click()
    await expect(thinking).not.toHaveAttribute('open', '')
    await second.page.screenshot({ path: path.join(thinkingOutput, `thinking-disclosure-${theme}.png`) })
  }
  expect(await second.page.evaluate(() => window.aiDevFlowDesktop.listAgentProviders())).toEqual(providersBeforeDisclosure)
  await second.page.getByRole('button', { name: '管理已保存 Provider' }).click()
  const removalDialog = second.page.getByRole('dialog', { name: '管理已保存 Provider' })
  await expect(removalDialog).toContainText('Temporary removal smoke')
  await expect(removalDialog).not.toContainText('fixture-only-provider-removal-key')
  const removalConfirm = removalDialog.getByRole('button', { name: '确认删除 Provider' })
  await removalConfirm.scrollIntoViewIfNeeded()
  await expect(removalConfirm).toBeInViewport()
  await removalConfirm.click()
  await expect(removalDialog).toHaveCount(0)
  await expect(removalSelector).toHaveValue('')
  await second.app.close()
  const third = await launchApp({ useProjectCodingRuntime: true })
  try {
    const removalState = await third.page.evaluate(async (providerId) => {
      const api = window.aiDevFlowDesktop
      const providers = await api.listAgentProviders()
      const state = await api.loadState()
      return { stillExists: providers.some((provider) => provider.id === providerId), selected: state.settings.selectedAgentProviderId }
    }, removalProviderId)
    expect(removalState).toEqual({ stillExists: false, selected: '' })
    await openSettingsSection(third.page, '模型与执行方式')
    await expect(third.page.getByLabel('Saved Agent Provider')).toHaveValue('')
  } finally { await third.app.close() }

  console.log('Electron integration smoke passed: task center, workflow, review, permissions, tests, persistence and provider removal.')
} finally {
  await Promise.allSettled([...launchedApps].map(app => app.close()))
  await Promise.all([stopSpawnedProcess(vite), stopSpawnedProcess(web), stopSpawnedProcess(api)])
  await nextBuild.close()
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}
