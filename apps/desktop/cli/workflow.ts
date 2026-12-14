import { join } from 'node:path'
import type { WorkflowRun } from '@ai-devflow/shared'
import type { LocalStore } from '../electron/local-store'
import { createWorkflowRuntime } from '../electron/workflow-runtime'
import { createCodingRuntime } from '../electron/coding-runtime'
import type { createNativeCodingExecutorV3 } from '../electron/native-coding-harness'
import { runLocalTestCommand } from '../electron/test-runner'
import type { openBudget } from './budget'

export function headlessRuntime(
  store: LocalStore,
  home: string,
  executor: ReturnType<typeof createNativeCodingExecutorV3>,
  ledger: ReturnType<typeof openBudget>,
  maxUsd: number,
) {
  const workflow = createWorkflowRuntime(store)
  return createCodingRuntime({
    store,
    executor,
    worktreeRoot: join(home, 'worktrees'),
    runTestCommand: runLocalTestCommand,
    testTimeoutMs: 300000,
    completeWorkflowBuild: async ({ runId, nodeId, codingRunId, diffId, now }) => {
      const events = await store.listEvents(runId)
      const result = await workflow.execute({
        runId,
        command: { type: 'complete_build', nodeId, codingRunId, diffId },
        candidates: {
          events: [
            {
              id: 'completed-' + codingRunId,
              runId,
              nodeId,
              sequence: events.length + 1,
              kind: 'file_change',
              message: 'Verified in the headless workspace.',
              timestamp: now,
            },
          ],
        },
        now,
      })
      if (!result.applied) throw new Error('Workflow completion rejected')
    },
    budgetGuard: async () => ({
      status: 'allowed',
      blocksRun: false,
      currentSpendUsd: ledger.totals().accountedUsd,
      projectedCostUsd: 0,
      limitUsd: maxUsd,
      reason: 'Each provider request requires its own durable admission.',
    }),
  })
}

export async function startTask(
  store: LocalStore,
  coding: ReturnType<typeof headlessRuntime>,
  input: { id: string; repository: string; projectId: string; test: string; task: string },
) {
  const { projectId, id, repository, task, test } = input
  const now = new Date().toISOString(),
    creatorId = 'local-operator',
    nodeId = 'build'
  await store.upsertProject({
    id: projectId,
    name: 'CLI workspace',
    path: repository,
    packageManager: 'unknown',
    testCommand: test,
    createdAt: now,
    updatedAt: now,
  })
  const run: WorkflowRun = {
    id,
    version: 1,
    title: 'Local implementation',
    request: task,
    projectId,
    creatorId,
    status: 'building',
    currentNodeId: nodeId,
    branchName: 'devflow/' + id,
    createdAt: now,
    updatedAt: now,
    nodes: [
      {
        id: 'design',
        stage: 'design',
        title: 'Supplied instructions',
        subtitle: '',
        kind: 'task',
        status: 'success',
        ownerId: creatorId,
        retryCount: 0,
        artifactIds: ['requirement'],
      },
      {
        id: nodeId,
        stage: 'build',
        title: 'Implement',
        subtitle: '',
        kind: 'task',
        status: 'running',
        ownerId: creatorId,
        retryCount: 0,
        artifactIds: [],
      },
      {
        id: 'test',
        stage: 'test',
        title: 'Test',
        subtitle: '',
        kind: 'test',
        status: 'pending',
        ownerId: creatorId,
        retryCount: 0,
        artifactIds: [],
      },
    ],
    edges: [{ id: 'build-to-test', source: nodeId, target: 'test', kind: 'normal' }],
  }
  await store.saveRun(run)
  await store.saveArtifact({
    id: 'requirement',
    runId: id,
    nodeId: 'design',
    kind: 'design',
    title: 'User-supplied task',
    summary: task,
    content: task,
    redacted: true,
    updatedAt: now,
  })
  const result = await coding.runCodingAgent({
    runId: id,
    nodeId,
    projectId,
    requestedBy: creatorId,
    userInstruction: task,
  })
  if (!result.codingRun) throw new Error('No coding run started')
  return result.codingRun.id
}
