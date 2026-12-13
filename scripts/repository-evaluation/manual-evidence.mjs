// The frozen manual fixture asks for an unchanged revision. The pre-approval
// delivery alone cannot establish that the proposed patch preserves it.
export function manualEvidence(view, delivered, original) {
  if (
    !Array.isArray(view.revision?.files) ||
    view.revision.files.length ||
    original !== 'export const value = 1;\n' ||
    delivered !== original
  )
    throw Error('Manual no-change check failed')
  return 'Operator inspected the actual value.js bytes: export const value = 1. No automated test ran.'
}
