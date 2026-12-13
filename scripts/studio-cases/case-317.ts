import type { StudioCase } from './definition'
export const issue317: StudioCase = {
  issue: 317,
  path: 'apps/desktop/electron/conversation-cost.ts',
  objective:
    'Implement conversationCost. Only include notice messages with a provider {id,model}. For each, deduplicate its usage?.budgetAttemptIds (strings) across the whole session. Labels, timestamps and token counts must not establish a match. Notices without any IDs count once each as unlinked. Each unique id is pending unless exactly one model_call row with matching sourceId has the current projectId (teamProjectId), originalUserId, matching providerId and model, settled status and finite nonnegative costUsd. Ignore other source kinds. Contradictory provider identities on a reused id make it pending. Sum valid rows once (round to 10 decimals), null if none, preserving zero. Return counts and subtotal only. Keep types, no extra imports.',
  baseline:
    "import type { ModelCostRecord } from '@ai-devflow/shared'\nimport type { WorkbenchConversation } from './workbench-conversation-contract'\n\nexport type ConversationCost = {\n  confirmedUsd: number | null\n  confirmed: number\n  pending: number\n  unlinked: number\n}\n\ntype Row = Pick<ModelCostRecord, 'sourceKind'|'sourceId'|'projectId'|'originalUserId'|'providerId'|'model'|'status'|'costUsd'>\ntype Source = Pick<WorkbenchConversation, 'messages'>\n\nexport function conversationCost(session: Source, rows: readonly Row[], teamProjectId: string, userId: string): ConversationCost {\n  return { confirmedUsd: null, confirmed: 0, pending: 0, unlinked: 0 }\n}\n",
  setup: `const row={sourceKind:'model_call',sourceId:'a',projectId:'t',originalUserId:'u',providerId:'p',model:'f',status:'settled',costUsd:0.001554}
const notice=(...ids)=>({role:'notice',provider:{id:'p',model:'f'},usage:{budgetAttemptIds:ids,totalTokens:4340}})
const quote=(messages,rows=[row])=>m.conversationCost({messages},rows,'t','u')`,
  checks: [
    [
      'duplicate',
      `quote([notice('a','b','a'),notice('a')],[row,{...row,sourceId:'b',costUsd:.1}])`,
      { confirmedUsd: 0.101554, confirmed: 2, pending: 0, unlinked: 0 },
    ],
    [
      'unlinked',
      `quote([notice('a','b'),notice(),{...notice('c'),role:'assistant'},{role:'notice'}])`,
      { confirmedUsd: 0.001554, confirmed: 1, pending: 1, unlinked: 1 },
    ],
    ['free', `quote([notice('a')],[{...row,costUsd:0}]).confirmedUsd`, 0],
    [
      'untrusted',
      `[{projectId:'b'},{originalUserId:'b'},{providerId:'bad'},{model:'pro'},{status:'running'},{costUsd:-1},{costUsd:Infinity},{costUsd:null},{sourceKind:'legacy_usage'}].every(delta=>{const a=quote([notice('a')],[{...row,...delta}]);return a.pending===1 && a.confirmedUsd===null})`,
      true,
    ],
    [
      'conflicts',
      `[quote([notice('a')],[row,row]),quote([notice('a'),{...notice('a'),provider:{id:'q',model:'q'}}])].map(x=>x.pending)`,
      [1, 1],
    ],
  ],
}
