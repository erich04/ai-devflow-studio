import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isTenantIdentifier } from '@ai-devflow/shared'
import { authorizeProjectAction, restrictPrincipal, TenantAccessError, type TenantSecurityRepository } from '../auth/authorize-project-action'
import type { RequestPrincipal } from '../auth/request-auth'

type TenantEventInput = { orgId: string; projectId?: string; type: string; payload: unknown }
export type TenantEvent = TenantEventInput & { id: string }
type Listener = (event: TenantEvent) => void
type Subscription = { lastEventId?: string; projectId?: string; canRead?: (projectId: string | undefined) => boolean }
type Channel = { epoch: string; ring: TenantEvent[]; sequence: number; listeners: Set<Listener> }
type BusLimits = { maxSubscribersPerOrg?: number; maxSubscribers?: number; maxIdleOrgs?: number }

export class TenantEventBus {
  private readonly channels = new Map<string, Channel>()
  private readonly idleOrgs = new Set<string>()
  private subscribers = 0
  private readonly limits: Required<BusLimits>
  constructor(readonly capacity = 200, limits: BusLimits = {}) {
    this.limits = { maxSubscribersPerOrg: 64, maxSubscribers: 1024, maxIdleOrgs: 128, ...limits }
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10_000 ||
        !Object.values(this.limits).every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid event bus limits')
  }
  private channel(orgId: string) {
    if (!isTenantIdentifier(orgId)) throw new Error('Invalid event tenant')
    let channel = this.channels.get(orgId)
    if (!channel) {
      channel = { epoch: randomUUID(), ring: [], sequence: 0, listeners: new Set() }
      this.channels.set(orgId, channel)
    }
    return channel
  }
  private retainIdle(orgId: string, channel: Channel) {
    if (channel.listeners.size) return
    this.idleOrgs.delete(orgId)
    if (!channel.sequence) { this.channels.delete(orgId); return }
    this.idleOrgs.add(orgId)
    if (this.idleOrgs.size > this.limits.maxIdleOrgs) {
      const oldest = this.idleOrgs.values().next().value!
      this.channels.delete(oldest)
      this.idleOrgs.delete(oldest)
    }
  }
  publish(input: TenantEventInput) {
    if (!/^[a-z][a-z0-9_.-]{0,100}$/.test(input.type) || (input.projectId !== undefined && !isTenantIdentifier(input.projectId)))
      throw new Error('Invalid event')
    const channel = this.channel(input.orgId)
    const seq = ++channel.sequence
    const event = { ...structuredClone(input), id: channel.epoch + ':' + input.orgId + ':' + seq }
    channel.ring[(seq - 1) % this.capacity] = event
    for (const listener of channel.listeners) {
      try { listener(structuredClone(event)) }
      catch { if (channel.listeners.delete(listener)) this.subscribers-- }
    }
    this.retainIdle(input.orgId, channel)
    return event.id
  }
  subscribe(orgId: string, listener: Listener, options: Subscription | string = {}) {
    const { lastEventId, projectId, canRead } = typeof options === 'string' ? { lastEventId: options } : options
    if (this.subscribers >= this.limits.maxSubscribers || (this.channels.get(orgId)?.listeners.size ?? 0) >= this.limits.maxSubscribersPerOrg)
      throw new TenantAccessError(429, 'subscriber_limit', 'Stream subscriber limit reached')
    const channel = this.channel(orgId)
    const deliver: Listener = event => {
      if ((projectId === undefined || event.projectId === projectId) && (!canRead || canRead(event.projectId))) listener(event)
    }
    const unsubscribe = () => {
      if (!channel.listeners.delete(deliver)) return
      this.subscribers--
      this.retainIdle(orgId, channel)
    }
    channel.listeners.add(deliver)
    this.subscribers++
    this.idleOrgs.delete(orgId)
    const prefix = channel.epoch + ':' + orgId + ':'
    try {
      if (lastEventId?.startsWith(prefix)) {
        const after = Number(lastEventId.slice(prefix.length))
        const end = channel.sequence
        if (Number.isSafeInteger(after) && after > 0 && after <= end) {
          for (let i = Math.max(after, end - channel.ring.length); i < end; i++)
            deliver(structuredClone(channel.ring[i % this.capacity]!))
        }
      }
    } catch (error) { unsubscribe(); throw error }
    return unsubscribe
  }
}

