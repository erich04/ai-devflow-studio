import { readLedger, scoreMatched, scoreControls, scoreDelivery } from './peer-score.ts'

import { readHandoffs, handoffResults } from './trace-handoff-score.ts'
console.log(
  JSON.stringify(
    {
      handoffFirst: handoffResults(readHandoffs('handoff-first')),
      handoffFinal: handoffResults(readHandoffs('handoff-final')),
      pilotControls: scoreControls(readLedger('pilot-controls')),
      pilotDelivery: scoreDelivery(readLedger('pilot-delivery')),
      pilotMatched: scoreMatched(readLedger('pilot-matched')),
      controls: scoreControls(readLedger('controls')),
      matched: scoreMatched(readLedger('matched')),
      reversed: scoreMatched(readLedger('reversed')),
    },
    null,
    2,
  ),
)
