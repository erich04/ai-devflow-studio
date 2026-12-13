import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { executionIdentifier, sha256Text, type DeliveryReference, type ExecutionJob } from '@ai-devflow/shared'
import { readAcceptedDelivery } from './runner/verified-delivery'

/** Operator-only review copy. All relative file names and bytes come from
 * the same verified catalog snapshot. No path may come from a queue payload.
 * Only ready copies have a manifest. Never execute or apply their contents. */
export async function exportDelivery(
  root: string,
  job: Pick<ExecutionJob, 'id' | 'orgId' | 'projectId' | 'workRequestId'>,
  ref: DeliveryReference,
  parent: string,
) {
  if (!path.isAbsolute(parent) || !(await lstat(path.resolve(parent))).isDirectory())
    throw new Error('Choose an existing absolute directory for reviews')
  if (job.id !== ref.id) throw new Error('Unbound job')
  const { plan, artifact } = await readAcceptedDelivery(root, job, ref)
  const directory = await mkdtemp(path.join(await realpath(parent), 'devflow-review-'))
  try {
    const files: Array<{ path: string; before: string; after: string }> = []
    const options = { flag: 'wx', mode: 0o600 }
    async function copy(side: 'baseline' | 'candidate', name: string, text: string) {
      const file = path.join(directory, side, name)
      await mkdir(path.dirname(file), { mode: 0o700, recursive: true })
      await writeFile(file, text, options)
      return sha256Text(text)
    }
    for (const name of Object.keys(plan.files).sort()) {
      const before = await copy('baseline', name, plan.files[name]!)
      const after = await copy('candidate', name, artifact.files[name]!)
      files.push({ path: name, before, after })
    }
    const manifest =
      JSON.stringify(
        {
          version: 1,
          orgId: plan.orgId,
          projectId: plan.projectId,
          jobId: ref.id,
          workRequestId: job.workRequestId ? executionIdentifier(job.workRequestId, 'workRequestId') : null,
          entry: plan.entry,
          leaseEpoch: ref.leaseEpoch,
          inputDigest: ref.inputDigest,
          deliveryDigest: ref.deliveryDigest,
          artifactDigest: ref.artifactDigest,
          casesDigest: ref.casesDigest,
          cases: plan.cases.map(({ id, criterionId, kind, probe }) => ({
            id,
            criterionId,
            kind,
            layer: probe?.layer ?? 'cli',
          })),
          files,
        },
        null,
        2,
      ) + '\n'
    await writeFile(path.join(directory, 'manifest.json'), manifest, options)
    return {
      directory,
      manifestDigest: await sha256Text(manifest),
      changed: files.filter((f) => f.before !== f.after).map((f) => f.path),
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}
