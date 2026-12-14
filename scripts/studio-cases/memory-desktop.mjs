// The model is scripted. --vector-index selects isolated real retain, operation
// tracking and recall. LLM configuration and mental models stay fixtures. Git
// history capture, current-source validation, the executor, UI and OS processes
// all run in a new profile and repository.
import { expect } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { experienceCases } from './experience-controls.ts'

import { isolatedIndex } from './experience-index.mjs'

let index
const real = process.argv.includes('--vector-index')
const observations = { retained: 0, queries: 0, riskQueries: 0, found: 0 }
export async function close() {
  await index?.close()
}
const search = experienceCases[0]
export const requirement =
  search.instruction + ' 请在新的测试文件中补充回归测试，运行已保存的测试命令。保留已有测试。'
export const acceptance = search.acceptance
export async function setup(repositoryPath, runCommand) {
  if (real) index = await isolatedIndex()
  await writeFile(join(repositoryPath, 'feature.mjs'), search.source, { flag: 'wx' })
  await writeFile(join(repositoryPath, 'base.test.mjs'), search.publicTest, { flag: 'wx' })
  await runCommand('git', ['add', 'feature.mjs', 'base.test.mjs'], { cwd: repositoryPath })
  // History groups records by Git's written calendar date. The first
  // commit uses the local offset. Yesterday in UTC can still be that day
  // and delay the whole group for the recent-commit settling window.
  const at = new Date(Date.now() - 3 * 86400000).toISOString()
  await runCommand(
    'git',
    ['commit', '-m', 'Prior search incident', '-m', search.incident + '\n' + search.mitigation],
    { cwd: repositoryPath, env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } },
  )
}
export async function environment() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return {
    DEVFLOW_HINDSIGHT_PROTOCOL_VERIFIED: '39c65ffe2f140d0c84cee58566cad8900c5b9908',
    DEVFLOW_MEMORY_RELAY_TOKEN: randomBytes(32).toString('hex'),
    DEVFLOW_MEMORY_RELAY_PORT: String(port),
    DEVFLOW_MEMORY_RELAY_HOST: '127.0.0.1',
  }
}
let retained,
  probeSeen = false
const config = { enable_reranking: false, enable_graph_retrieval: false }
export async function memoryEndpoint(req, res, read) {
  const send = (data, code = 200) =>
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/version') return send({ api_version: '1.0.0' })
  const match = /^\/v1\/default\/banks\/(df-memory-[^/]+)(.*)$/u.exec(url.pathname)
  if (!match) return send({}, 404)
  const [, bank, suffix] = match
  const route = req.method + ' ' + suffix
  const data = ['GET', 'DELETE'].includes(req.method) ? {} : await read(req)
  if (index) {
    if (!/^df-memory-[a-zA-Z0-9_-]{1,128}$/u.test(bank)) return send({}, 400)
    const endpoint = index.endpoint + '/v1/default/banks/' + bank
    const invoke = async (method, tail, value) => {
      const result = await index.fetcher(endpoint + tail, {
        method,
        body: value === undefined ? undefined : JSON.stringify(value),
      })
      const json = await result.json()
      return { json, status: result.status }
    }
    if (route === 'PUT ') {
      const created = await invoke('PUT', '', {
        name: bank,
        enable_observations: false,
        retain_extraction_mode: 'chunks',
      })
      if (created.status >= 300) return send({}, created.status)
      const configured = await invoke('PATCH', '/config', {
        updates: {
          enable_observations: false,
          enable_auto_consolidation: false,
          entities_allow_free_form: false,
          entity_labels: [],
          retain_extraction_mode: 'chunks',
          enable_graph_retrieval: false,
          enable_reranking: false,
        },
      })
      if (configured.json?.config?.retain_extraction_mode !== 'chunks') return send({}, 500)
      return send(created.json, created.status)
    }
    if (
      route === 'POST /memories' ||
      route === 'POST /memories/recall' ||
      /^GET \/operations\/[a-zA-Z0-9_-]{1,160}$/u.test(route)
    ) {
      const { json, status } = await invoke(req.method, suffix, req.method === 'GET' ? undefined : data)
      if (route === 'POST /memories' && json.success) {
        const doc = data.items?.[0]
        if (
          doc?.content?.includes(search.incident) &&
          doc.content.includes(search.mitigation) &&
          doc.tags.includes('source:commit')
        ) {
          retained = { bank, id: doc.document_id }
          observations.retained++
        }
      }
      if (route === 'POST /memories/recall') {
        observations.queries++
        if (data.query.includes('stale response regression')) {
          observations.riskQueries++
          if (
            bank === retained?.bank &&
            json.results?.some(
              (r) =>
                r.document_id === retained.id &&
                r.text.includes(search.incident) &&
                r.text.includes(search.mitigation),
            )
          ) {
            observations.found++
            probeSeen = true
          }
        }
      }
      return send(json, status)
    }
    if (suffix.startsWith('/operations/') || suffix.startsWith('/memories')) return send({}, 404)
  }
  if (route === 'PUT ') return send({ bank_id: bank })
  if (suffix === '/config') {
    if (req.method === 'PATCH') Object.assign(config, data.updates)
    return send({ bank_id: bank, config, overrides: config })
  }
  if (route === 'POST /mental-models') return send({ mental_model_id: data.id })
  if (route === 'GET /mental-models') return send({ items: [] })
  if (route === 'POST /memories') {
    const doc = data.items[0]
    if (
      doc.content.includes(search.incident) &&
      doc.content.includes(search.mitigation) &&
      doc.tags.includes('source:commit')
    )
      retained = { bank, id: doc.document_id }
    return send({ success: true, bank_id: bank, async: true, operation_id: data.operation_id, items_count: 1 })
  }
  if (route.startsWith('GET /operations/'))
    return send({ operation_id: decodeURIComponent(suffix.slice('/operations/'.length)), status: 'completed' })
  if (route === 'POST /memories/recall') {
    // No primary lane can supply this result. It requires both an earlier
    // authenticated retain from this bank and the extra risk-directed query.
    if (!retained || bank !== retained.bank || !data.query.includes('stale response regression'))
      return send({ results: [] })
    probeSeen = true
    return send({
      results: [search.incident, search.mitigation].map((text, index) => ({
        id: 'previous-' + index,
        text,
        type: 'experience',
        document_id: retained.id,
      })),
    })
  }
  if (route === 'GET /stats')
    return send({
      bank_id: bank,
      failed_consolidation: 0,
      pending_consolidation: 0,
      pending_operations: 0,
      operations_by_status: {},
    })
  return send({}, 404)
}

