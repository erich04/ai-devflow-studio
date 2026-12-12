// Local fixture only. Mounted read-only for the optional Compose experiment.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { startCloudWorkerDaemon, cloudWorkerConfig } from '../apps/worker/src/daemon.ts'

export function createDeliveryModel(credential: string) {
  let calls = 0
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = Buffer.concat(chunks).toString()
    assert.equal(req.headers.authorization, 'Bearer ' + credential)
    assert(!body.includes('private-label') && !body.includes(credential))
    // First claim completion without an edit. The host must ask for a repair.
    const edit = ++calls === 2
    if (edit) assert(body.includes('AC1.1') && body.includes('AC3.1'))
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({
      model:'deepseek-v4-flash',usage:{prompt_tokens:30,completion_tokens:15,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:30},
      choices:[{finish_reason:edit?'tool_calls':'stop',message:{role:'assistant',content:edit?null:'Complete.',
        ...(edit && {tool_calls:[{type:'function',id:'edit',function:{name:'write_file',
          arguments:JSON.stringify({path:'src/labels.py',content:'import sys\nlabel = sys.argv[1].strip()\nif not label:\n    print("Empty label", file=sys.stderr)\n    sys.exit(2)\nprint(label)\n'})}}]})}}] }))
  })
  return { server, count: () => calls }
}

async function exerciseWorker() {
  // Use normal worker config and transport. The only substitute is the model
  // upstream on loopback, a dependency which the production CLI cannot set.
  const config = cloudWorkerConfig()
  assert(config.deliveryRoot === '/delivery' && config.sandboxMode === 'docker' && config.budgetEnabled && !config.internalProxyNetwork)
  const credential = process.env.DEEPSEEK_API_KEY
  assert(credential && credential.startsWith('fixture-'))
  const { server, count } = createDeliveryModel(credential)
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    let resolve!: (outcome: string) => void
    let reject!: (error: Error) => void
    const done = new Promise<string>((ok, fail) => { resolve = ok; reject = fail })
    const worker = await startCloudWorkerDaemon({ ...config, testUpstreamOverrides: { deepseek: 'http://127.0.0.1:' + address.port },
      onEvent(event) { if (event.outcome !== 'idle') resolve(event.outcome) } })
    const deadline = setTimeout(() => reject(new Error('No job settlement')), 185_000)
    try {
      const state = await done
      assert.equal(state, 'completed', 'Worker ' + state + ' after ' + count() + ' model requests')
      assert.equal(count(), 3)
    } finally { clearTimeout(deadline); await worker.stop() }
  } finally { server.close() }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await exerciseWorker()
