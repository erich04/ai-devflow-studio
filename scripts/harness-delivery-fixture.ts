import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { acceptanceTraceFixture } from '../packages/shared/src/acceptance-trace.fixture'
import { acceptancePlanPath, compileNodeAcceptancePlan, digestExecutionJson, resolveApprovedCriteria, traceAcceptance, type TestEvidence } from '../packages/shared/src/index.ts'
import { runConfiguredTestCommand } from '../apps/desktop/electron/test-runner'

export const instruction = 'Change the desktop color to Green in color.cjs. Keep the web and no-argument defaults Blue. Change only the value of the desktop constant.'
export const errorInstruction = 'In color.cjs change desktop from Blue to Green. For an unrecognized argument (including an empty string), keep the message but use console.error instead of console.log and set process.exitCode to 2 instead of 1. Keep web and missing argument defaults Blue. Preserve formatting and every other byte.'
export async function seed(errors = false) {
  const directory = new URL(errors ? '../docs/examples/acceptance/errors/' : '../docs/examples/acceptance/', import.meta.url)
  const original = await readFile(new URL('color.cjs', directory), 'utf8')
  const manifest = await readFile(new URL('.devflow/acceptance.json', directory), 'utf8')
  const green = original.replace("desktop = 'Blue'", "desktop = 'Green'")
  const fixed = errors ? green.replace("console.log('Unknown platform')", "console.error('Unknown platform')").replace('exitCode = 1','exitCode = 2') : green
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
