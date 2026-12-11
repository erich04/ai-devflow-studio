import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isTenantIdentifier } from '@ai-devflow/shared'
import { authorizeProjectAction, restrictPrincipal, TenantAccessError, type TenantSecurityRepository } from '../auth/authorize-project-action'
import type { RequestPrincipal } from '../auth/request-auth'

type TenantEventInput = { orgId: string; projectId?: string; type: string; payload: unknown }
export type TenantEvent = TenantEventInput & { id: string }
type Listener = (event: TenantEvent) => void
type Subscription = { lastEventId?: string; projectId?: string; canRead?: (projectId: string | undefined) => boolean }
type Channel = { ring: TenantEvent[]; sequence: number; listeners: Set<Listener> }

export class TenantEventBus {
  private readonly channels = new Map<string, Channel>()
  private readonly epoch = randomUUID()
  constructor(private readonly capacity = 200) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10_000) throw new Error('Invalid replay capacity')
  }
  private channel(orgId: string) {
    if (!isTenantIdentifier(orgId)) throw new Error('Invalid event tenant')
    let channel = this.channels.get(orgId)
    if (!channel) {
      channel = { ring: [], sequence: 0, listeners: new Set() }
      this.channels.set(orgId, channel)
    }
    return channel
  }
  publish(input: TenantEventInput) {
    if (!/^[a-z][a-z0-9_.-]{0,100}$/.test(input.type) || (input.projectId !== undefined && !isTenantIdentifier(input.projectId)))
      throw new Error('Invalid event')
    const channel = this.channel(input.orgId)
    const seq = ++channel.sequence
    const event = { ...structuredClone(input), id: this.epoch + ':' + input.orgId + ':' + seq }
    channel.ring[(seq - 1) % this.capacity] = event
    for (const listener of channel.listeners) listener(structuredClone(event))
    return event.id
  }
  subscribe(orgId: string, listener: Listener, options: Subscription | string = {}) {
    const { lastEventId, projectId, canRead } = typeof options === 'string' ? { lastEventId: options } : options
    const channel = this.channel(orgId)
    const deliver: Listener = event => {
      if ((projectId === undefined || event.projectId === projectId) && (!canRead || canRead(event.projectId))) listener(event)
    }
    const prefix = this.epoch + ':' + orgId + ':'
    if (lastEventId?.startsWith(prefix)) {
      const after = Number(lastEventId.slice(prefix.length))
      if (Number.isSafeInteger(after) && after > 0 && after <= channel.sequence) {
        for (let i = Math.max(after, channel.sequence - channel.ring.length); i < channel.sequence; i++)
          deliver(structuredClone(channel.ring[i % this.capacity]!))
      }
    }
    channel.listeners.add(deliver)
    return () => {
      channel.listeners.delete(deliver)
      if (!channel.sequence && !channel.listeners.size && this.channels.get(orgId) === channel) this.channels.delete(orgId)
    }
  }
}

export async function handleEventStreamRequest(req: IncomingMessage, res: ServerResponse, options: {
  principal: RequestPrincipal | null; repository: TenantSecurityRepository; bus: TenantEventBus; keepaliveMs?: number
}): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (req.method !== 'GET' || url.pathname !== '/api/events/stream') return false
  const keepaliveMs = options.keepaliveMs ?? 15_000
  if (!Number.isSafeInteger(keepaliveMs) || keepaliveMs < 1 || keepaliveMs > 3_600_000) throw new Error('Invalid keepalive interval')
  const projectId = url.searchParams.get('projectId')
  let verified: Awaited<ReturnType<typeof authorizeProjectAction>>
  try {
    if (url.searchParams.getAll('projectId').length > 1 || url.searchParams.getAll('orgId').length > 1)
      throw new TenantAccessError(400, 'bad_request', 'Duplicate stream parameter')
    const targetOrgId = url.searchParams.get('orgId')
    verified = await authorizeProjectAction(options.repository, options.principal, projectId, 'read',
      targetOrgId === null ? {} : { targetOrgId })
  } catch (error) {
    if (!(error instanceof TenantAccessError)) throw error
    res.writeHead(error.status === 404 ? 403 : error.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: error.status === 404 ? 'forbidden' : error.code }))
    return true
  }
  if (req.destroyed || res.destroyed) return true
  const { session } = restrictPrincipal(options.principal!, verified)
  const projects = new Set(session.projectMemberships.map(m => m.projectId))
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no' })
  res.flushHeaders()
  // Disconnect a slow consumer before its socket can accumulate an unbounded queue.
  const write = (frame: string) => { if (!res.destroyed && !res.write(frame)) res.destroy() }
  const last = req.headers['last-event-id']
  const unsubscribe = options.bus.subscribe(verified.orgId, event => {
    write('id: ' + event.id + '\nevent: ' + event.type + '\ndata: ' + JSON.stringify(event.payload ?? null) + '\n\n')
  }, { ...(typeof last === 'string' && { lastEventId: last }), ...(projectId && { projectId }),
    canRead: id => projectId !== null || (!verified.credential && session.role === 'owner') || (id !== undefined && projects.has(id)) })
  const timer = setInterval(() => write(': keepalive\n\n'), keepaliveMs)
  timer.unref()
  const cleanup = () => {
    clearInterval(timer)
    unsubscribe()
    req.off('close', cleanup)
    res.off('close', cleanup)
  }
  req.once('close', cleanup)
  res.once('close', cleanup)
  if (res.destroyed) cleanup()
  return true
}
