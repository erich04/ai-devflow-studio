// Standalone desktop reproduction. The legacy comparison uses a different
// confinement boundary and is deliberately not eligible for this mode.
import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import { contained, safeJson } from './workspace.mjs'
import { fileSha } from './study.mjs'

export function offlineTrial(directory, input) {
  const execution = input?.execution
  if (
    input?.engine !== 'native-v3' ||
    execution?.verifyRegression !== true ||
    execution.profile !== 'os_sandbox' ||
    execution.network !== 'none' ||
    execution.permissionMode !== 'ask' ||
    !Array.isArray(execution.commandRules) ||
    execution.commandRules.length ||
    input.output !== join(directory, 'run') ||
    input.repository !== join(directory, 'baseline') ||
    typeof input.offlinePackages !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(input.offlinePackages)
  )
    throw Error('Expected an isolated offline Native V3 trial with a pinned package kit')
}

export async function prepareNativeOffline({ input, directory, seed, host }) {
  offlineTrial(directory, input)
  if (
    process.platform !== 'darwin' ||
    (await realpath(directory)) !== directory ||
    (await realpath(seed)) !== seed
  )
    throw Error('Expected private Mac folders')
  const base = await contained(directory, input.repository)
  const lock = await safeJson(base, join(base, 'pnpm-lock.yaml'))
  const { prepareOfflinePackages } = await host('apps/desktop/electron/coding-dependency-seed.ts')
  const kit = await prepareOfflinePackages(seed, fileSha(lock))
  if (kit.digest !== input.offlinePackages) throw Error('Offline packages no longer match this lockfile')

  // Use the product's per-command Seatbelt profile. macOS rejects a different
  // nested Seatbelt profile. Prove the command cannot read the launcher, the
  // meter, or the package source before the first request.
  const { CodingCommandRunner } = await host('apps/desktop/electron/coding-command-runner.ts')
  const runner = new CodingCommandRunner(join(directory, 'isolation-check'))
  const probe = `const fs=require('node:fs')
 for(const name of process.argv.slice(1)){
   try{fs.readFileSync(name);process.exit(12)}
   catch(error){if(!['EPERM','EACCES'].includes(error.code))process.exit(13)}
 }
 fs.writeFileSync(process.env.TMPDIR+'/probe','ok',{flag:'wx'})`
  const forbidden = [
    join(process.cwd(), 'package.json'),
    join(input.roundRoot, 'round.json'),
    join(seed, 'bin/rg'),
  ]
  await runner.start(
    'probe',
    {
      executable: process.execPath,
      args: ['-e', probe, ...forbidden],
      timeoutMs: 15000,
      profile: { kind: 'os_sandbox', network: 'none' },
    },
    base,
  )
  const result = await runner.wait('probe')
  if (
    result.status !== 'passed' ||
    result.sandbox?.backend !== 'seatbelt' ||
    result.temporaryCleanupStatus !== 'completed'
  )
    throw Error('Isolated command preflight failed')
  return async (directory, signal) => {
    const dest = await contained(input.output, directory)
    await kit.stage(dest, signal)
  }
}
