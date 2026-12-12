// @vitest-environment node
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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

it.runIf(image && process.env.DEVFLOW_SERVICE_BROWSER === '1')(
  'replays the public proposal into a review-only service draft and detects the five targeted regressions',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'service-quality-'))
    const base = 'scripts/fixtures/service-draft/labels.'
    const draft = path.join(root, 'example.draft.json')
    const command = async (...args: string[]) => {
      const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/acceptance-cases.mts', ...args], {
        env: { PATH:process.env.PATH, HOME:process.env.HOME, TMPDIR:process.env.TMPDIR, DEVFLOW_TEST_CLOUD_SANDBOX_IMAGE:image },
        timeout:180_000,
      })
      return JSON.parse(result.stdout)
    }
    try {
      const receipt = await command('draft-service', base+'brief.json', draft, '--proposal', base+'proposal.json')
      expect(receipt).toMatchObject({ state:'needs_review', calls:0, image })
      expect(receipt.cases).toHaveLength(6)
      expect(receipt.planDigest).toBe('b57e6fa08777f6e0bb973274d748f1de79715fb61578cf1f66c0e07091bb06be')
      const result = await command('check-service', draft, base+'controls.json')
      expect(result).toMatchObject({ passed:true, planDigest:receipt.planDigest, total:5, detected:5, checks:6 })
      expect(result.mutations.at(-1)).toMatchObject({ id:'only-ascii-spaces', signals:['TABS.1'] })
      expect(await readdir(root)).toEqual(['example.draft.json'])
    } finally { await rm(root,{recursive:true,force:true}) }
  }, 240_000,
)
