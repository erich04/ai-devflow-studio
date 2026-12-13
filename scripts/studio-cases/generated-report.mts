import { readGenerated, scoreGenerated, pairedGenerated, focusedGenerated } from './generated-score.ts'
console.log(
  JSON.stringify(
    {
      fixed: scoreGenerated(readGenerated('fixed'), 'direct', false),
      ...pairedGenerated(readGenerated('paired')),
      focused: focusedGenerated(readGenerated('focused')),
    },
    null,
    2,
  ),
)
