/** node --import tsx scripts/replay-native-recovery.mjs
 * Replay only the synthetic programs and tests. Never opens a provider. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodingCommandRunner } from '../apps/desktop/electron/coding-command-runner.ts'

const sample = JSON.parse(await readFile(new URL('../docs/validation/2026-12-13-native-recovery/example.json', import.meta.url), 'utf8'))
const root = await mkdtemp(join(tmpdir(), 'native-recovery-'))
const runner = new CodingCommandRunner(join(root, 'commands'))
const variants = ['base', 'candidate', 'mutant', 'external']
try {
  assert.equal(sample.trials.length, 2)
  for (const [index, trial] of sample.trials.entries()) {
    for (const [i, version] of variants.entries()) {
      const id = 'trial-' + index + '-' + version
      const cwd = join(root, id)
      await mkdir(join(cwd, 'src'), { recursive: true })
      await mkdir(join(cwd, 'test'))
      await writeFile(join(cwd, 'package.json'), sample.baseline['package.json'])
      let removed = 0
      for (const source of ['panel.js', 'search.js']) {
        const file = 'src/' + source
        let text = version === 'base' ? sample.baseline[file] : trial.sources[source]
        if (version === 'mutant') {
          text = text.replace(/if \((?:request|requestId) !== latestRequest\) return/gu, () => {
            removed++
            return ''
          })
        }
        await writeFile(join(cwd, file), text)
      }
      if (version === 'mutant') assert.equal(removed, 2)
      const test = version === 'external' ? 'external.test.js' : 'test/generated.test.js'
      await writeFile(join(cwd, test), version === 'external' ? sample.judge : trial.test)
      await runner.start(id, { executable: 'node', args: ['--test', '--test-reporter=tap', test],
        timeoutMs: 20000, profile: { kind: 'os_sandbox', network: 'none' } }, cwd)
      const receipt = await runner.wait(id)
      const log = (await runner.read(id, 0, 60000, { publicLog: true })).output
      const result = { state: receipt.status, passed: Number(log.match(/^# pass (\d+)$/mu)?.[1]),
        failed: Number(log.match(/^# fail (\d+)$/mu)?.[1]), assertions: log.match(/ERR_ASSERTION/gu)?.length ?? 0 }
      assert.deepEqual(result, trial.expect[i], id)
      if (version === 'mutant') assert.ok(result.assertions > 0)
      console.log(id, result)
    }
  }
} finally {
  await runner.cancelAll()
  await rm(root, { recursive: true, force: true })
}
