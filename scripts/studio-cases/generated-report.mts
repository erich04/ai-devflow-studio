import { readGenerated, scoreGenerated, pairedGenerated, focusedGenerated } from './generated-score.ts'
import { handoffResults, readHandoffs } from './trace-handoff-score'
console.log(
  JSON.stringify(
    {
      fixed: scoreGenerated(readGenerated('fixed'), 'direct', false),
      ...pairedGenerated(readGenerated('paired')),
      focused: focusedGenerated(readGenerated('focused')),
      product: focusedGenerated(readGenerated('product'), true, 'product'),
      handoff: handoffResults(readHandoffs('handoff-observed')),
    },
    null,
    2,
  ),
)
