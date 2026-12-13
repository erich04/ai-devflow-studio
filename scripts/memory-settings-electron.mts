/** Local Electron restart with an ephemeral team and a real disposable Hindsight server. No paid model. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { expect } from '@playwright/test'
import type { ProjectMemoryStatus, ProjectMemoryRetrievalSettings, LocalProject } from '../packages/shared/src/index.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { bindFixtureDecision } from './synthetic-memory-source.ts'
import { HINDSIGHT_PROTOCOL } from '../apps/desktop/electron/hindsight-client.ts'
import { withIsolatedHindsight } from './disposable-hindsight.mts'
import { chooseAvailableE2ePortBase } from './e2e-runtime.mjs'
import {
  createWorkspace,
  databasePath,
  createSampleRepo,
  startTeamApi,
  createTeamProject,
  createPairingCode,
  stopProcess,
  launchDesktop,
  stubRepositoryPicker,
  type DesktopApp,
  type TeamApi,
} from './workspace-baseline/environment.mts'

delete process.env.DEEPSEEK_API_KEY
await withIsolatedHindsight(async ({ endpoint, imageId }) => {
  const workspace = await createWorkspace('devflow-memory-settings-')
  let team: TeamApi | undefined
  let desktop: DesktopApp | undefined
  try {
    await createSampleRepo(workspace.repoDir)
    team = await startTeamApi(workspace)
    const apiUrl = team.url
    const env = {
      DEVFLOW_HINDSIGHT_PROTOCOL_VERIFIED: HINDSIGHT_PROTOCOL.commit,
      DEVFLOW_ENABLE_DEMO_DATA: 'false',
      DEVFLOW_CODING_ENGINE: '',
      DEVFLOW_ENABLE_FAKE_RUNTIME: 'false',
      DEVFLOW_MEMORY_RERANKER: 'lexical',
      DEVFLOW_MEMORY_RELAY_HOST: '127.0.0.1',
      DEVFLOW_MEMORY_RELAY_TOKEN: randomBytes(32).toString('hex'),
      DEVFLOW_MEMORY_RELAY_PORT: String(await chooseAvailableE2ePortBase()),
    }
    const remote = await createTeamProject(team, 'Disposable memory settings')
    const code = await createPairingCode(team, remote.id, 'acct-demo-u-erich')
    desktop = await launchDesktop({ workspace, apiUrl, env })
    async function ipc<T>(method: string, payload?: unknown): Promise<T> {
      assert(desktop)
      return desktop.page.evaluate(
        async ({ method, payload }) => {
          const api = window.aiDevFlowDesktop as unknown as Record<string, (payload?: unknown) => Promise<unknown>>
          return api[method]!(payload)
        },
        { method, payload },
      ) as Promise<T>
    }
    await stubRepositoryPicker(desktop.app, workspace.repoDir)
    const project = await ipc<LocalProject>('selectLocalProject')
    assert.equal(project.path, workspace.repoDir)
    const projectId = project.id
    await ipc('pairDesktop', { code, localProjectId: projectId })
    const { providerId } = await ipc<{ providerId: string }>('saveAgentProviderCredential', {
      name: 'Offline fixture',
      model: 'deepseek-flash',
      apiKey: 'offline-test-placeholder',
      baseUrl: 'https://api.deepseek.com/v1',
      thinking: { mode: 'disabled' },
    })
    const status = await ipc<ProjectMemoryStatus>('configureProjectMemory', {
      projectId,
      providerId,
      endpoint,
      enabled: true,
    })
    assert(status.enabled && status.pairedProject && status.bankId && status.bankId.startsWith('df-memory-'))
    const url = endpoint + '/v1/default/banks/' + encodeURIComponent(status.bankId) + '/config'
    async function configure(updates?: Record<string, boolean | string>) {
      const response = await fetch(url, {
        method: updates ? 'PATCH' : 'GET',
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
        ...(updates ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updates }) } : {}),
      })
      if (!response.ok) return undefined
      return ((await response.json()) as { config: Record<string, unknown> }).config
    }
    const inspect = () => ipc<ProjectMemoryRetrievalSettings>('inspectProjectMemoryRetrieval', { projectId })
    const checkStartup = () =>
      expect.poll(async () => (await configure())?.enable_observations, { timeout: 35000 }).toBe(true)
    await checkStartup()
    const before = await inspect()
    assert.deepEqual(before, { graph: false, reranking: false, local: 'lexical' })
    async function panelFor(app: DesktopApp) {
      await app.page.reload()
      await app.page.getByRole('button', { name: '知识', exact: true }).click()
      return app.page.getByRole('region', { name: '项目记忆' })
    }
    const panel = await panelFor(desktop)
    const preference = '先给验收结果，再说影响范围。'
    await panel.getByRole('textbox', { name: '讨论常驻约定' }).fill(preference)
    await panel.getByRole('button', { name: '确认并保存约定' }).click()
    await expect
      .poll(
        async () => (await ipc<ProjectMemoryStatus>('getProjectMemoryStatus', { projectId })).standingAgreement?.text,
      )
      .toBe(preference)
    await desktop.app.close()
    desktop = undefined
    // Seed a single linked fact without calling a model. Only open the
    // throwaway profile while Electron is closed. Earlier than any queued work.
    const decision = 'SESSION_WINDOW_S = 109'
    const correction = 'SESSION_WINDOW_S = 251'
    const timestamp = '2025-11-05T00:00:00.000Z'
    const store = await createLocalStore({ dbPath: databasePath(workspace) })
    try {
      const current = await store.getProjectMemoryConfiguration(projectId)
      assert(current?.bankId === status.bankId)
      await bindFixtureDecision(store, current, 'session-window', decision, timestamp)
    } finally {
      await store.close()
    }
    await configure({
      enable_reranking: false,
      enable_observations: false,
      enable_auto_consolidation: false,
      retain_extraction_mode: 'chunks',
    })
    const retained = await fetch(url.replace(/config$/u, 'memories'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        async: false,
        items: [{ document_id: 'artifact:session-window', content: decision, timestamp }],
      }),
    })
    assert(retained.ok && ((await retained.json()) as { success?: boolean }).success)
    // Deliberately reset an app-managed flag. Its restoration proves that startup actually ran.
    const changed = await configure({
      enable_graph_retrieval: true,
      enable_reranking: true,
      enable_observations: false,
    })
    assert.equal(changed?.enable_observations, false)
    assert.equal(changed?.enable_graph_retrieval, true)
    assert.equal(changed?.enable_reranking, true)
    desktop = await launchDesktop({ workspace, apiUrl, env })
    await checkStartup()
    const after = await inspect()
    assert.deepEqual(after, { graph: true, reranking: true, local: 'lexical' })
    const restored = await panelFor(desktop)
    await expect(restored.getByRole('textbox', { name: '讨论常驻约定' })).toHaveValue(preference)
    await restored.getByRole('button', { name: '查看检索设置' }).click()
    await expect(restored.getByText(/图检索开启.*服务端重排开启.*本机重排使用关键词/)).toBeVisible()
    await mkdir('out/memory-restart', { recursive: true })
    const screenshot = (await mkdtemp('out/memory-restart/run-')) + '/settings.png'
    await restored.screenshot({ path: screenshot, scale: 'css', animations: 'disabled' })
    const facts = async (app: DesktopApp) => {
      const region = app.page.getByRole('region', { name: '项目记忆' })
      await region.getByRole('tab', { name: '事实', exact: true }).click()
      return region.getByRole('list', { name: '记忆列表' }).getByRole('listitem').filter({ hasText: 'session-window' })
    }
    const card = await facts(desktop)
    await expect(card.getByText(decision, { exact: true })).toBeVisible()
    await card.getByRole('button', { name: '确认有效 30 天' }).click()
    await expect(card.getByText(/已确认 · 版本 1/)).toBeVisible()
    await card.getByRole('button', { name: '编辑' }).click()
    await card.getByLabel('编辑记忆内容').fill(correction)
    await card.getByRole('button', { name: '保存修改' }).click()
    await expect(card.getByText(correction, { exact: true })).toBeVisible()
    await expect(card.getByText(/已更正 · 版本 3/)).toBeVisible()
    await card.getByRole('button', { name: '隔离' }).click()
    await expect(card.getByText(/已隔离 · 版本 4/)).toBeVisible()
    await desktop.app.close()
    desktop = await launchDesktop({ workspace, apiUrl, env })
    await panelFor(desktop)
    const held = await facts(desktop)
    await expect(held.getByText(/已隔离 · 版本 4/)).toBeVisible()
    await expect(held.getByText(correction, { exact: true })).toBeVisible()
    await held.screenshot({
      path: screenshot.replace('settings.png', 'review.png'),
      animations: 'disabled',
      scale: 'css',
    })
    console.log(
      JSON.stringify({
        reviewed: true,
        corrected: true,
        isolatedAfterRestart: true,
        imageId,
        before,
        after,
        appReconfigured: true,
        agreementRestored: true,
        renderer: true,
        screenshot,
      }),
    )
  } finally {
    await desktop?.app.close().catch(() => undefined)
    await stopProcess(team?.process)
    await rm(workspace.tempRoot, { recursive: true, force: true })
  }
})
