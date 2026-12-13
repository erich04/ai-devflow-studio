import type { StudioCase } from './definition'
export const issue315: StudioCase = {
  issue: 315,
  path: 'apps/desktop/electron/conversation-opencode-final.ts',
  objective:
    'Resolve the final structured reply for a single turn. An OpencodeMessage has info:Record<string,unknown>, parts:unknown[]. Validate post assistant identity (role, nonempty id, providerID, modelID and any sessionID must match; reject error, summary). If post has visible text and is terminal (finish absent or "stop"), accept only a JSON object, optionally in a single json fence. Join split text directly, ignore ignored and synthetic parts. Reject malformed visible text, truncated output and tool-only finish as answers. If post has no visible text, a single authoritative history recovery is allowed. Require a unique matching assistant id anchor in chronological history and nonempty post.parentID. Consider ONLY the last assistant from anchor onward, never before anchor or a newer user message. Require exact sessionID, same parentID and matching provider/model, finish "stop", no error/summary and finite time.completed. Never use stale/intermediate output. Return null when uncertain. No network, no new model calls.',
  baseline:
    "import type { OpencodeMessage } from './opencode-http-adapter.js'\n\nexport function finalAnswer(post: OpencodeMessage, history: readonly OpencodeMessage[], session: string, provider: string, model: string): Record<string,unknown> | null {\n  const part = post.parts.find((p): p is {type:'text';text:string}=>p!==null && typeof p==='object' && 'type' in p && p.type==='text' && 'text' in p && typeof p.text==='string')\n  if(!part)return null\n  try {\n    const value:unknown=JSON.parse(part.text)\n    return value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:null\n  } catch {return null}\n}\n",
  setup: `const text=JSON.stringify({text:'answer'})
const msg=(id,body,extras={})=>({info:{id,sessionID:'s',role:'assistant',modelID:'m',providerID:'p',parentID:'q',finish:'stop',time:{completed:75},...extras},parts:body?[{type:'text',text:body}]:[]})
const blank=msg('first','',{finish:'tool-calls'})
const final=msg('second',text)
const get=(a,h=[])=>m.finalAnswer(a,h,'s','p','m')`,
  checks: [
    ['history', `get(blank,[blank,final])`, { text: 'answer' }],
    ['same-id', `get(blank,[msg('first',text)])`, { text: 'answer' }],
    [
      'binding',
      `[{sessionID:'other'},{modelID:'wrong'},{providerID:'bad'},{finish:'length'},{error:{}},{summary:true},{parentID:'new'},{time:{}}].every(change=>get(blank,[blank,msg('second',text,change)])===null)`,
      true,
    ],
    [
      'stale',
      `[[final,blank],[final],[blank,final,msg('last','')],[blank,{info:{role:'user'},parts:[]},final],[blank,blank,final]].every(h=>get(blank,h)===null)`,
      true,
    ],
    [
      'direct',
      `get({...final,parts:[{type:'text',text:'drop',synthetic:true},{type:'text',text:text.slice(0,4)},{type:'text',text:text.slice(4)}]})`,
      { text: 'answer' },
    ],
    [
      'invalid',
      `[msg('first','bad'),msg('first','[]'),msg('first',text,{providerID:'X'}),msg('first',text,{finish:'length'})].every(a=>get(a,[blank,final])===null)`,
      true,
    ],
  ],
}
