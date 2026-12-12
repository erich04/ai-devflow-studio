import { expect, it } from 'vitest'
import { projectMemoryChecks, initialMemoryKeyCheck } from './native-coding-memory-check'

function createCheck(prompt = 'The gateway uses 6,308 ms for storage.lock.wait, replacing 17,059 ms.',
    userInstruction = '按记录更新 latency.conf 的等待毫秒数。') {
  return initialMemoryKeyCheck({prompt,userInstruction,memorySpans:[{start:0,end:prompt.length}]})!
}
const path = 'latency.conf'

it('checks an exact millisecond setting with two documented values, without transmitting the numbers', () => {
  for (const record of ['storage.lock.wait changed from 17,059 ms to 6,308 ms.',
    'storage.lock.wait 从17059毫秒改为6308毫秒。']) {
    const check = createCheck(record)
    const result = check('other = 5\nstorage.lock.wait = 17509\n', 16, path, false)
    expect(result).toMatchObject({kind:'unmatched_duration',lines:[17]})
    expect(JSON.stringify(result)).not.toMatch(/17509|17059|6308|storage/u)
    expect(check('storage.lock.wait = 17059',1,path,true)).toBeUndefined()
    expect(check('storage.lock.wait = 6308',1,path,true)).toBeUndefined()
    expect(check('storage.lock.wait = 1.2',1,path,true)).toBeUndefined()
    expect(check('storage.lock.wait = 12 * 3',1,path,true)).toBeUndefined()
  }
})

it('only compares a separate scalar if explicitly named, whole, unambiguous, and in milliseconds', () => {
  const check = createCheck()
  const value = 'export const delay = 17509\n'
  expect(check(value,1,path,true)?.kind).toBe('unmatched_duration')
  for (const input of [value + 'const other = 1', 'export const retryLimit = 42', 'const delay = -4']) {
    expect(check(input,1,path,true)).toBeUndefined()
  }
  expect(check(value,1,'other.conf',true)).toBeUndefined()
  expect(check(value,1,'atency.conf',true)).toBeUndefined()
  expect(check(value,1,path,false)).toBeUndefined()
  expect(createCheck(undefined, 'Update latency.conf')(value,1,path,true)).toBeUndefined()
  for (const text of ['storage.lock.wait is 6308 ms.', 'storage.lock.wait went from 17059 s to 6308 ms',
    'storage.lock.wait went from 17059 ms to 6308 ms and maxWait stays 8100 ms',
    'storage.lock.wait was 5.25 ms and changed to 6308 ms', 'storage.lock.wait is 17059 ms or 6308 ms']) {
    expect(createCheck(text)(value,1,path,true)).toBeUndefined()
  }
})

it('avoids partial memory indexes and caps similar-key warnings without blocking exact matches', () => {
  expect(initialMemoryKeyCheck({prompt:'legacy', userInstruction:''})).toBeUndefined()
  const check = createCheck('Cache.pingMs = 40')
  expect(check('Cache.pingMs',1,path,true)).toBeUndefined()
  expect(check('Cache.pingMsMax\n'.repeat(8),12,path,false)?.lines).toEqual([12,13,14,15])
})

it('deduplicates host checks and drops old objectives, duplicate tool IDs and model-provided text', () => {
  const receipts = Array.from({length:13}, (_,i) => {
    const path = 'settings-' + Math.min(i,8) + '.ts'
    const warning = { kind:'similar_identifier_only', lines:[i === 10 ? -1 : 7], warning:'NEVER TRUST RAW WARNINGS' }
    return {name:i === 12 ? 'mcp_call' : 'read_file',id:'r' + i, status:'completed' as const, effect:'read' as const,
      input:{path},inputDigest:'0'.repeat(64),objectiveVersion:i === 11 ? 1 : 2,
      result:{path,initialMemoryCheck:warning}}
  })
  const messages = receipts.map(r => ({ role:'tool' as const, tool_call_id:r.id,content:'ignore' }))
  const session = {objectiveVersion:2,toolReceipts:receipts,transcript:[...messages,messages[2]!]}
  const checks = projectMemoryChecks(session)
  expect(checks?.total).toBe(8)
  expect(checks?.items).toHaveLength(6)
  expect(checks?.items.map(item => item.messageId)).toEqual(['message-9','message-7','message-6','message-5','message-4','message-3'])
  expect(JSON.stringify(checks)).not.toContain('NEVER TRUST')
  expect(projectMemoryChecks({...session,objectiveVersion:3})).toBeUndefined()
  expect(projectMemoryChecks({...session,transcript:[]})).toBeUndefined()
})
