import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { TestExecutionDetails } from './TestExecutionDetails'

it('distinguishes saved checks, baseline errors and unrun cases without exposing arguments', () => {
  const digest = 'c'.repeat(64)
  const { container, rerender } = render(<TestExecutionDetails execution={undefined} />)
  expect(container.innerHTML).toBe('')
  rerender(<TestExecutionDetails execution={{ mode: 'container', network:'none', snapshotDigest: digest, planDigest: digest, acceptance: {
    status:'baseline_mismatch', baseCommitSha:'a'.repeat(40), planDigest: digest, baselineDigest: digest,
    candidateDigest: 'b'.repeat(64), cases: [{ id:'AC1.1', criterionId:'AC1', kind:'change', baseline:'mismatch', candidate:'not_run' }],
  } }} />)
  expect(screen.getByText(/基线不符，已停止验收/)).toBeTruthy()
  expect(screen.getByText(/AC1\.1/)).toBeTruthy()
  expect(screen.getByText(/未执行/)).toBeTruthy()
  expect(screen.queryByText(/已通过/)).toBeNull()
})
