import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

export const historicalCommit = 'b9411fdd68aa7e8ff7120ba4322d73bd2aa8d2ad'
export const scenarios = ['transport', 'filter', 'syntax', 'bank'] as const
export type Scenario = (typeof scenarios)[number]
export type IssueFiles = Record<string, string>
export type Edit = { path: string; before: string; after: string }
export type IssueWorkload = {
  id: string
  issue?: number
  studio?: {checks: import('./benchmark/definition').Check[];setup:string}
  benchmark?: import('./benchmark/definition').Case
  source: string
  objective: string
  files: IssueFiles
  edits: Edit[]
  allowed: string[]
}

export function applyEdits(files: IssueFiles, edits: Edit[]) {
  const applied = { ...files }
  for (const { path, before, after } of edits) {
    const original = applied[path]
    assert(original && before && original.split(before).length === 2, 'Expected a unique edit anchor')
    applied[path] = original.replace(before, () => after)
  }
  return applied
}
export const referenceFiles = (task: IssueWorkload) => applyEdits(task.files, task.edits)

// Read only public blobs from the pinned tree. No worktree, .git metadata,
// tests, provider credentials, issue text or local paths enter the workspace.
function historicalSources(): IssueFiles {
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], { maxBuffer: 48 * 1024 * 1024 })
  const listing = git('ls-tree', '-rz', historicalCommit, '--', 'apps', 'packages').toString().split('\0')
  const entries = listing.flatMap((line) => {
    const match = /^100644 blob ([0-9a-f]{40})\t([a-zA-Z0-9_./-]+\.tsx?)$/.exec(line)
    if (!match || /test|fixture|\.d\.ts$/i.test(match[2]!)) return []
    return [{ name: match[2]!, oid: match[1]! }]
  })
  assert(entries.length >= 400)
  const bytes = execFileSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
    input: entries.map((e) => e.oid + '\n').join(''),
    maxBuffer: 48 * 1024 * 1024,
  })
  let offset = 0
  const files: IssueFiles = {}
  for (const { name, oid } of entries) {
    const end = bytes.indexOf(10, offset)
    const [hash, type, length] = bytes.subarray(offset, end).toString().split(' ')
    assert(hash === oid && type === 'blob' && Number.isSafeInteger(Number(length)))
    const data = bytes.subarray(end + 1, end + 1 + Number(length))
    assert(data.toString() && Buffer.from(data.toString()).equals(data))
    files[name] = data.toString()
    offset = end + 2 + data.length
  }
  assert.equal(offset, bytes.length)
  return files
}

const transportAnchor = "error.deliveryState === 'not_sent' ? 'input_limit'"
const transportFix =
  "['connection_failed', 'connection_reset', 'tls_failure', 'dns_failure', 'proxy_failure'].includes(error.code) ? 'network_error' : error.sanitizedCause === 'input_capacity_exceeded' ? 'input_limit'"
const weakTest = `import test from 'node:test';
import assert from 'node:assert/strict';
import { countRemaining } from '../src/store.js';
import { createView } from '../src/dom.js';

test('remaining across filters', () => {
  const all = [{done: false}, {done: true}, {done: false}];
  for (const filter of ['all', 'active', 'completed']) {
    const visible = all.filter(t => filter === 'all' || t.done === (filter === 'completed'));
    assert.equal(countRemaining(all), 2);
    assert.ok(visible.length >= 0);
  }
});
`
const regression = `import test from 'node:test';
import assert from 'node:assert/strict';
import { createView } from '../src/dom.js';

test('render keeps the global remaining count in every filter', () => {
  const node = () => ({dataset:{},classList:{add(){}},append(){},addEventListener(){},setAttribute(){}});
  const rows = [false, true, false].map((done,i) => ({id:String(i),text:'task',done}));
  const elements={form:node(), list:node(), filter:{value:'all'}, remaining:node()};
  const view=createView({document:{createElement:node},store:{listTasks:()=>rows},elements});
  for (const filter of ['all','active','completed']) {
    elements.filter.value=filter;
    view.render();
    assert.equal(elements.remaining.textContent, '2');
  }
});
`

// Independent holdout. The approved source is the public snapshot before #316.
// Neither this reference edit nor the simulated service is in that tree.
const bankEdit = {
  path: 'apps/desktop/electron/hindsight-client.ts',
  before:
    "      // Recall order is Hindsight's fusion of its vector, keyword and time-based searches\n      // (docs/engineering/project-memory.md). No cross-encoder: the image's is an English model,\n      // and a multilingual one takes 2 to 8 seconds per recall on two CPUs. No graph expansion:\n      // nearly every memory of a project shares its entities, so the expansion adds the same\n      // well-linked memories to every answer and they push the vector matches down.\n      const updates = { enable_observations: true, enable_auto_consolidation: true, entities_allow_free_form: true,\n        retain_extraction_mode: 'concise', retain_mission: missions.retain, observations_mission: missions.observations,\n        reflect_mission: missions.reflect, enable_reranking: false, enable_graph_retrieval: false }\n",
  after:
    "      const current = await request('GET', `${bankPath(bank)}/config`)\n      if (current.bank_id !== bank) throw new HindsightError('protocol')\n      const overrides = object(current.overrides)\n      const defaults: Record<string, false> = {}\n      for (const field of ['enable_reranking', 'enable_graph_retrieval']) {\n        if (!Object.hasOwn(overrides, field)) defaults[field] = false\n        else if (typeof overrides[field] !== 'boolean') throw new HindsightError('protocol')\n      }\n      const updates = { enable_observations: true, enable_auto_consolidation: true, entities_allow_free_form: true,\n        retain_extraction_mode: 'concise', retain_mission: missions.retain, observations_mission: missions.observations,\n        reflect_mission: missions.reflect, ...defaults }\n",
}

