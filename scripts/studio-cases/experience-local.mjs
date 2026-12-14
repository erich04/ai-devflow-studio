// Local-only paired crossover. No default invocation, no provider token and no
// project supplied by the operator. The server gets just the synthetic fixture.
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, writeFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createOpenAiCompatibleAgentProvider } from '../../packages/shared/src/index.ts'
import { experienceCases, schedule } from './experience-controls.ts'
import { pairedResults } from './experience-pairs.ts'
import { exerciseMemory, nodeProblems } from './experience-experiment.mts'
import { fileSha, sha, readJson } from '../repository-evaluation/study.mjs'
import { withLoopback, settings, weights } from '../repository-evaluation/local-server.mjs'
import { model, transportBody, localEndpoint } from '../repository-evaluation/local-driver.mjs'
const root = fileURLToPath(new URL('../../', import.meta.url))
const executable = '/opt/homebrew/bin/llama-server'
const encode = (value) => JSON.stringify(value, null, 2) + '\n'
const save = (file, value) => writeFile(file, encode(value), { mode: 0o600, flag: 'wx' })
function implementation() {
  const entries = []
  for (const path of [
    'apps/desktop/electron',
    'packages/shared/src',
    'scripts/studio-cases',
    'scripts/repository-evaluation',
  ]) {
    for (const name of readdirSync(join(root, path), { recursive: true })) {
      if (!/\.[cm]?[jt]sx?$/u.test(name) || /\.test\./u.test(name)) continue
      if (path.endsWith('studio-cases') && !name.startsWith('experience-')) continue
      if (
        path.endsWith('repository-evaluation') &&
        !['local-driver.mjs', 'local-server.mjs', 'study.mjs'].includes(name)
      )
        continue
      entries.push(path + '/' + name)
    }
  }
  return sha(JSON.stringify(entries.sort().map((path) => [path, fileSha(join(root, path))])))
}
function protocol() {
  return {
    version: 2,
    node: process.version,
    model,
    settings,
    weights,
    executable: fileSha(executable),
    sources: implementation(),
    fixtures: sha(encode(experienceCases)),
    order: schedule(),
    limits: { calls: 32, output: 16384, inferenceWindowMs: 300000 },
    temperature: 0.2,
    treatment: 'same incident and mitigation text, with or without machine-readable fact boundaries',
    scoring:
      'approved delivery with external behavior pass and same added suite failing by assertion on original then passing on delivery',
  }
}
export function verifyPairArchive(archive) {
  const { plan, digest, rows, summary } = archive
  if (
    ![1, 2].includes(plan.version) ||
    sha(encode(plan)) !== digest ||
    !isDeepStrictEqual(plan.order, schedule()) ||
    plan.fixtures !== sha(encode(experienceCases)) ||
    !isDeepStrictEqual(summary, pairedResults(rows))
  )
    throw Error('Changed paired data')
  for (const row of rows) {
    if (
      plan.version === 2 &&
      (!Array.isArray(row.preflights) ||
        row.preflights.length > row.authors ||
        !Array.isArray(row.preflightProblems) ||
        row.preflightProblems.length !== row.preflights.filter((s) => s === 'invalid').length ||
        row.preflightProblems.some((p) => !nodeProblems.includes(p)) ||
        row.preflights.some((s) => !['valid', 'invalid', 'unavailable'].includes(s)) ||
        (row.delivered && row.preflights.at(-1) !== 'valid') ||
        (row.firstWriteStep !== null &&
          (!Number.isSafeInteger(row.firstWriteStep) ||
            row.firstWriteStep < 1 ||
            row.firstWriteStep > row.actions.length)))
    )
      throw Error('Mismatched verification or first change')
    if (
      row.plan !== digest ||
      row.wireCalls < 1 ||
      row.wireCalls > plan.limits.calls ||
      row.guidanceObserved !== (row.variant === 'guided' && row.historyObserved) ||
      (!row.historyObserved && (row.authors !== row.calls || row.delivered)) ||
      row.incomplete > row.wireCalls ||
      row.incomplete < 0 ||
      !Number.isSafeInteger(row.incomplete)
    )
      throw Error('Mismatched observation')
    if (
      row.behavior !== Boolean(row.hidden?.passed && row.hidden.stable) ||
      row.distinguishes !==
        Boolean(
          row.before?.reproduced &&
            row.before.stable &&
            row.after?.passed &&
            row.after.stable &&
            row.before.total === row.after.total &&
            row.before.signature === row.after.signature,
        )
    )
      throw Error('Mismatched program score')
  }
  return summary
}
async function trial(entry, plan, digest, modelFile, log) {
  return withLoopback({ executable, modelFile, log }, (target) => exerciseWire(entry, plan, digest, target))
}

