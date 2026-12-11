// @vitest-environment node
import { createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { splitSqlStatements } from '../db/migrate'
import type { TeamDbRepositoryClient } from '../db/client'
import { TenantEventBus } from './event-stream-routes'
import { PostgresGitHubDeliveryStore, resolveGitHubWebhookRoute, type GitHubWebhookOptions } from './github-webhook-routes'

const secret = 'fixture-webhook-key'
const assignment = { orgId: 'org-a', projectId: 'p', actorId: 'service-user' }
const payload = { repository:{full_name:'Team/Repo'},installation:{id:42}, issue:{title:'Issue',body:'Issue text'},
  pull_request:{title:'PR',body:'PR text'},comment:{body:'Comment'}, orgId:'untrusted' }
const raw = Buffer.from(JSON.stringify(payload, null, 2) + '\n')
function request(event: string, body = raw) {
  return { method:'POST', pathname:'/api/webhooks/github', rawBody:body, headers:{
    'X-Hub-Signature-256':'sha256=' + createHmac('sha256',secret).update(body).digest('hex'),
    'X-GitHub-Event':event,'X-GitHub-Delivery':'delivery-one' } }
}
function fixture(results: unknown[][] = [[{}],[{}],[],[],[]]) {
  const calls: {sql:string;params:unknown[]}[] = []
  const query = async <T>(sql:string,params:unknown[]=[]) => {
    calls.push({sql,params})
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(sql)) return []
    const result = results.shift()
    if (!result) throw new Error('Database unavailable')
    return result as T[]
  }
  const db: TeamDbRepositoryClient = {query,checkout:async()=>({query,release:()=>{}}),close:async()=>{}}
  const options: GitHubWebhookOptions = { signingSecret:secret, bus:new TenantEventBus(), deliveries:new PostgresGitHubDeliveryStore(db),
    resolveAssignment: vi.fn(async (repo,id) => repo === 'team/repo' && id === '42' ? assignment : null) }
  const accept = vi.spyOn(options.deliveries,'accept')
  const event = vi.fn(), other = vi.fn()
  options.bus.subscribe('org-a',event,{projectId:'p'})
  options.bus.subscribe('org-b',other)
  return { options, calls, accept, event, other }
}

describe('signed GitHub ingress', () => {
  it.each([['issues','Issue','Issue text'],['issue_comment','Issue','Comment'],['pull_request','PR','PR text']])(
    'creates and audits %s in one tenant transaction, then publishes the committed request', async (kind,title,body) => {
      const {options,calls,accept,event,other} = fixture()
      const result = await resolveGitHubWebhookRoute(request(kind!),options)
      expect(result?.status).toBe(201)
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({ ...assignment, repository:'team/repo',installationId:'42',
        workRequest:expect.objectContaining({title,request:body,source:'github_webhook'}),payloadSha256:createHash('sha256').update(raw).digest('hex') }))
      const insert = calls.find(c => c.sql.includes('INSERT INTO work_requests'))!
      expect(insert.params.slice(1)).toEqual(['org-a','p',title,body,'service-user','github_webhook'])
      const audit = calls.find(c => c.sql.includes('INSERT INTO security_audit_events'))!
      expect(audit.params.slice(1,5)).toEqual(['org-a','service-user','p','delivery-one'])
      expect(calls.at(-1)?.sql).toBe('COMMIT')
      expect(event).toHaveBeenCalledWith(expect.objectContaining({type:'work_request.created',orgId:'org-a',projectId:'p',
        payload:{workRequestId:insert.params[0],source:'github_webhook'}}))
      expect(other).not.toHaveBeenCalled()
    })
  it('verifies exact bytes before parsing, mapping or answering pings', async () => {
    const { options, accept } = fixture()
    const ping = request('ping', Buffer.from('{}'))
    expect(await resolveGitHubWebhookRoute(ping,options)).toEqual({status:200,body:{ok:true,event:'ping'}})
    for (const signature of ['', 'sha256=xyz', 'sha1=abcd', 'sha256=' + '0'.repeat(64)]) {
      expect(await resolveGitHubWebhookRoute({...ping,headers:{...ping.headers,'X-Hub-Signature-256':signature}},options)).toMatchObject({status:401})
    }
    expect(await resolveGitHubWebhookRoute({...ping,headers:{}},options)).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute({...ping,rawBody:Buffer.from('{} ')},options)).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute(ping,{...options,signingSecret:''})).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute(request('issues',Buffer.from('{')),options)).toMatchObject({status:400})
    expect(await resolveGitHubWebhookRoute({...ping,headers:{...ping.headers,'X-GitHub-Delivery':''}},options)).toMatchObject({status:400})
    expect(await resolveGitHubWebhookRoute(request('push'),options)).toMatchObject({status:400})
    expect(options.resolveAssignment).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
  })
  it('rejects unknown assignments and refuses a revoked service account', async () => {
    const { options,accept,calls,event } = fixture([[]])
    for (const diff of [{installation:{id:41}},{repository:{full_name:'another/repo'}}]) {
      const r = request('issues',Buffer.from(JSON.stringify({...payload,...diff})))
      expect(await resolveGitHubWebhookRoute(r,options)).toMatchObject({status:403})
    }
    expect(accept).not.toHaveBeenCalled()
    expect(await resolveGitHubWebhookRoute(request('issues'),options)).toMatchObject({status:403})
    expect(calls.some(c => c.sql.includes('INSERT INTO'))).toBe(false)
    expect(event).not.toHaveBeenCalled()
  })
  it('deduplicates by the global key and discloses no request from another organization', async () => {
    for (const same of [true,false]) {
      const {options,calls,event} = fixture([[{}],[],same ? [{}] : []])
      const result = await resolveGitHubWebhookRoute(request('issue_comment'),options)
      expect(result).toEqual(same ? {status:200,body:{ok:true,deduplicated:true}} : {status:403,body:{error:'forbidden'}})
      expect(calls.find(c => c.sql.startsWith('INSERT INTO github_webhook_deliveries'))?.sql).toContain('ON CONFLICT (delivery_id) DO NOTHING')
      expect(calls.find(c => c.sql.startsWith('SELECT 1 FROM github_webhook_deliveries'))?.params.slice(0,3)).toEqual(['delivery-one','org-a','p'])
      expect(calls.some(c => c.sql.includes('INSERT INTO work_requests'))).toBe(false)
      expect(event).not.toHaveBeenCalled()
    }
  })
  it('rolls back the work request and delivery on audit failure and suppresses SSE', async () => {
    const { options, event, calls } = fixture([[{}],[{}],[],[]])
    await expect(resolveGitHubWebhookRoute(request('issues'),options)).rejects.toThrow('Database unavailable')
    expect(calls.at(-1)?.sql).toBe('ROLLBACK')
    expect(event).not.toHaveBeenCalled()
  })
  it('splits and enforces the composite foreign keys, FORCE RLS and both tenant predicates', async () => {
    const sql = await readFile(new URL('../db/migrations/0035_ingress_webhooks.sql',import.meta.url),'utf8')
    const parts = splitSqlStatements(sql)
    expect(parts).toHaveLength(6)
    expect(parts[1]).toContain('REFERENCES work_requests(id, organization_id, project_id)')
    expect(parts[3]).toContain('ENABLE ROW LEVEL SECURITY')
    expect(parts[4]).toContain('FORCE ROW LEVEL SECURITY')
    expect(parts[5]?.match(/organization_id = NULLIF\(current_setting\('app.tenant_id', true\), ''\)/g)).toHaveLength(2)
  })
})