export async function handleEventStreamRequest(req: IncomingMessage, res: ServerResponse, options: {
  principal: RequestPrincipal | null; resolvePrincipal?: () => Promise<RequestPrincipal | null>
  repository: TenantSecurityRepository; bus: TenantEventBus; keepaliveMs?: number; signal?: AbortSignal
}): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (req.method !== 'GET' || url.pathname !== '/api/events/stream') return false
  const keepaliveMs = options.keepaliveMs ?? 15_000
  if (!Number.isSafeInteger(keepaliveMs) || keepaliveMs < 1 || keepaliveMs > 3_600_000) throw new Error('Invalid keepalive interval')
  const projectId = url.searchParams.get('projectId')
  const targetOrgId = url.searchParams.get('orgId')
  async function scope(principal: RequestPrincipal | null) {
    const verified = await authorizeProjectAction(options.repository, principal, projectId, 'read', targetOrgId === null ? {} : {targetOrgId})
    const { session } = restrictPrincipal(principal!, verified)
    const projects = new Set(session.projectMemberships.map(m => m.projectId))
    return { orgId: verified.orgId, userId: verified.actorId, canRead: (id?: string) => projectId !== null ? projectId === id :
      (!verified.credential && session.role === 'owner') || (id !== undefined && projects.has(id)) }
  }
  let current: Awaited<ReturnType<typeof scope>>
  let unsubscribe: (() => void) | undefined, timer: NodeJS.Timeout | undefined
  let closed = false, blocked = false, checking = false
  const pending: TenantEvent[] = []
  function cleanup() {
    if (closed) return
    closed = true
    clearInterval(timer)
    unsubscribe?.()
    pending.length = 0
    req.off('close', cleanup)
    res.off('close', cleanup)
    res.off('drain', drain)
    options.signal?.removeEventListener('abort', end)
  }
  function end() { if (!closed) { cleanup(); res.end() } }
  function write(frame: string) {
    if (!res.write(frame)) { blocked = true; res.once('drain', drain) }
  }
  function flush() {
    while (res.headersSent && !closed && !blocked && !checking && pending.length) {
      const event = pending.shift()!
      if (current.canRead(event.projectId)) write('id: ' + event.id + '\nevent: ' + event.type + '\ndata: ' + JSON.stringify(event.payload ?? null) + '\n\n')
    }
  }
  function drain() {
    blocked = false
    try { flush() } catch { cleanup(); res.destroy() }
  }
  async function keepalive() {
    if (checking || closed) return
    checking = true
    try {
      const principal = options.resolvePrincipal ? await options.resolvePrincipal() : options.principal
      const next = await scope(principal)
      if (closed) return
      if (next.orgId !== current.orgId || next.userId !== current.userId) { end(); return }
      current = next
      checking = false
      flush()
      if (!blocked) write(': keepalive\n\n')
    } catch { end() }
  }
  try {
    if (url.searchParams.getAll('projectId').length > 1 || url.searchParams.getAll('orgId').length > 1)
      throw new TenantAccessError(400, 'bad_request', 'Duplicate stream parameter')
    current = await scope(options.principal)
    if (req.destroyed || res.destroyed) return true
    if (options.signal?.aborted) throw new TenantAccessError(503, 'shutting_down', 'Server is shutting down')
    const last = req.headers['last-event-id']
    unsubscribe = options.bus.subscribe(current.orgId, event => {
      if (pending.length >= options.bus.capacity + 64) { cleanup(); res.destroy(); return }
      pending.push(event)
      try { flush() } catch { cleanup(); res.destroy() }
    }, { ...(typeof last === 'string' && { lastEventId: last }), canRead: id => current.canRead(id) })
    req.once('close', cleanup)
    res.once('close', cleanup)
    options.signal?.addEventListener('abort', end, { once: true })
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.flushHeaders()
    write(': connected\n\n')
    timer = setInterval(() => { void keepalive() }, keepaliveMs)
    timer.unref()
    flush()
  } catch (error) {
    cleanup()
    if (!(error instanceof TenantAccessError)) throw error
    res.writeHead(error.status === 404 ? 403 : error.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: error.status === 404 ? 'forbidden' : error.code }))
  }
  return true
}