export async function exerciseWire(entry, plan, digest, { port, key }) {
  const c = experienceCases.find((test) => test.id === entry.id)
  const endpoint = localEndpoint(port)
  let wireCalls = 0,
    incomplete = 0,
    historyObserved = false,
    guidanceObserved = false
  const deadline = AbortSignal.timeout(plan.limits.inferenceWindowMs)
  const provider = createOpenAiCompatibleAgentProvider({
    id: 'loopback-experience',
    name: 'On-device',
    model,
    apiKey: key,
    baseUrl: endpoint,
    wireProtocol: 'chat_completions',
    structuredRequestTimeoutMs: 180000,
    fetcher: async (url, init) => {
      const request = JSON.parse(transportBody(endpoint, url, String(init.body), plan.limits.output))
      request.seed = entry.seed
      const text = JSON.stringify(request.messages)
      if (text.includes(c.incident) && text.includes(c.mitigation)) {
        historyObserved = true
        guidanceObserved ||=
          text.includes('deliveryRequirements') && text.includes('probes') && text.includes('experiment')
      }
      if (wireCalls >= plan.limits.calls) throw Error('Request limit')
      deadline.throwIfAborted()
      wireCalls++
      try {
        const response = await fetch(url, {
          ...init,
          body: JSON.stringify(request),
          redirect: 'error',
          signal: init.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
        })
        if (!response.ok) throw Error('Server failed')
        // Consume the response inside the deadline and record interrupted calls.
        return new Response(await response.arrayBuffer(), {
          headers: { 'content-type': 'application/json' },
          status: response.status,
        })
      } catch (error) {
        incomplete++
        throw error
      }
    },
  })
  const row = await exerciseMemory(c, entry.variant, provider.completeNativeConversation, provider)
  return { ...entry, ...row, plan: digest, wireCalls, incomplete, historyObserved, guidanceObserved }
}

async function main([command, output, digest, modelFile, ...other]) {
  if (command === 'report' && output && !digest) return console.log(verifyPairArchive(readJson(output)))
  if (
    process.platform !== 'darwin' ||
    !output ||
    !/^(?:\/private\/tmp\/)(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(output)
  )
    throw Error('Choose a private temporary folder')
  const file = join(output, 'plan.json')
  if (command === 'freeze' && !digest) {
    const plan = protocol()
    await mkdir(output, { mode: 0o700 })
    await save(file, plan)
    return console.log(fileSha(file))
  }
  if (
    command !== 'run' ||
    !digest ||
    !modelFile ||
    other.length ||
    (await realpath(output)) !== output ||
    fileSha(file) !== digest
  )
    throw Error('Expected run OUT DIGEST MODEL')
  const plan = readJson(file)
  if (!isDeepStrictEqual(protocol(), plan)) throw Error('Protocol changed, start a separate series')
  const rows = []
  for (const [i, entry] of plan.order.entries()) {
    const dest = join(output, 'result-' + i + '.json')
    if (!existsSync(dest)) {
      await save(join(output, 'started-' + i + '.json'), { ...entry, digest })
      const row = await trial(entry, plan, digest, modelFile, join(output, 'server-' + i + '.log'))
      await save(dest, row)
    }
    const row = readJson(dest)
    if (row.plan !== digest || row.id !== entry.id || row.seed !== entry.seed || row.variant !== entry.variant)
      throw Error('Entry mismatch')
    rows.push(row)
    console.log(
      entry.id,
      entry.variant,
      entry.seed,
      row.status,
      row.wireCalls,
      row.behavior,
      row.distinguishes,
      row.historyObserved,
      row.guidanceObserved,
    )
  }
  const archive = { plan, digest, rows, summary: pairedResults(rows) }
  verifyPairArchive(archive)
  await save(join(output, 'results.json'), archive)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2))
