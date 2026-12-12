import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import { codingDigest, codingFilePath } from '../apps/desktop/electron/coding-candidate-workspace'
import { replayResponse, type ChatRequest, type Call } from './harness-delivery-replay'
import { referenceFiles, type IssueFiles, type IssueWorkload } from './issue-workloads'
import { judgeIssue } from './issue-judge'

export async function readEdits(
  root: string,
  files: IssueFiles,
  allowed: string[],
  edits: Array<{ path: string; beforeHash?: string | null; afterHash?: string | null }>,
) {
  const snapshot = { ...files }
  assert(edits.length > 0 && edits.length <= allowed.length)
  for (const edit of edits) {
    assert(allowed.includes(edit.path) && Object.hasOwn(files, edit.path))
    const name = await codingFilePath(root, edit.path)
    const stat = await lstat(name)
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024)
    const bytes = await readFile(name)
    const content = bytes.toString()
    assert(Buffer.from(content).equals(bytes))
    if ('beforeHash' in edit) {
      assert(edit.beforeHash === codingDigest(files[edit.path]!) && edit.afterHash === codingDigest(bytes))
    }
    snapshot[edit.path] = content
  }
  return snapshot
}

// Replays exercise the actual decision/tool protocols. In the filter task
// they intentionally leave the weak test in place until a blind repair.
export function issueReplay(
  task: IssueWorkload,
  files: IssueFiles,
  round: number,
  arm: string,
  stage: string,
  body: ChatRequest,
) {
  const edits = task.edits
    .filter((edit) => task.id !== 'filter' || round !== 0 || !edit.path.startsWith('test/'))
    .filter((edit) => files[edit.path] === task.files[edit.path])
  const paths = [...new Set(edits.map((edit) => edit.path))]
  const summary = 'Apply only the bounded repair.'
  function step(): string | Call {
    if (arm === 'v2') {
      assert(stage === 'analysis' || stage === 'initial')
      return JSON.stringify(
        stage === 'analysis'
          ? { stateVersion: 2, files: paths, searches: [], summary }
          : {
              stateVersion: 2,
              changes: paths.map((path) => ({
                path,
                replacements: edits
                  .filter((edit) => edit.path === path)
                  .map((edit) => ({ oldText: edit.before, newText: edit.after })),
              })),
              summary,
            },
      )
    }
    const names = body.messages.flatMap((m) =>
      m.role === 'assistant' ? (m.tool_calls?.map((call) => call.function.name) ?? []) : [],
    )
    if (arm === 'opencode') {
      const edit = edits[names.filter((n) => n === 'edit').length]
      if (!body.tools?.length || !edit) return summary
      if (names.at(-1) !== 'read') return { name: 'read', input: { filePath: edit.path } }
      return { name: 'edit', input: { filePath: edit.path, oldString: edit.before, newString: edit.after } }
    }
    assert(arm === 'v3')
    if (body.tools?.some((t) => t.function.name === 'compact_context'))
      return {
        name: 'compact_context',
        input: { summary: 'Continue the staged repair using the recorded paths and verified file hashes.' },
      }
    if (stage === 'independent-author')
      return {
        name: 'submit_independent_checks',
        input: {
          checks: [
            {
              criterionId: 'objective',
              body:
                "const fs = await import('node:fs/promises'); check((await fs.readFile('" +
                paths[0] +
                "','utf8')).includes(" +
                JSON.stringify(edits[0]!.after) +
                '));',
            },
          ],
        },
      }
    const path = paths[names.filter((n) => n === 'apply_patch' || n === 'write_file').length]
    if (!path) return { name: 'propose_changeset', input: { summary } }
    if (names.at(-1) !== 'read_file') return { name: 'read_file', input: { path } }
    const expectedHash = JSON.parse(body.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '{}').hash
    assert(typeof expectedHash === 'string')
    if (task.id === 'transport')
      return { name: 'apply_patch', input: { path, expectedHash, before: edits[0]!.before, after: edits[0]!.after } }
    return { name: 'write_file', input: { path, expectedHash, content: referenceFiles(task)[path] } }
  }
  return replayResponse(body, step())
}

export async function issueControls(task: IssueWorkload) {
  const baseline = await judgeIssue(task, task.files)
  const control = await judgeIssue(task, referenceFiles(task))
  assert(baseline.failed.length && !control.failed.length)
  return { baseline: baseline.hash, controls: control.passed, baselineFailures: baseline.failed, image: control.image }
}

export function repairRequest(failures: string[], diagnostic?: { kind: string; locations: string[] }) {
  const hints: Record<string, string> = {
    'module-load': 'the workflow module could not be evaluated',
    syntax: 'loading the view failed',
    'clean-control': 'the new tests must pass on a known-good implementation',
    'detect-filter-mutation': 'the new tests must fail by assertion on the filter bug',
    'project-tests': 'the submitted tests must pass on the submitted implementation',
  }
  return (
    ' The previous proposal did not pass. Repair only these failed checks in the current files. ' +
    failures.map((name) => hints[name] ?? name).join(', ') +
    '.' +
    (diagnostic
      ? ' The submitted tests reported ' +
        diagnostic.kind +
        ' at ' +
        (diagnostic.locations.join(', ') || 'an unknown location') +
        '.'
      : '')
  )
}