const operations = [
  ['read_file', { path: 'feature.mjs' }],
  ['write_file', { path: 'race.test.mjs', content: search.regression, expectedHash: '' }],
  ['run_test_plan', { waitMs: 8000 }],
  [
    'write_file',
    {
      path: 'feature.mjs',
      content: search.corrected,
      expectedHash: createHash('sha256').update(search.source).digest('hex'),
    },
  ],
  ['read_file', { path: 'feature.mjs' }],
  ['run_test_plan', { waitMs: 8000 }],
  ['propose_changeset', { summary: '用请求序号避免旧结果覆盖当前搜索，清空时让旧请求失效。' }],
]
export function operationsFor(results) {
  if (!real) return operations
  const turn = operations.slice()
  turn.splice(1, 0, ['memory_search', { query: 'stale response regression search prior ordering' }])
  if (results.length === turn.length - 1) {
    const used = results[1].items
      ?.filter((item) => item.statement.includes(search.incident))
      .map((item) => item.id)
    if (!used?.length) throw new Error('No matching memory returned by actual coding tool: ' + results[1].status)
    turn[turn.length - 1] = ['propose_changeset', { ...turn.at(-1)[1], memoryRefs: used }]
  }
  return turn
}

export async function enable(page, projectId, modelUrl) {
  const configured = await page.evaluate(
    async (input) => {
      await window.aiDevFlowDesktop.saveProjectTestCommand({
        projectId: input.projectId,
        testCommand: 'node --test base.test.mjs',
      })
      return window.aiDevFlowDesktop.configureProjectMemory(input)
    },
    { projectId, endpoint: new URL(modelUrl).origin, enabled: true, providerId: 'deepseek-native-smoke' },
  )
  expect(configured.enabled).toBe(true)
  await expect
    .poll(
      async () => {
        const status = await page.evaluate(
          (projectId) => window.aiDevFlowDesktop.getProjectMemoryStatus({ projectId }),
          projectId,
        )
        return Boolean(
          retained?.bank === configured.bankId &&
            status.recent.some((record) => record.sourceKind === 'commit' && record.status === 'retained'),
        )
      },
      { timeout: 50000, intervals: [200, 500, 1000] },
    )
    .toBe(true)
}

