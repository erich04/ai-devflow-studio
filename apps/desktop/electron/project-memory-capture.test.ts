// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  PROJECT_MEMORY_MAX_DOCUMENT_BYTES, validateProjectMemoryDocumentInput,
  type Artifact, type CodingAgentEvent, type CodingAgentRun, type DesktopPairingCredential,
} from '@ai-devflow/shared'
import {
  buildArtifactMemoryDocument, buildCodingRunMemoryDocument, buildConversationMemoryDocuments, CONVERSATION_SEGMENT_BYTES,
  projectMemoryPairingBinding, projectMemoryPairingMatches,
} from './project-memory-capture'

const now = '2026-10-28T08:00:00.000Z'
const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

describe('project memory documents', () => {
  const message = (index: number) => ({ id: `m${index}`, role: index % 2 ? 'assistant' as const : 'user' as const,
    text: `第 ${index} 条：${'讨论内容'.repeat(400)}`, createdAt: new Date(Date.parse(now) + index * 1_000).toISOString() })
  const conversation = (count: number, title = '') => ({ id: 'chat', localProjectId: 'p', title, status: 'idle' as const, updatedAt: now,
    messages: Array.from({ length: count }, (_, index) => message(index)) })

  it('removes only a numbered performance measurement, retaining decisions in the same message and the original transcript', () => {
    const sample = '第 12 轮性能测试：平均帧率 50 fps，最长任务 88 ms。'
    const chat = conversation(2)
    chat.messages[0]!.text = sample + '决定：行高必须是 44px。目标是平均帧率 60 fps。'
    chat.messages[1]!.text = 'benchmark round 2: latency=23ms, p95=80ms\n第 3 轮性能测试：延迟 15ms，必须保持这个上限。'
    const [document] = buildConversationMemoryDocuments(chat, now)
    expect(JSON.parse(document!.payload)[0].content).toBe('决定：行高必须是 44px。目标是平均帧率 60 fps。')
    expect(JSON.parse(document!.payload)[1].content).toBe('第 3 轮性能测试：延迟 15ms，必须保持这个上限。')
    expect(chat.messages[0]!.text.startsWith(sample)).toBe(true)
  })

  it('keeps a long conversation whole, in segments that never change once full', () => {
    const documents = buildConversationMemoryDocuments(conversation(80), now)
    expect(documents.length).toBeGreaterThan(2)
    expect(documents.map((document) => document.documentId)).toEqual(documents.map((_, index) => index ? `conversation:chat:${index + 1}` : 'conversation:chat'))
    const contents = documents.flatMap((document) => (JSON.parse(document.payload) as Array<{ content: string }>).map((item) => item.content))
    expect(contents).toHaveLength(80)
    expect(contents[0]).toContain('第 0 条')
    expect(contents.at(-1)).toContain('第 79 条')
    for (const document of documents) {
      expect(bytes(document.payload)).toBeLessThanOrEqual(CONVERSATION_SEGMENT_BYTES)
      expect(bytes(document.payload)).toBeLessThanOrEqual(PROJECT_MEMORY_MAX_DOCUMENT_BYTES)
      expect(() => validateProjectMemoryDocumentInput(document)).not.toThrow()
      expect(document).toMatchObject({ sourceKind: 'conversation', sourceId: 'chat', occurredAt: (JSON.parse(document.payload) as Array<{ timestamp: string }>)[0]!.timestamp })
    }
    expect(documents[0]).toMatchObject({ title: '项目讨论', notBefore: now })
    expect(documents[0]!.context).not.toContain('continues')
    expect(documents[1]).toMatchObject({ title: '项目讨论（第 2 段）', context: expect.stringContaining('continues earlier parts') })
    // Only the open segment waits for the conversation to go quiet.
    expect(Date.parse(documents.at(-1)!.notBefore!)).toBeGreaterThan(Date.parse(now))
    // Later messages only change the last segment; the full ones stay exactly as they were sent.
    const grown = buildConversationMemoryDocuments(conversation(84), now)
    expect(grown.slice(0, documents.length - 1)).toEqual(documents.slice(0, -1))
  })

  it('keeps a short conversation as the single document it has always been', () => {
    const [document, ...rest] = buildConversationMemoryDocuments(conversation(4, '删除确认'), now)
    expect(rest).toEqual([])
    expect(document).toMatchObject({ documentId: 'conversation:chat', title: '删除确认', tags: ['source:conversation'] })
    expect(JSON.parse(document!.payload)).toHaveLength(4)
    // A conversation without an answer, or without the user's own words, has nothing to learn from.
    expect(buildConversationMemoryDocuments({ id: 'chat', localProjectId: 'p', title: 'x', status: 'idle', updatedAt: now,
      messages: [{ id: 'u', role: 'user', text: '你好', createdAt: now }] }, now)).toEqual([])
  })

  it('redacts secrets and keeps the end of a long coding run', () => {
    const run: CodingAgentRun = { id: 'coding', runId: 'run', projectId: 'p', nodeId: 'build', requestedBy: 'u', providerId: 'deepseek',
      engine: 'opencode-http', status: 'completed', branchName: 'b', userInstruction: '修复登录', prompt: 'p',
      summary: '用 sk-abcdefghijklmnopqrstuvwxyz0123456789 调试后已修复', changedPaths: ['src/login.ts'], startedAt: now, completedAt: now, redacted: false }
    const events: CodingAgentEvent[] = Array.from({ length: 400 }, (_, index) => ({ id: `e${index}`, codingRunId: 'coding', runId: 'run',
      nodeId: 'build', sequence: index, kind: 'tool_call', message: `step ${index} ${'x'.repeat(300)}`, timestamp: now, redacted: true }))
    const document = buildCodingRunMemoryDocument({ run, workflow: { title: '登录', request: '修复登录', nodes: [] }, events, testEvidence: [] })!
    expect(document.payload).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
    expect(document.payload).toContain('[earlier activity omitted]')
    expect(document.payload).toContain('step 399')
    expect(document.payload).not.toContain('step 0 ')
    expect(bytes(document.payload)).toBeLessThanOrEqual(PROJECT_MEMORY_MAX_DOCUMENT_BYTES)
    expect(buildCodingRunMemoryDocument({ run: { ...run, status: 'running' }, workflow: { title: 't', request: 'r', nodes: [] }, events: [], testEvidence: [] })).toBeNull()
  })

  it('labels a review result as findings and refuses drafts', () => {
    const run = { title: '删除确认', nodes: [{ id: 'gate', stage: 'design' }] } as Parameters<typeof buildArtifactMemoryDocument>[1]
    const artifact: Artifact = { id: 'a1', runId: 'run', nodeId: 'gate', kind: 'agent_review', title: 'Gate review', summary: '',
      content: '风险：批量删除没有撤销。', redacted: true, updatedAt: now }
    expect(buildArtifactMemoryDocument(artifact, run, false)).toMatchObject({ documentId: 'artifact:a1', tags: ['source:artifact', 'kind:agent_review'],
      context: expect.stringContaining('not a decision') })
    expect(buildArtifactMemoryDocument({ ...artifact, kind: 'design' }, run, false)).toBeNull()
    expect(buildArtifactMemoryDocument(artifact, run, true)).toBeNull()
    expect(buildArtifactMemoryDocument({ ...artifact, kind: 'design' }, run, true)?.payload).toContain('design, approved, stage design')
  })

  it('stops using a paired memory when the pairing changes', () => {
    const pairing = { organizationId: 'org', projectId: 'team-project', userId: 'u1', authAccountId: 'acct', localProjectId: 'p',
      tokenId: 'token', expiresAt: '2999-01-01T00:00:00.000Z' } as DesktopPairingCredential
    const config = { projectId: 'p', ownerUserId: 'u1', pairingBinding: projectMemoryPairingBinding(pairing) }
    expect(projectMemoryPairingMatches(config, pairing)).toBe(true)
    expect(projectMemoryPairingMatches(config, { ...pairing, tokenId: 'rotated' })).toBe(true)
    expect(projectMemoryPairingMatches(config, { ...pairing, projectId: 'other-team-project' })).toBe(false)
    expect(projectMemoryPairingMatches(config, { ...pairing, expiresAt: '2000-01-01T00:00:00.000Z' })).toBe(false)
    expect(projectMemoryPairingMatches(config, null)).toBe(false)
    expect(projectMemoryPairingMatches({ projectId: 'p', ownerUserId: 'u1' }, null)).toBe(true)
    expect(projectMemoryPairingMatches({ projectId: 'p', ownerUserId: 'u1' }, pairing)).toBe(false)
  })
})

