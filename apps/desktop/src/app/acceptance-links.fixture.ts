import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import {
  resolveApprovedCriteria, sanitizeCodingDiffArtifact, sha256Text, type GitHubDeliveryIntent,
} from '@ai-devflow/shared'
import { resolveLinkSource } from './acceptance-links'

export async function acceptanceLinkFixture() {
  const { run, artifacts, evidence } = await acceptanceTraceFixture()
  const approval = (await resolveApprovedCriteria(run, artifacts))!
  const sha = 'a'.repeat(40)
  run.pullRequestUrl = 'https://github.com/demo/colors/pull/42'
  evidence.sourceCommitSha = sha
  const patch = 'diff --git a/colors.js b/colors.js\n--- a/colors.js\n+++ b/colors.js\n@@ -7 +7 @@\n-set("blue")\n+set("green")\n'
  const diff = sanitizeCodingDiffArtifact({
    id: 'change', runId: run.id, projectId: run.projectId, nodeId: run.nodes.find(n => n.stage === 'build')!.id,
    patch, sourceDigest: await sha256Text(patch), createdAt: run.createdAt, changedPaths: ['colors.js'],
  })
  const delivery = {
    id: 'publication', localProjectId: run.projectId, runId: run.id, status: 'completed', redacted: true,
    baseCommitSha: '0'.repeat(40), expectedCommitSha: sha, diffSourceDigest: diff.sourceDigest, diffArtifactId: diff.id,
    changedPaths: diff.changedPaths, testEvidenceId: evidence.id, testEvidenceCreatedAt: evidence.createdAt,
    completion: { pullRequestUrl: run.pullRequestUrl, draft: true, redacted: true },
  } as GitHubDeliveryIntent
  const input = { account: 'user-a', run, approval, delivery, evidence, diffs: [diff] }
  return { input, diff, source: (await resolveLinkSource(input))! }
}