// Use a fresh workflow, task and coding context. A passing association must
// come from the exact retrieved statement. A second change is never authorized.
async function recheckCitation(page, projectId, completePreBuildWorkflow, previousId) {
  const created = await page.evaluate(
    async ({ projectId, request }) => {
      await window.aiDevFlowDesktop.saveSettings({ knowledgeReviewExecutor: 'direct-provider' })
      return window.aiDevFlowDesktop.createRun({
        title: 'Revisit search ordering after the first delivery',
        request,
        projectId,
        creatorId: 'u-erich',
        branchName: 'devflow/native-memory-followup',
      })
    },
    { projectId, request: search.instruction },
  )
  const next = await completePreBuildWorkflow(page, created, projectId)
  const started = await page.evaluate((arg) => window.aiDevFlowDesktop.runCodingAgent(arg), {
    projectId,
    runId: next.run.id,
    nodeId: next.buildNode.id,
    requestedBy: 'u-erich',
    userInstruction: requirement,
  })
  const codingRunId = started.codingRun.id
  expect(codingRunId).not.toBe(previousId)
  const view = await page.evaluate(
    (codingRunId) => window.aiDevFlowDesktop.codingHarness({ protocolVersion: 2, type: 'get', codingRunId }),
    codingRunId,
  )
  expect(view.status).toBe('waiting_permission')
  const probe = view.experience?.probes.find((p) => p.risk === 'out_of_order')
  expect(probe, JSON.stringify({ preview: view.experience, observations })).toMatchObject({
    citedOnPass: true,
    regressionOnPass: true,
    read: false,
  })
  expect(view.revision).toBeUndefined()
  await page.evaluate((input) => window.aiDevFlowDesktop.codingHarness(input), {
    protocolVersion: 2,
    type: 'cancel',
    codingRunId,
    commandId: 'stop-inspection',
    expectedVersion: view.version,
  })
  return { freshWorkflow: true, citedOnPass: true, regressionOnPass: true, read: false, authorized: false }
}

