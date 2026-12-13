import type { Edit, IssueFiles } from '../issue-workloads'

export type Check = [label: string, expression: string, expected: unknown]
export type Mutation = { label: string; path: string; before: string; after: string }
export type Case = {
  id: string
  category: 'bug' | 'cross' | 'backend' | 'testing' | 'history' | 'memory'
  split: 'development' | 'holdout'
  origin: string
  objective: string
  files: IssueFiles
  edits: Edit[]
  checks: Check[]
  /** Runs before the observation rows, in the isolated process. Contains no expected outputs. */
  setup?: string
  mutants?: Mutation[]
}

export const edit = (path: string, before: string, after: string): Edit => ({ path, before, after })

// The public package contains no hidden script or test oracle. Host expressions
// receive the module as m, plus a throws() helper for checking bad inputs.
export function moduleCase(
  metadata: Pick<Case, 'id' | 'category' | 'split' | 'origin' | 'objective'>,
  path: string,
  source: string,
  before: string,
  after: string,
  checks: Check[],
  extra: IssueFiles = {},
): Case {
  return {
    ...metadata,
    files: { [path]: source, ...extra },
    edits: [edit(path, before, after)],
    checks,
    setup: 'const m = await import(' + JSON.stringify('./' + path) + ')',
  }
}
