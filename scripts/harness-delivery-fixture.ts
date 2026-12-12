import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { acceptanceTraceFixture } from '../packages/shared/src/acceptance-trace.fixture'
import { acceptancePlanPath, compileNodeAcceptancePlan, digestExecutionJson, resolveApprovedCriteria, traceAcceptance, type TestEvidence } from '../packages/shared/src/index.ts'
import { runConfiguredTestCommand } from '../apps/desktop/electron/test-runner'

export const instruction = 'Change the desktop color to Green in color.cjs. Keep the web and no-argument defaults Blue. Change only the value of the desktop constant.'
export async function seed() {
  const original = await readFile(new URL('../docs/examples/acceptance/color.cjs', import.meta.url), 'utf8')
  const manifest = await readFile(new URL('../docs/examples/acceptance/.devflow/acceptance.json', import.meta.url), 'utf8')
  const fixed = original.replace("desktop = 'Blue'", "desktop = 'Green'")
  const files = { 'color.cjs': original, [acceptancePlanPath]: manifest,
    'package.json': JSON.stringify({ private:true, scripts: { test:'node --test sanity.test.cjs' } }),
    'sanity.test.cjs': "require('node:test')('color CLI exists', () => require('node:fs').accessSync('color.cjs'))" }
  return { files, fixed }
}
export async function savedCheck(root: string) {
  const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
  if (!image || !image.includes('@sha256:')) throw new Error('Provide DEVFLOW_ACCEPTANCE_IMAGE with a pinned Node image')
  const file = path.join(root, 'operator.json')
  await writeFile(file, JSON.stringify({ version:1, testExecution:'container', container:{ kind:'container', network:'none', image } }), {mode:0o600, flag:'wx'})
  return (input: Parameters<typeof runConfiguredTestCommand>[0]) => runConfiguredTestCommand(input, file)
}

/** Project each real host receipt against the same synthetic approved Gate.
 * None of the three harnesses can submit a claim in place of running a case. */
export async function checkReceipt(execution: TestEvidence['execution']) {
  assert.ok(execution)
  assert.equal(execution.mode, 'container')
  assert.equal(execution.network, 'none')
  assert.equal(execution.imageDigest, process.env.DEVFLOW_ACCEPTANCE_IMAGE!.split('@')[1])
  const manifest = JSON.parse((await seed()).files[acceptancePlanPath])
  assert.equal(execution.acceptance?.planDigest, await digestExecutionJson(manifest))
  const statements = compileNodeAcceptancePlan(manifest).statements
  const gate = await acceptanceTraceFixture(statements.map(s => s.requirement))
  const approval = await resolveApprovedCriteria(gate.run, gate.artifacts)
  assert.ok(approval)
  const rows = traceAcceptance(approval, { ...gate.evidence, execution })
  assert.deepEqual(rows.map(row => [row.id, row.result, row.cases.map(item => item.id)]),
    [['AC-1', 'passed', ['AC1.1']], ['AC-2', 'passed', ['AC2.1']], ['AC-3', 'passed', ['AC3.1']]])
}