export async function run({
  page,
  project,
  run,
  buildNode,
  modelRequests,
  repositoryPath,
  completePreBuildWorkflow,
}) {
  const started = await page.evaluate((input) => window.aiDevFlowDesktop.runCodingAgent(input), {
    projectId: project.id,
    runId: run.id,
    nodeId: buildNode.id,
    requestedBy: 'u-erich',
    userInstruction: requirement,
  })
  const id = started.codingRun.id
  const view = () =>
    page.evaluate(
      async (codingRunId) =>
        window.aiDevFlowDesktop.codingHarness({ protocolVersion: 2, type: 'get', codingRunId }),
      id,
    )
  if (index) {
    const initial = (await view()).experience?.probes.find((p) => p.risk === 'out_of_order')
    expect(initial).toBeDefined()
    expect(initial?.citedOnPass).toBeFalsy()
    expect(initial?.regressionOnPass).toBeFalsy()
  }
  expect(probeSeen, JSON.stringify(observations)).toBe(true)
  await page.reload()
  await page.getByLabel('命令执行方式').selectOption('os_sandbox')
  await page.getByRole('checkbox', { name: /追加本次新建的测试文件/ }).check()
  const compare = page.getByRole('checkbox', { name: /提交前复现原问题/ })
  await expect(compare).not.toBeChecked()
  await compare.check()
  await page.getByRole('button', { name: '授权并开始', exact: true }).click()
  await expect.poll(async () => (await view()).status, { timeout: 45000 }).toBe('review')
  const review = await view()
  expect(review.revision.regression).toMatchObject({
    runner: 'node',
    runs: 4,
    controls: 1,
    newTests: 1,
    failedBefore: 1,
  })
  expect(review.experience).toMatchObject({
    check: 'same_tests_passed',
    probes: [{ risk: 'out_of_order', incident: true, mitigation: true, read: true }],
  })
  expect(review.revision.files.map((f) => f.path).sort()).toEqual(['feature.mjs', 'race.test.mjs'])
  const coding = modelRequests.filter((r) => r.tools?.some((t) => t.function.name === 'read_file'))
  expect(coding.some((r) => JSON.stringify(r.messages).includes(search.incident))).toBe(true)
  expect(coding.some((r) => JSON.stringify(r.messages).includes('out_of_order'))).toBe(true)
  await page.reload()
  const comparison = page.getByRole('region', { name: '提交前回归对照' }).first()
  await expect(comparison).toContainText('仍需审批')
  await comparison.getByText('查看 Node 对照摘要').click()
  await expect(comparison.getByText(review.revision.regression.caseDigest, { exact: true })).toBeVisible()
  const panel = page.getByRole('region', { name: '历史经验与本次核对' }).first()
  await panel.getByText(/旧请求晚返回/).click()
  await expect(panel.getByText(/有故障记录，有处理经验/)).toBeVisible()
  await expect(panel.getByText(/同一组新增测试/)).toBeVisible()
  await expect(panel.getByText('feature.mjs', { exact: true })).toBeVisible()
  await expect(panel.getByText('race.test.mjs', { exact: true })).toBeVisible()
  if (process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT) {
    const output = resolve(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT)
    await mkdir(output, { recursive: true })
    for (const width of [1000, 1440]) {
      await page.setViewportSize({ width, height: 940 })
      await comparison.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      expect(await comparison.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await page.screenshot({ path: join(output, width === 1440 ? 'comparison.png' : 'comparison-narrow.png') })
      await panel.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await page.screenshot({ path: join(output, width === 1440 ? 'experience.png' : 'experience-narrow.png') })
    }
  }
  const proofIds = []
  for (const [name, status] of [
    ['查看原版失败记录', 'failed'],
    ['查看修改后通过记录', 'passed'],
  ]) {
    const button = panel.getByRole('button', { name })
    await button.click()
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    const detail = panel.getByRole('region', { name: '完整内容分页' })
    await expect(detail.locator('pre')).toContainText('"status":"' + status + '"')
    await expect(detail.locator('pre')).toContainText('race.test.mjs')
    await expect(detail).toHaveCount(1)
    const pageText = await detail.locator('pre').textContent()
    const match = pageText?.match(/"selectionDigest":"([a-f0-9]{64})"/u)
    expect(match).toBeTruthy()
    proofIds.push(match[1])
  }
  expect(proofIds[0]).toBe(proofIds[1])
  const task = page.getByRole('region', { name: 'Native 编码任务', exact: true }).first()
  const approve = task.getByRole('button', { name: '批准最终改动', exact: true })
  await expect(approve).toBeDisabled()
  const checks = task.getByRole('group', { name: '核对已确认需求中的验收条目' }).getByRole('checkbox')
  expect(review.acceptance.length).toBeGreaterThan(0)
  await expect(checks).toHaveCount(review.acceptance.length)
  for (const item of review.acceptance) {
    await task.getByRole('checkbox', { name: item.text }).check()
  }
  await expect(approve).toBeEnabled()
  await approve.click()
  await expect.poll(async () => (await view()).status, { timeout: 35000 }).toBe('completed')
  const approved = await view()
  expect(approved.independentVerification.lastResult).toBe('passed')
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.aiDevFlowDesktop.loadState())).codingRuns.find((s) => s.id === id)
          ?.status,
      { timeout: 15000 },
    )
    .toBe('completed')
  const state = await page.evaluate(() => window.aiDevFlowDesktop.loadState())
  const saved = state.codingRuns.find((s) => s.id === id)
  const proof = state.testEvidence.find((t) => t.id === saved.testEvidenceId)
  expect(proof.status).toBe('passed')
  expect(proof.codingVerification).toMatchObject({
    executionLocation: 'private_verification',
    revisionDigest: review.revision.digest,
  })
  const workspace = state.managedCodingWorkspaces.find((w) => w.id === saved.managedWorkspaceId)
  expect(await readFile(join(workspace.worktreePath, 'feature.mjs'), 'utf8')).toBe(search.corrected)
  expect(await readFile(join(workspace.worktreePath, 'race.test.mjs'), 'utf8')).toBe(search.regression)
  expect(await readFile(join(repositoryPath, 'feature.mjs'), 'utf8')).toBe(search.source)
  expect(review.revision.regression.selectionDigest).toBe(proofIds[0])
  if (index) {
    expect(proof.summary).toContain('原版两次均有 1/1 项新增测试断言失败')
    console.log('First task approval verified')
    const first = { ...observations }
    const followUp = await recheckCitation(page, project.id, completePreBuildWorkflow, id)
    const report = {
      version: 1,
      model: 'scripted',
      synthetic: true,
      index: index.imageId,
      embedding: index.embedding,
      extraction: 'chunks',
      network: 'none',
      ...first,
      previousCitationAtStart: false,
      followUp: { ...followUp, queries: observations.queries - first.queries },
      check: review.experience.check,
      commandDetails: ['failed', 'passed'],
      selectionDigest: proofIds[0],
      regression: review.revision.regression,
      independent: approved.independentVerification.lastResult,
      revision: review.revision.digest,
      files: review.revision.files.map((f) => f.path).sort(),
      executionLocation: proof.codingVerification.executionLocation,
      originalPreserved: true,
      approvedWorktreeMatches: true,
    }
    console.log('Isolated desktop index', JSON.stringify(observations))
    if (process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT)
      await writeFile(
        join(resolve(process.env.DEVFLOW_NATIVE_SMOKE_OUTPUT), 'index-evidence.json'),
        JSON.stringify(report, null, 2) + '\n',
        { flag: 'wx' },
      )
  }
  console.log(
    'Experience smoke passed: retained Git incident, extra query, code inspection, red and green suite, restored review, private approval, exact delivery.',
  )
}
