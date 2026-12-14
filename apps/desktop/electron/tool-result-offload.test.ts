// @vitest-environment node
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createOpenAiCompatibleAgentProvider, validateNativeHistory } from '@ai-devflow/shared'
import { codingHarnessFixture } from './native-coding-test-fixture'
import { codingHistory } from './native-coding-context'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { offloadToolResults, persistedOutputFile } from './tool-result-offload'
let storageDir: string
beforeEach(async () => { storageDir = await mkdtemp(path.join(os.tmpdir(), 'devflow-offload-')) })
afterEach(async () => { await rm(storageDir, { recursive: true, force: true }) })
const output = (name: string, size: number) => ({ name, toolCallId: name, content: name[0]!.repeat(size) })
it('persists exact UTF-8 bytes and lines before append; retries publish only complete identical files', async () => {
  const content = 'HEAD\n' + '中🙂'.repeat(8000) + '\nTAIL', session = '../../foreign', call = '../../../tmp/a'
  const original = Object.freeze({ name: 'test', toolCallId: call, content })
  const run = () => offloadToolResults(session, [original], { storageDir, previewBytes: 40 })
  const [a, b] = await Promise.all([run(), run()])
  expect(a).toEqual(b)
  const result = a[0]!, ref = result.ref!, digest = createHash('sha256').update(content).digest('hex')
  expect(ref).toMatchObject({ sha256: digest, bytes: Buffer.byteLength(content), lines: 3 })
  expect(result.content.startsWith('HEAD\n')).toBe(true)
  expect(result.content).toContain('TAIL\n<persisted-output path="' + ref.path + '" bytes="' + Buffer.byteLength(content) + '" sha256="' + digest + '" />')
  expect(result.content).not.toContain('�')
  expect(original.content).toBe(content)
  const file = persistedOutputFile(storageDir, session, ref.path)
  expect(path.relative(storageDir, file).split(path.sep).join('/')).toBe(ref.path)
  expect(await readdir(path.dirname(file))).toEqual([path.basename(file)])
  expect(() => persistedOutputFile(storageDir, 'other', ref.path)).toThrow()
  expect(() => persistedOutputFile(storageDir, session, '../escape')).toThrow()
  await expect(offloadToolResults(session, [{ ...original, content: content + 'changed' }], { storageDir })).rejects.toThrow('Conflicting')
  expect(await readFile(file, 'utf8')).toBe(content)
})
it('enforces individual overrides and the aggregate cap in descending size order without moving calls', async () => {
  const inputs = [output('small', 1000), output('middle', 2000), output('largest', 4200), output('special', 1800)]
  const results = await offloadToolResults('s', inputs, { storageDir, aggregateBytes: 5000, thresholds: { special: 1200 }, previewBytes: 50 })
  expect(results.map(x => x.name)).toEqual(inputs.map(x => x.name))
  expect(results.filter(x => x.ref).map(x => x.name)).toEqual(['largest', 'special'])
  expect(results.reduce((sum, x) => sum + Buffer.byteLength(x.content), 0)).toBeLessThanOrEqual(5000)
  expect((await offloadToolResults('s', [output('boundary', 16384)], { storageDir }))[0]?.ref).toBeUndefined()
})
it('keeps readbacks inline even when they alone exceed the aggregate limit', async () => {
  const inputs = ['read_file', 'read_history', 'read_file_slice', 'repo_read', 'conversation_read'].map(name => output(name, 70000))
  expect(await offloadToolResults('s', inputs, { storageDir, perToolBytes: 1, aggregateBytes: 2 })).toEqual(inputs)
  expect(await readdir(storageDir)).toEqual([])
})

it('runs offload, file readback and a single provider-rejected overflow recovery through the coding executor', async () => {
  let count = 0, reference = ''
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const wire = JSON.parse(Buffer.concat(chunks).toString())
    count++
    if (count === 4) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'context_length_exceeded' } }))
      return
    }
    let name = 'report_blocked', args: Record<string, unknown> = { reason: 'Completed the readback and recorded the context boundary.' }
    if (count === 1) { name = 'glob_files'; args = { pattern: 'inventory-*.ts', limit: 100 } }
    if (count === 2) {
      const content = String(wire.messages.at(-1).content.at(-1).content)
      reference = /<persisted-output path="([^"]+)"/u.exec(content)?.[1] ?? ''
      name = 'read_file'; args = { path: reference }
    }
    if (count === 3) { name = 'read_file'; args = { path: 'value.ts' } }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'wire-' + count, name, input: args }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing loopback address')
  const wire = createOpenAiCompatibleAgentProvider({ wireProtocol: 'anthropic_messages', model: 'fixture', apiKey: 'local', baseUrl: 'http://127.0.0.1:' + addr.port })
  const fixture = await codingHarnessFixture(wire.completeNativeConversation!, undefined, { serializeNativeRequest: wire.serializeNativeRequest! }, undefined, {
    // Search pages now stop before the offload boundary. A real file listing
    // can still cross it without changing the production or readback limits.
    baselineFiles: Object.fromEntries(Array.from({ length: 96 }, (_, i) => [
      `inventory-${i}-${'public-module-'.repeat(6)}.ts`, 'export {}\n',
    ])),
  })
  try {
    await fixture.authorize(); await fixture.executor.settled('coding')
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(count).toBe(5)
    expect(reference).toMatch(/^\.devflow-output\//u)
    expect(session.toolReceipts.map(r => r.name)).toEqual(['glob_files', 'read_file', 'read_file'])
    expect(session.toolReceipts[0]!.result).toMatchObject({ totalFiles: 96, returned: 96 })
    const original = JSON.stringify(session.toolReceipts[0]!.result)
    expect(Buffer.byteLength(original)).toBeGreaterThan(16384)
    expect(session.toolReceipts[1]!.result).toMatchObject({ content: original.slice(0, 16000), nextOffset: 16000 })
    expect(session.compactions.at(-1)?.projection?.receipt).toMatchObject({ mode: 'reactive', boundary: 'reactive_overflow' })
    const active = codingHistory(session)
    validateNativeHistory(active)
    expect(active.filter(m => m.role === 'tool').map(m => m.tool_call_id)).toEqual(['wire-3', 'wire-5'])
    expect(session.transcript.filter(m => m.role === 'tool')).toHaveLength(4)
    await fixture.executor.harness!.command({ protocolVersion: 2, type: 'steer', codingRunId: 'coding', commandId: 'manual',
      expectedVersion: (await fixture.get()).snapshot.version, text: '/compact' }, async () => {})
    await fixture.executor.settled('coding')
    const afterManual = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(afterManual.compactions.at(-1)?.projection?.receipt.boundary).toBe('manual_compact')
    expect(afterManual.transcript).toEqual(session.transcript)
    expect(count).toBe(5)
  } finally {
    await fixture.executor.shutdown(); await fixture.store.close(); await rm(fixture.root, { recursive: true, force: true })
    server.close(); await once(server, 'close')
  }
}, 20000)
