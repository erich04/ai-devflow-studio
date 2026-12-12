import { createClarificationRevisionDigest, type Artifact, type WorkflowRun } from '@ai-devflow/shared'

/** Isolated operator scenarios use the same Gate binding as a normal workflow. */
export async function fixtureCodingApproval(fixture: { run: WorkflowRun; artifacts: Artifact[] }, criteria: string[]) {
  const { run, artifacts } = fixture
  const node = run.nodes.find(n => n.stage === 'clarify' && n.kind === 'agent')!
  const gate = run.nodes.find(n => n.stage === 'clarify' && n.kind === 'gate')!
  const fields = {
    title: 'Operator-authored test fixture requirements', summary: 'Predeclared requirements for an isolated scenario.',
    goals: [], acceptanceCriteria: criteria, nonGoals: [], assumptions: [], risks: [], openQuestions: [],
  }
  const now = run.createdAt
  const approval: Artifact = {
    id: 'operator-criteria', runId: run.id, nodeId: node.id, kind: 'clarification',
    title: fields.title, summary: fields.summary, content: criteria.join('\n'), redacted: true, updatedAt: now,
    clarificationRevision: {
      ...fields, version: 1, revision: 1, status: 'approved', revisionDigest: await createClarificationRevisionDigest(fields),
      rawRequestArtifactId: artifacts.find(a => a.kind === 'raw_request')!.id, feedbackArtifactIds: [], generatedAt: now,
      executor: { version: 1, kind: 'direct-provider', executorId: 'operator-authored-fixture', executorVersion: '1',
        capabilityProfile: 'repository-read-only-v1', model: 'none-fixture-metadata', startedAt: now, completedAt: now,
        durationMs: 0, terminalReason: 'success', contextDigest: 'f'.repeat(64) },
    },
  }
  node.status = 'success'
  gate.status = 'success'
  gate.artifactIds = [approval.id]
  return [...artifacts, approval]
}
