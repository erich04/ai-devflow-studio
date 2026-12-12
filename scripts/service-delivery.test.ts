// @vitest-environment node
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { dockerDelivery } from '../apps/worker/src/runner/docker-delivery'
import { publishDeliveryPlan, readDeliveryArtifact } from '../apps/worker/src/runner/verified-delivery'
import { labelsService } from './labels-service'

const image = process.env.DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE
it.runIf(image && process.env.DEVFLOW_SERVICE_BROWSER === '1')('gates a real WSGI service on unit, HTTP and browser checks and measures changed lines', async () => {
  const { runBrowserCheck } = await import('./service-browser.mts')
  const root = await mkdtemp(path.join(tmpdir(), 'service-test-'))
  const workspace = await mkdtemp(path.join(tmpdir(), 'service-snapshots-'))
  try {
    const {plan,candidate} = labelsService('org','project')
    const digest = await publishDeliveryPlan(root,plan)
    const job = { orgId:'org',projectId:'project', id:'job',leaseEpoch:2,inputDigest:'a'.repeat(64) }
    const open = dockerDelivery(root, workspace, image, runBrowserCheck)
    const attempt = await open({ job, timeoutMs:30000, signal:AbortSignal.timeout(90000) }, digest)
    const wrong = await attempt.check({ ...candidate, 'app.py':plan.files['app.py'] })
    expect(wrong).toMatchObject({ status:'failed', cases:expect.arrayContaining([
      expect.objectContaining({id:'EMPTY.1', passed:false, layer:'api'}),
    ]) })
    const receipt = await attempt.check(candidate)
    expect(receipt).toMatchObject({ status:'passed',coverage:{total:5,executed:5,skipped:[]},
      cases:expect.arrayContaining([expect.objectContaining({layer:'browser',passed:true})]) })
    if (receipt.status !== 'passed') throw new Error('Missing artifact')
    expect(receipt.coverage.lines?.executed).toBeGreaterThan(5)
    expect(receipt.coverage.lines?.uncovered['app.py']?.length).toBeGreaterThan(0)
    expect(JSON.stringify(receipt)).not.toContain('postal')
    expect((await readDeliveryArtifact(root, receipt.artifactDigest)).files).toEqual(candidate)
    expect(await readdir(workspace)).toEqual([])
  } finally {
    await rm(root,{recursive:true,force:true})
    await rm(workspace,{recursive:true,force:true})
  }
}, 120000)
