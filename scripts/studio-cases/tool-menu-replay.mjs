// Diagnostic only. Replay the first recorded public tool catalog, not the conversation.
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { menuTool, offeredTools, toolMenu } from '../../apps/desktop/electron/harness/tool-menu.ts'
import { replayPlan, replayWorkspace } from './replay-workspace.mjs'
import { safeJson } from '../repository-evaluation/workspace.mjs'
import { readJson } from '../repository-evaluation/study.mjs'

const [path, digest, ...extra] = process.argv.slice(2)
assert(path && digest && !extra.length)
const study = resolve(path)
const plan = await replayPlan(study, digest)
const groups = {
  repository: plan.tasks.filter((t) => t.id.startsWith('repo-')),
  development: plan.tasks
    .filter((t) => t.id.startsWith('devflow-history-') && t.split === 'development')
    .slice(0, 12),
}
const names = (tools) => tools.map((t) => t.function.name)
const bytes = (tools) => Buffer.byteLength(JSON.stringify(tools))
const report = {
  version: 1,
  digest,
  metric: 'Initial public catalog on exposed runs only. No extra model calls or timing estimate.',
}
for (const [key, tasks] of Object.entries(groups)) {
  const totals = {
    sessions: tasks.length,
    bytesBefore: 0,
    bytesAfter: 0,
    toolsBefore: 0,
    toolsAfter: 0,
    receipts: 0,
    missing: 0,
  }
  for (const task of tasks) {
    const { session, base, run } = await replayWorkspace(study, digest, plan, task)
    assert.equal(session.objectiveVersion, 1)
    const rows = (await readdir(run))
      .filter((file) => /^wire-\d+\.json$/u.test(file))
      .sort((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5)))
    let tools
    for (const file of rows) {
      const { tools: items } = readJson(await safeJson(run, join(run, file)))
      if (items?.some((tool) => tool.function.name === 'propose_changeset')) {
        tools = items
        break
      }
    }
    assert(tools)
    const menu = toolMenu(names(tools), base.files.length)
    const expanded = menu
      ? [
          ...tools,
          {
            type: 'function',
            function: {
              name: menuTool,
              description: menu.description,
              parameters: {
                type: 'object',
                properties: { group: menu.selector },
                required: ['group'],
                additionalProperties: false,
              },
            },
          },
        ]
      : tools
    const active = offeredTools({ ...session, toolReceipts: [], children: [] }, expanded)
    totals.toolsBefore += tools.length
    totals.toolsAfter += active.length
    totals.bytesBefore += bytes(tools)
    totals.bytesAfter += bytes(active)
    for (const r of session.toolReceipts) {
      totals.receipts++
      if (!names(active).includes(r.name)) totals.missing++
    }
  }
  report[key] = totals
}
console.log(JSON.stringify(report, null, 2))