it('links host test results only to their coding run even when the build node overlaps',()=>{
 const run: CodingAgentRun={id:'coding',runId:'flow',nodeId:'code',projectId:'project',requestedBy:'user',providerId:'local',
   status:'completed',engine:'native',branchName:'dev',userInstruction:'Fix response ordering',prompt:'',summary:'',changedPaths:['feature.mjs'],
   redacted:true,startedAt:now,completedAt:now,testEvidenceId:'exact',harness:{protocolVersion:2,sessionId:'native-coding',status:'completed',version:7}}
 const test={id:'exact',runId:'flow',projectId:'project',nodeId:'code',command:'node --test',cwd:'checkout',createdAt:now,
    exitCode:0,durationMs:1,status:'passed' as const,stdout:'',stderr:'',summary:'same tests passed on candidate',redacted:true}
 const input={run,workflow:{title:'search',request:'Fix search',nodes:[]},events:[],testEvidence:[{...test,id:'other',summary:'other run'},{...test,projectId:'other',summary:'other project'},test]}
 const actual=buildCodingRunMemoryDocument(input)!
 expect(actual.hostTests).toEqual({passed:1,failed:0})
 expect(actual.payload).toContain('same tests passed on candidate')
 expect(actual.payload).not.toMatch(/other run|other project/)
 const manual={...run};delete manual.testEvidenceId
 expect(buildCodingRunMemoryDocument({...input,run:manual})!.hostTests).toBeUndefined()
 expect(buildCodingRunMemoryDocument({...input,run:{...run,testEvidenceId:'missing'}})!.hostTests).toBeUndefined()
})
