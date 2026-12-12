import { open } from 'node:fs/promises'
import path from 'node:path'
import { acceptanceFilesDigest, generatePublicNodeTests, loadBaseAcceptance, prepareAcceptance, verifyAcceptance } from '../apps/desktop/electron/acceptance-verification.ts'

const [action, input, target, ...rest] = process.argv.slice(2)
if (!input || !target || rest.length || !['generate','verify'].includes(action ?? '')) {
  throw new Error('delivery:tests generate <plan.json> <output.test.cjs> | verify <checkout> <full-base-commit>')
}
if (action === 'generate') {
  const file = await open(input, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 262144) throw new Error('Expected a bounded plan file')
    const receipt = await generatePublicNodeTests(JSON.parse(await file.readFile('utf8')), path.resolve(target))
    console.log(JSON.stringify(receipt, null, 2))
  } finally { await file.close() }
} else {
  const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
  if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image)) throw new Error('Set DEVFLOW_ACCEPTANCE_IMAGE to a locally available, digest-pinned Node image')
  const cwd = path.resolve(input)
  const deadline = AbortSignal.timeout(180_000)
  const base = await loadBaseAcceptance(cwd, target, deadline)
  if (!base) throw new Error('Commit .devflow/acceptance.json before starting development')
  const receipt = await verifyAcceptance(await prepareAcceptance(base, cwd), { kind: 'container', network:'none', image }, deadline)
  const after = await prepareAcceptance(base, cwd)
  const current = await acceptanceFilesDigest(after.candidate)
  if (receipt.candidateDigest !== current) throw new Error('Source changed during verification')
  console.log(JSON.stringify({ ...receipt, image }, null, 2))
  if (receipt.status !== 'passed') process.exitCode = 1
}
