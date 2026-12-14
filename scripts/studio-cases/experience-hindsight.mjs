import { strict as assert } from 'node:assert'
import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isolatedIndex } from './experience-index.mjs'
import { writeFile } from 'node:fs/promises'
import { createHindsightClient, HINDSIGHT_PROTOCOL } from '../../apps/desktop/electron/hindsight-client.ts'
import { experienceIntent, matchingExperiences } from '../../apps/desktop/electron/harness/experience-catalog.ts'
import { experienceCases } from './experience-controls.ts'

const bank = 'df-fixture-search',
  other = 'df-fixture-other'
const inputs = experienceCases.map((c) => ({
  id: c.id,
  content: c.incident + ' ' + c.mitigation,
  instruction: c.instruction,
}))
const docs = [
  ...inputs,
  { id: 'release', content: '发布到预览环境请先构建安装包，记录签名和版本号。' },
  { id: 'style', content: '首页的搜索框背景色改为深灰色，鼠标悬停时显示高亮。' },
  { id: 'print', content: '打印账单的行距在窄屏变小，需要设置最小行高。' },
]
const cross = { id: 'foreign', content: inputs[0].content + ' 仅属于另一个应用。' }
const digest = (doc) => createHash('sha256').update(doc.content).digest('hex')
async function save(client, bank, doc) {
  const operationId = randomUUID()
  await client.retainDocument(bank, {
    operationId,
    documentId: doc.id,
    content: doc.content,
    context: 'Engineering log',
    tags: ['source:commit'],
    timestamp: '2026-01-01T00:00:00.000Z',
    metadata: { df_document: doc.id, df_digest: digest(doc), df_policy: 'synthetic' },
  })
  for (let i = 0; i < 70; i++) {
    await delay(500)
    const state = await client.operation(bank, operationId)
    if (state === 'completed') return
    assert(!['cancelled', 'failed'].includes(state), 'retain failed: ' + state)
  }
  throw Error('operation timeout')
}

async function exercise({ endpoint, fetcher }) {
  const client = createHindsightClient({ endpoint, fetcher, timeoutMs: 30000 })
  for (const key of [bank, other]) {
    await client.configureBank(key, [], 'chunks')
    const r = await fetcher(endpoint + '/v1/default/banks/' + key + '/config', {
      method: 'PATCH',
      body: JSON.stringify({ updates: { enable_graph_retrieval: false, enable_reranking: false } }),
    })
    assert(r.ok)
    assert.deepEqual(await client.memoryRetrieval(key), { graph: false, reranking: false })
  }
  await save(client, other, cross)
  for (const doc of docs) await save(client, bank, doc)
  async function recall(key, query) {
    const expected = key === bank ? docs : [cross]
    const rows = await client.recallMemories(key, { query, maxTokens: 512, preferObservations: false })
    for (const r of rows) {
      const original = expected.find((d) => d.id === r.documentId)
      assert(original, 'unexpected document ' + r.documentId)
      assert.equal(r.text.trim(), original.content)
      assert.deepEqual(r.revision, { document: original.id, digest: digest(original), policy: 'synthetic' })
    }
    return rows
  }
  const ranking = []
  for (const { instruction, id } of inputs) {
    const rows = await recall(bank, experienceIntent(instruction))
    const top = rows.slice(0, 3)
    const probes = matchingExperiences(
      instruction,
      top.map((r) => r.text),
    )
    const rank = rows.findIndex((r) => r.documentId === id) + 1
    ranking.push({ id, rank: rank || null, top: top.map((r) => r.documentId), risks: probes.map((p) => p.risk) })
    assert(rank && rank <= 3 && probes.some((p) => p.incident && p.mitigation), JSON.stringify(ranking))
  }
  const english = 'How can the autocomplete results revert to a previous query when a network call finishes late?'
  const translated = (await recall(bank, english)).map((r) => r.documentId)
  assert(translated.slice(0, 3).includes('search'), JSON.stringify(translated))
  await client.deleteDocument(bank, 'search')
  const after = await recall(bank, experienceIntent(inputs[0].instruction))
  assert(after.length > 0 && after.every((x) => x.documentId !== 'search'))
  const separate = await recall(other, english)
  assert.deepEqual(
    separate.map((x) => x.documentId),
    ['foreign'],
  )
  return {
    ranking,
    english,
    translated,
    afterDelete: after.map((x) => x.documentId),
    otherAfterDelete: separate.map((x) => x.documentId),
  }
}
const output = process.argv[2]
assert(output, 'supply an unused output path')
const index = await isolatedIndex()
try {
  const result = await exercise(index)
  const report = {
    version: 1,
    image: index.image,
    imageId: index.imageId,
    platform: index.platform,
    api: HINDSIGHT_PROTOCOL.version,
    embedding: index.embedding,
    extraction: 'chunks',
    llm: false,
    network: 'none',
    reranking: false,
    graph: false,
    synthetic: true,
    documents: docs.length,
    ...result,
  }
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(result))
} finally {
  await index.close()
}
