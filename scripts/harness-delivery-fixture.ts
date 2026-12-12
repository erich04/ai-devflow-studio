import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { acceptancePlanPath } from '../packages/shared/src/index.ts'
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
