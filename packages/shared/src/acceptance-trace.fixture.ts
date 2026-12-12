import type { Artifact, TestEvidence } from './domain'
import { createClarificationRevisionDigest, sha256Text } from './clarification'
import { createWorkflowRunFromRequest } from './workflow'

export async function acceptanceTraceFixture(criteria = ['Return Green on desktop.', 'Keep the Web default.', 'Check legibility.']) {
  const now = '2026-11-10T09:00:00.000Z'
  const { run, artifacts } = createWorkflowRunFromRequest({ runId: 'colors', title: 'Color', request: 'Update colors',
    projectId: 'demo', creatorId: 'local', branchName: 'test/colors', now })
  const gate = run.nodes.find(node => node.kind === 'gate' && node.stage === 'clarify')!
  gate.status = 'success'
  gate.artifactIds = ['approved-v2']
  const fields = { title: 'Colors', summary: 'Only change desktop', goals: ['Colors'], acceptanceCriteria: criteria,
    nonGoals: [], assumptions: [], risks: [], openQuestions: [] }
  const approval: Artifact = {
    id: 'approved-v2', kind: 'clarification', runId: run.id, nodeId: run.nodes[0]!.id, content: 'Approved colors',
    title: fields.title, summary: fields.summary, updatedAt: now, redacted: true,
    clarificationRevision: {
      ...fields, version: 1, revision: 2, status: 'approved', revisionDigest: await createClarificationRevisionDigest(fields),
      rawRequestArtifactId: artifacts[0]!.id, feedbackArtifactIds: [], generatedAt: now,
      executor: { version: 1, kind: 'native-agent', executorId: 'test', executorVersion: '1', model: 'fixture',
        capabilityProfile: 'repository-read-only-v1', startedAt: now, completedAt: now, durationMs: 0,
        terminalReason: 'success', contextDigest: 'a'.repeat(64) },
    },
  }
  const evidence: TestEvidence = {
    id: 'evidence-colors', runId: run.id, nodeId: run.nodes.find(node => node.kind === 'test')!.id, projectId: run.projectId,
    command: 'npm test', cwd: 'repo', status: 'passed', exitCode: 0, durationMs: 200, stdout: '', stderr: '',
    summary: 'Completed', redacted: true, createdAt: '2026-11-10T09:30:00.000Z',
    sourceTree: { digest: '2'.repeat(64) },
    execution: {
      mode: 'container', network: 'none', snapshotDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64),
      acceptance: {
        status: 'passed', baseCommitSha: '0'.repeat(40), baselineDigest: 'c'.repeat(64), candidateDigest: 'd'.repeat(64),
        planDigest: 'e'.repeat(64), criteria: [
          { id: 'AC-2', digest: await sha256Text('Return Green on desktop.') },
          { id: 'web', digest: await sha256Text('Keep the Web default.') },
        ],
        cases: [
          { id: 'AC-2.1', criterionId: 'AC-2', kind: 'change', baseline: 'matched', candidate: 'passed' },
          { id: 'web.1', criterionId: 'web', kind: 'regression', baseline: 'matched', candidate: 'passed' },
          { id: 'web.2', criterionId: 'web', kind: 'regression', baseline: 'matched', candidate: 'passed' },
        ],
      },
    },
  }
  return { run, artifacts: [...artifacts, approval], approval, evidence }
}
