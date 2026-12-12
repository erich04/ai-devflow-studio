import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { ARCHIVE_NEEDLE_LIMIT, validateConversationReadSource, readOnlyToolFields, readOnlyToolLimitMax, redactSensitiveText, parseKnowledgeSearchArgs, validateKnowledgeReadArgs } from '@ai-devflow/shared'
import { normalizeInvestigationPolicy } from './investigation-policy.js'

const fields = readOnlyToolFields

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** A temporary capability: neither project identity nor conversation history is a tool argument. */
export async function createWorkbenchMcpBridge(input: {
  query(name: string, args: Record<string, unknown>): Promise<unknown>
  signal: AbortSignal
  maxQueries?: number
}) {
  const maxQueries = input.maxQueries ?? normalizeInvestigationPolicy().maxToolCalls
  if (!Number.isSafeInteger(maxQueries) || maxQueries < 0 || maxQueries > normalizeInvestigationPolicy({ maxSteps: 60 }).maxToolCalls) {
    throw new Error('无效的调查查询额度。')
  }
  const token = randomBytes(32).toString('hex')
  const authorization = Buffer.from(`Bearer ${token}`)
  let queries = 0
  let inFlight = 0
  let closing: Promise<void> | undefined
  let expectedHost = ''
  function json(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(body))
  }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.origin !== undefined || request.headers.host !== expectedHost) { json(response, 403, { error: 'forbidden' }); return }
      const received = Buffer.from(request.headers.authorization ?? '')
      if (received.length !== authorization.length || !timingSafeEqual(received, authorization)) { json(response, 401, { error: 'unauthorized' }); return }
      if (request.url !== '/mcp') { json(response, 404, { error: 'not_found' }); return }
      // Stateless Streamable HTTP: JSON replies only; no server-initiated SSE.
      if (request.method !== 'POST') { json(response, 405, { error: 'method_not_allowed' }); return }
      if (!request.headers['content-type']?.startsWith('application/json')) { json(response, 415, { error: 'json_required' }); return }
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 16_384) { json(response, 413, { error: 'request_too_large' }); return }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      let payload: Record<string, unknown> | undefined
      try { payload = object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { /* handled below */ }
      const id = payload?.id
      const error = (code: number, message: string) => json(response, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } })
      const result = (value: unknown) => json(response, 200, { jsonrpc: '2.0', id, result: value })
      if (!payload || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') { error(-32600, 'Invalid Request'); return }
      if (id === undefined) { response.writeHead(202); response.end(); return }
      if (typeof id !== 'string' && typeof id !== 'number') { error(-32600, 'Invalid ID'); return }
      if (payload.method === 'initialize') {
        result({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'devflow-workbench', version: '1.0.0' } }); return
      }
      if (payload.method === 'ping') { result({}); return }
      if (payload.method === 'tools/list') {
        result({ tools: Object.entries(fields).filter(([, definition]) => definition.listed !== false).map(([name, definition]) => ({ name, description: definition.description,
          inputSchema: { type: 'object', additionalProperties: false, required: definition.required,
            ...(name === 'knowledge_read' ? { anyOf: [{ required: ['path'] }, { required: ['sourceRef', 'expectedDigest'] }] } : {}),
            properties: Object.fromEntries([...definition.required, ...definition.optional].map((key) => [key,
              key === 'offset' ? { type: 'integer', minimum: 0 } : key === 'limit' ? { type: 'integer', minimum: 1, maximum: readOnlyToolLimitMax(name) } : { type: 'string', maxLength: key === 'needle' ? ARCHIVE_NEEDLE_LIMIT : name === 'knowledge_search' && key === 'query' ? 2048 : 500 }])) },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: name === 'knowledge_search' || name === 'memory_search' },
        })) }); return
      }
      if (payload.method !== 'tools/call') { error(-32601, 'Method not found'); return }
      const params = object(payload.params)
      const name = typeof params?.name === 'string' ? params.name : ''
      const definition = Object.hasOwn(fields, name) ? fields[name] : undefined
      const args = object(params?.arguments ?? {})
      if (!definition || !args || Object.keys(args).some((key) => ![...definition.required, ...definition.optional].includes(key))
        || definition.required.some((key) => typeof args[key] !== 'string' || !(args[key] as string).trim())
        || Object.entries(args).some(([key, value]) => key === 'offset'
          ? !Number.isSafeInteger(value) || Number(value) < 0
          : key === 'limit' ? !Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > readOnlyToolLimitMax(name)
          : typeof value !== 'string' || value.length > (name === 'knowledge_search' && key === 'query' ? 2048 : 500) || value.includes('\0'))) {
        error(-32602, 'Invalid tool arguments'); return
      }
      try {
        if (name === 'conversation_read') validateConversationReadSource(args)
        if (name === 'knowledge_search') parseKnowledgeSearchArgs(args)
        if (name === 'knowledge_read') validateKnowledgeReadArgs(args)
      } catch { error(-32602, 'Invalid tool arguments'); return }
      const failed = () => result({ isError: true, content: [{ type: 'text', text: '本次查询未完成、已停止或达到本轮上限。请检查参数，必要时稍后重试。' }] })
      if (input.signal.aborted || queries >= maxQueries || inFlight >= 4) { failed(); return }
      queries++; inFlight++
      try {
        const value = await input.query(name, args)
        if (input.signal.aborted) { failed(); return }
        const text = redactSensitiveText(JSON.stringify(value) ?? 'null').value
        result({ content: [{ type: 'text', text: text.length > 24_000 ? JSON.stringify({ truncated: true, excerpt: text.slice(0, 22_000) }) : text }] })
      } catch { failed() }
      finally { inFlight-- }
    })().catch(() => { if (!response.headersSent) json(response, 400, { error: 'invalid_request' }); else response.end() })
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('会话查询服务无法启动。') }
  expectedHost = `127.0.0.1:${address.port}`
  return {
    url: `http://${expectedHost}/mcp`, headers: { Authorization: `Bearer ${token}` },
    close() {
      closing ??= new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
      return closing
    },
  }
}
