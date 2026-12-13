import { moduleCase, type Case, type Check } from './definition'

/** Reduced public regressions. Keep the failing logic, cut away unrelated
 * application state. origin identifies the fixing revision and owning file. */
const bug = (
  id: string,
  origin: string,
  objective: string,
  source: string,
  before: string,
  after: string,
  checks: Check[],
  held = false,
) =>
  moduleCase(
    { id, category: 'bug', split: held ? 'holdout' : 'development', origin, objective },
    'src/' + id + '.js',
    source,
    before,
    after,
    checks,
  )

export const bugs: Case[] = [
  bug(
    'repair-rounds',
    '893bf63c:apps/desktop/electron/native-coding-repair-budget.ts',
    'Fix codingRepairBudget. A failed first submission starts repair one of two. Count the current repair as available, but reserve resources only for later repairs. Never return a negative target. Preserve the initial schedule.',
    `export function codingRepairBudget(limits, usedSteps, usedMilliseconds, failedRevisions) {
  const repairRoundsRemaining = Math.max(0, 2 - failedRevisions)
  const reservedSteps = Math.floor(limits.maxSteps * 0.15) * repairRoundsRemaining
  const reservedMilliseconds = Math.floor(limits.maxActiveMilliseconds * 0.2) * repairRoundsRemaining
  return { repairRoundsRemaining, reservedSteps, reservedMilliseconds,
    stepsUntilSubmissionTarget: Math.max(0, limits.maxSteps - usedSteps - reservedSteps),
    millisecondsUntilSubmissionTarget: Math.max(0, limits.maxActiveMilliseconds - usedMilliseconds - reservedMilliseconds) }
}
`,
    `const repairRoundsRemaining = Math.max(0, 2 - failedRevisions)
  const reservedSteps = Math.floor(limits.maxSteps * 0.15) * repairRoundsRemaining
  const reservedMilliseconds = Math.floor(limits.maxActiveMilliseconds * 0.2) * repairRoundsRemaining`,
    `const later = Math.max(0, 2 - failedRevisions)
  const repairRoundsRemaining = Math.min(2, Math.max(0, 3 - failedRevisions))
  const reservedSteps = Math.floor(limits.maxSteps * 0.15) * later
  const reservedMilliseconds = Math.floor(limits.maxActiveMilliseconds * 0.2) * later`,
    [
      [
        'first-failure',
        'm.codingRepairBudget({maxSteps:20,maxActiveMilliseconds:2000},3,200,1).repairRoundsRemaining',
        2,
      ],
      [
        'current-vs-later',
        '[0,1,2,3,4].map(n=>{const a=m.codingRepairBudget({maxSteps:40,maxActiveMilliseconds:1500},1,100,n);return [a.repairRoundsRemaining,a.reservedSteps,a.reservedMilliseconds]})',
        [
          [2, 12, 600],
          [2, 6, 300],
          [1, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
        ],
      ],
      [
        'nonnegative',
        'm.codingRepairBudget({maxSteps:7,maxActiveMilliseconds:80},7,76,1).millisecondsUntilSubmissionTarget',
        0,
      ],
    ],
  ),
  bug(
    'native-routing',
    '3aca30af:apps/desktop/src/views/DesktopViews.tsx',
    'A Native coding task can have an active question while legacy build evidence also exists. The Native build must show the harness before the evidence view. Test-stage routing and legacy builds must not change.',
    `export function inspector({ buildTest, selectedRun, revisionLists, selectedNode, codingHarness }) {
  if (buildTest?.facts && selectedRun && revisionLists && (selectedNode.stage === 'build' || selectedNode.stage === 'test') && buildTest.facts.page !== 'notReached') {
    return 'evidence'
  }
  if (selectedNode.stage === 'build' && codingHarness) return 'harness'
  return 'default'
}
`,
    'if (buildTest?.facts',
    "if (!(selectedNode.stage === 'build' && codingHarness) && buildTest?.facts",
    [
      [
        'active-build',
        "m.inspector({selectedNode:{stage:'build'},selectedRun:{},revisionLists:[],buildTest:{facts:{page:'review'}},codingHarness:{status:'question'}})",
        'harness',
      ],
      [
        'test-view',
        "m.inspector({selectedNode:{stage:'test'},selectedRun:{},revisionLists:[],buildTest:{facts:{page:'review'}},codingHarness:{}})",
        'evidence',
      ],
      [
        'legacy',
        "['build','test','design'].map(stage=>m.inspector({selectedNode:{stage},selectedRun:{},revisionLists:[],buildTest:{facts:{page:'ok'}}}))",
        ['evidence', 'evidence', 'default'],
      ],
      [
        'unreached',
        "m.inspector({selectedNode:{stage:'build'},selectedRun:{},revisionLists:[],buildTest:{facts:{page:'notReached'}}})",
        'default',
      ],
    ],
  ),
  bug(
    'provider-json',
    '9589705b:packages/shared/src/agent-review.ts',
    'Accept a plain JSON object or exactly one complete Markdown json fence with a language tag, ignoring case, outer whitespace and CRLF. Continue to reject arrays, null, prose, wrong language tags, malformed JSON and multiple fences. Return the parsed object.',
    `export function parseProvider(raw) {
  const value = JSON.parse(raw)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid output')
  return value
}
`,
    'const value = JSON.parse(raw)',
    'const block = /^\\x60{3}json[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n\\x60{3}$/i.exec(raw.trim())\n  const value = JSON.parse(block ? block[1] : raw)',
    [
      [
        'crlf',
        String.raw`m.parseProvider(" \r\n\x60\x60\x60JSON   \r\n{\"answer\":42}\r\n\x60\x60\x60 \r\n")`,
        { answer: 42 },
      ],
      ['nested', `m.parseProvider(' {"x":{"label":"green"}} ').x.label`, 'green'],
      [
        'reject',
        String.raw`['null','[]','true','x {}','\x60\x60\x60ts\n{}\n\x60\x60\x60','\x60\x60\x60json\n{}\n\x60\x60\x60\n\x60\x60\x60json\n{}\n\x60\x60\x60','\x60\x60\x60json\nnot json\n\x60\x60\x60'].every(x=>throws(()=>m.parseProvider(x)))`,
        true,
      ],
    ],
  ),
  bug(
    'bare-setting',
    'dd56bba3:apps/desktop/electron/project-memory-recall.ts',
    'A bare current configuration key should prefer consolidated observations even with surrounding whitespace. Explicit source requests, rationale questions containing a key, and multi-key comparisons should keep raw evidence. Preserve broad natural language lookups.',
    String.raw`export function preferObservationsFor(query) {
  const source = /原文|来源|证据|\b(?:provenance|sources?|evidence|verbatim)\b/iu
  const identifier = /\b[a-zA-Z]*[a-z][A-Z][a-zA-Z\d_]*\b|\b[A-Z]+_[A-Z\d_]+\b/gu
  const literals = new Set(query.match(identifier))
  const rationale = /为什么|原因|\b(?:why|reason|rationale)\b/iu
  return !(source.test(query) || literals.size > 1 ||
    (literals.size === 1 && (literals.has(query.trim()) || rationale.test(query))))
}
`,
    '(literals.has(query.trim()) || rationale.test(query))',
    'rationale.test(query)',
    [
      ['bare', "['  CACHE_TTL  ','queueDepth','API_LIMIT'].map(m.preferObservationsFor)", [true, true, true]],
      [
        'evidence',
        "['why use API_LIMIT','CACHE_TTL 来源','show evidence','API_KEY or API_LIMIT'].map(m.preferObservationsFor)",
        [false, false, false, false],
      ],
      ['general', "['最近做了哪些决定','describe queueDepth'].map(m.preferObservationsFor)", [true, true]],
    ],
  ),
  bug(
    'preferences',
    'e21abbc5:apps/desktop/electron/native-conversation.ts',
    'Fix memoryIncluded so saved communicationPreferences are used even if backgroundMemory is empty. Only nonempty arrays count. Proposal drafts must never include these memories. Return a boolean for incomplete state.',
    `export function memoryIncluded(memory, draft) {
  return !draft && Boolean(Array.isArray(memory.backgroundMemory) && memory.backgroundMemory.length)
}
`,
    'Boolean(Array.isArray(memory.backgroundMemory) && memory.backgroundMemory.length)',
    '[memory.backgroundMemory, memory.communicationPreferences].some(value => Array.isArray(value) && value.length > 0)',
    [
      ['preferences-only', "m.memoryIncluded({communicationPreferences:['concise']},false)", true],
      ['draft', "m.memoryIncluded({communicationPreferences:['A'],backgroundMemory:['B']},true)", false],
      [
        'malformed',
        "['x',[],null,{},[20]].map(v=>m.memoryIncluded({communicationPreferences:v},false))",
        [false, false, false, false, true],
      ],
      ['legacy', "m.memoryIncluded({backgroundMemory:['B']},false)", true],
    ],
  ),
  bug(
    'retry-origin',
    '539cb139:apps/desktop/electron/coding-retry-context.ts',
    'Preserve the user retry reason in a separate userReason string for the next revision. The prompt and structured value must use the already redacted reason, including the empty-string case. Preserve the previous run ID, kind, and hasReason bit.',
    String.raw`export function recover(input, previous) {
  const context = input.context
  const reason = context.reason ? context.reason.replace(/\[\[private:.+?\]\]/g, '[redacted]') : ''
  return { userInstruction: input.userInstruction + (reason ? '\nUser reason: ' + reason : ''),
    retryOf: { kind: context.kind, codingRunId: previous.id, hasReason: Boolean(reason) } }
}
`,
    'return { userInstruction:',
    'return { userReason: reason, userInstruction:',
    [
      [
        'redaction',
        "m.recover({userInstruction:'fix',context:{kind:'retry',reason:'see [[private:hidden]]'}},{id:'p'}).userReason",
        'see [redacted]',
      ],
      [
        'empty',
        "m.recover({userInstruction:'x',context:{kind:'test'}},{id:'a'})",
        { userInstruction: 'x', userReason: '', retryOf: { kind: 'test', codingRunId: 'a', hasReason: false } },
      ],
      [
        'preserve',
        "m.recover({userInstruction:'x',context:{kind:'test',reason:'specific'}},{id:'b'}).retryOf",
        { kind: 'test', codingRunId: 'b', hasReason: true },
      ],
    ],
    true,
  ),
  bug(
    'embedding-width',
    '128acbcf:packages/shared/src/retrieval-memory.ts',
    'Restore the frozen embedding limit of 4096 dimensions inclusive for both metadata checks and index creation. Never coerce a string or truncate a vector. Preserve valid finite vectors and preserve errors for invalid input.',
    `export const KNOWLEDGE_RETRIEVAL_VECTOR_DIMENSIONS_MAX = 16_384
export function valid(value) {
  return Number.isInteger(value.dimensions) && value.dimensions > 0 &&
    Number(value.dimensions) <= KNOWLEDGE_RETRIEVAL_VECTOR_DIMENSIONS_MAX
}
export function index(vector) {
  if (!Array.isArray(vector) || !valid({dimensions:vector.length}) || !vector.every(Number.isFinite)) throw Error('bad embedding')
  return vector.slice()
}
`,
    '16_384',
    '4096',
    [
      [
        'inclusive',
        "[-1,0,1,'8',1.5,4095,4096,4097,15000].map(dimensions=>m.valid({dimensions}))",
        [false, false, true, false, false, true, true, false, false],
      ],
      ['constant', 'm.KNOWLEDGE_RETRIEVAL_VECTOR_DIMENSIONS_MAX', 4096],
      ['reject', 'throws(()=>m.index(Array(4097).fill(1))) && throws(()=>m.index([0,NaN]))', true],
      ['copy', 'm.index([1.5,-3])', [1.5, -3]],
    ],
    true,
  ),
  bug(
    'read-cycle',
    '4f16b61d:apps/desktop/electron/native-coding-loop.ts',
    'Detect a stalled read loop when the last three complete groups of observations are identical. Groups may be one, two or three fingerprints long. Return the first fingerprint of the repeated group as the next expected operation, or null. Ignore older progress, never mutate input, and do not warn on partial cycles.',
    `export function nextRepeated(observations) {
  const recent = observations.slice(-3)
  if (recent.length === 3 && recent.every(item => item === recent[0])) return recent[0]
  return null
}
`,
    '  return null',
    `  for (const step of [2,3]) {
    const tail = observations.slice(-3 * step)
    if (tail.length === 3 * step && tail.every((v,i) => v === tail[i % step])) return tail[0]
  }
  return null`,
    [
      ['alternating', "m.nextRepeated(Object.freeze(['z','a','b','a','b','a','b']))", 'a'],
      ['three', "m.nextRepeated('abx123123123'.split(''))", '1'],
      [
        'not-stalled',
        "['','abab','abcabcab','abcabdabc','abc'].map(s=>m.nextRepeated(s.split('')))",
        [null, null, null, null, null],
      ],
      ['simple', "m.nextRepeated(['y','u','u','u'])", 'u'],
    ],
    true,
  ),
]