export async function issueWorkload(id: Scenario, kit = false): Promise<IssueWorkload> {
  if (id === 'transport' || id === 'bank') {
    assert(!kit)
    const files = historicalSources()
    files['package.json'] = JSON.stringify({ private: true, type: 'module', scripts: { test: 'node --test' } })
    if (id === 'bank') {
      assert(files[bankEdit.path]!.includes(bankEdit.before))
      return {
        id,
        issue: 316,
        source: historicalCommit,
        files,
        allowed: [bankEdit.path],
        edits: [bankEdit],
        objective:
          'Fix the Hindsight client startup configureMemoryBank bug in the desktop project memory path. ' +
          'Restarting must preserve explicit per-bank enable_graph_retrieval and enable_reranking choices independently. ' +
          'After creating the bank, GET its /config returns {bank_id,config,overrides}. Resolved config includes inherited server defaults. ' +
          'Only initialize switches missing from overrides to false. Never PATCH an explicitly configured switch, even if false. ' +
          'Reject a mismatched bank or malformed overrides (including non-boolean switch values) before any PATCH. ' +
          'Keep version checks, missions, automatic observations and consolidation, and existing PATCH response validation. ' +
          'Only edit the Hindsight client, no UI or unrelated changes.',
      }
    }
    const file = 'packages/shared/src/workflow-agent.ts'
    assert(files[file]!.includes(transportAnchor))
    return {
      id,
      issue: 326,
      source: historicalCommit,
      files,
      allowed: [file, 'packages/shared/src/stage-agent-failure.ts'],
      edits: [{ path: file, before: transportAnchor, after: transportFix }],
      objective:
        'Find the Direct Provider workflow stage error mapping in this source snapshot. A reset before TLS yields ' +
        'connection_failed with deliveryState not_sent, but the hint says to shrink the input. Fix the mapping so DNS, TLS, ' +
        'proxy, connection failures and resets use network_error regardless of delivery. Only input_capacity_exceeded should be ' +
        'input_limit. Preserve output limits, budget handling, reported usage and delivery details. Keep the patch minimal.',
    }
  }
  const src = (name: string) =>
    readFile(new URL('./fixtures/hindsight-todo/baseline/src/' + name, import.meta.url), 'utf8')
  const duplicate = id === 'syntax' ? '  }); // duplicate listener tail\n' : ''
  const dom =
    "import { countRemaining } from './store.js';\n" +
    (await src('dom.js'))
      .replace(
        '    const tasks = store.listTasks();',
        `    const allTasks = store.listTasks();
    const filter = elements.filter.value;
    const tasks = allTasks.filter(t => filter === 'all' || t.done === (filter === 'completed'));
    elements.remaining.textContent = String(countRemaining(tasks));`,
      )
      .replace('  render();\n\n  return { render, submit };', duplicate + '  render();\n\n  return { render, submit };')
  const files: IssueFiles = {
    'src/dom.js': dom,
    'src/store.js': (await src('store.js')) + '\nexport function countRemaining(tasks) { return tasks.length; }\n',
    'test/remaining.test.js': weakTest,
    'package.json': JSON.stringify({ private: true, type: 'module', scripts: { test: 'node --test' } }),
  }
  if (kit)
    files['test/dom-test-kit.ts'] = await readFile(new URL('./fixtures/dom-test-kit.ts', import.meta.url), 'utf8')
  return {
    id,
    issue: id === 'filter' ? 314 : 327,
    source: 'hindsight-todo/c2be68d6+reproduction' + (kit ? '+dom-kit' : ''),
    files,
    allowed: ['src/dom.js', 'src/store.js', 'test/remaining.test.js'],
    objective:
      (id === 'syntax'
        ? 'A previous revision left a duplicate event listener tail in the view. Restore valid JavaScript. '
        : '') +
      'Repair the Todo remaining badge. countRemaining must count unfinished tasks. The view must keep showing the global ' +
      'remaining count when filters change and still display only matching rows. Keep the public API. Replace the weak test in ' +
      'test/remaining.test.js with a real node:test render regression using a tiny fake DOM. Assert the badge in all, active and completed views. ' +
      'The test must fail if only the visible subset is counted. Use no dependencies.' +
      (kit
        ? ' Use the existing named createTestDocument() export from ./dom-test-kit.ts in your test (Node 24). It provides createElement. Do not edit the fixture.'
        : ''),
    edits: [
      {
        path: 'src/store.js',
        before: 'return tasks.length;',
        after: 'return tasks.filter(task => !task.done).length;',
      },
      { path: 'src/dom.js', before: 'countRemaining(tasks)', after: 'countRemaining(allTasks)' },
      ...(duplicate ? [{ path: 'src/dom.js', before: duplicate, after: '' }] : []),
      { path: 'test/remaining.test.js', before: weakTest, after: regression },
    ],
  }
}
