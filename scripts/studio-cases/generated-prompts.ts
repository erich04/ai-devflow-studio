import { studioWorkload, studioContract } from './catalog'

export type TestPrompt = 'direct' | 'partition' | 'focused' | 'product'
export const suiteFile = 'regression.test.mjs'

// Fixed text used in the focused cohort. Retain for historical replay.
export const focusedAdvice =
  'Start with 2–6 small, independent test cases. Reproduce the most important bug with a minimal counterexample. Include a normal case and a nearby boundary that distinguishes a separate rule. Check explicit input and output types. Use literal expected values verified by hand, not a copy of the algorithm. Assert the result exists before dereferencing it. Avoid assumptions about undocumented fields, invalid inputs or formatting. Give each test a stable, unique name.'

// The only task description supplied to the paid test author. No prompt
// contains setup, reference code, mutation labels, private checks or outcomes.
export function testPrompt(issue: number, variant: TestPrompt) {
  const task = studioWorkload(issue)
  const module = task.allowed[0]!
  return [
    'Write only ' +
      suiteFile +
      '. This repository is a complete isolated exercise, not a checkout. The implementation shown is the OLD, buggy version. Use the requirements to determine the expected behavior.',
    studioContract(issue),
    'Import the real TypeScript module with the explicit extension from "./' +
      module +
      '". Use Node 24 built-ins only: node:test and node:assert/strict. Use named test() cases with strict assertions on observable results. No mocks, source matching, subprocesses or filesystem IO. A regression must fail by assertion on the old module and pass on a correct one. The parent will run the suite.',
    ...(variant === 'focused' ? [focusedAdvice] : []),
    ...(variant === 'partition'
      ? [
          'Before writing, partition the contract into independent rules. For each rule, construct the smallest distinguishing case, changing only that rule from a normal input. Include exact boundaries, confusable inputs and preservation controls. Compute the expected result from the requirements. Prefer a compact table.',
        ]
      : []),
    'Use write_file for one small, complete suite, then propose_changeset in a separate call.',
  ].join('\n')
}

export function repairAssignment(issue: number) {
  return [
    'Add a regression in ' +
      suiteFile +
      ' for ' +
      studioWorkload(issue).allowed[0] +
      '. The parent will insert a fixed implementation. If the operator returns this revision, your task is to repair ONLY ' +
      suiteFile +
      '.',
    studioContract(issue),
    'Read the test file first. Use the public_test_comparison observation and the authorized Node test plan (run_test_plan, read_command if needed) to diagnose the root cause. Correct wrong inputs, faulty expectations or missing coverage from the contract. Do not weaken assertions, copy implementation logic, skip cases, or modify any other file. Use write_file with the current hash or a small apply_patch. Check the plan and then call propose_changeset separately.',
  ].join('\n')
}
