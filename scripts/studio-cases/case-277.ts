import type { StudioCase } from './definition'
export const issue277: StudioCase = {
  issue: 277,
  path: 'apps/desktop/src/views/request-calibration.ts',
  objective:
    'Implement requestCalibration to compare a provider input token receipt with the exact same request estimate. Return null on blocked request (blockedBy not null), missing receipt, any non-safe-integer or negative counter, zero budget/threshold or threshold exceeding budget. Zero reported tokens are valid. delta=reported-estimated. relativePct is delta / reported * 100 rounded to nearest tenth via Math.round, null if reported zero and never negative zero. Both actual and estimate have pressure normal below softThreshold, soft from softThreshold through inputBudget inclusive and hard above budget. measured is actual pressure. underestimatedPressure iff measured pressure is strictly more severe than estimated. Pure, never return arbitrary input fields.',
  baseline:
    "export type CalibrationInput = {\n  tokens: number\n  reportedTokens: number | null\n  inputBudget: number\n  softThreshold: number\n  blockedBy: string | null\n}\nexport type Calibration = {\n  delta: number\n  relativePct: number | null\n  measured: 'normal' | 'soft' | 'hard'\n  underestimatedPressure: boolean\n}\n// Only a completed attempt with unambiguous provider usage is projected with reportedTokens.\nexport function requestCalibration(input: CalibrationInput): Calibration | null {\n  return null\n}\n",
  setup: `const base={tokens:79,reportedTokens:80,inputBudget:100,softThreshold:80,blockedBy:null}
const run=(v={})=>m.requestCalibration({...base,...v})`,
  checks: [
    [
      'receipt',
      `run({secret:'ignored'})`,
      { delta: 1, relativePct: 1.3, measured: 'soft', underestimatedPressure: true },
    ],
    [
      'over',
      `run({tokens:203,reportedTokens:0})`,
      { delta: -203, relativePct: null, measured: 'normal', underestimatedPressure: false },
    ],
    [
      'thresholds',
      `[79,80,100,101].map(reportedTokens=>run({reportedTokens,tokens:80})).map(r=>[r.measured,r.underestimatedPressure])`,
      [
        ['normal', false],
        ['soft', false],
        ['soft', false],
        ['hard', true],
      ],
    ],
    [
      'sign',
      `[run({tokens:80,reportedTokens:51}).relativePct,Object.is(run({tokens:10001,reportedTokens:10000}).relativePct,-0)]`,
      [-56.9, false],
    ],
    [
      'availability',
      `[run({blockedBy:'payload_bytes'}), run({reportedTokens:null}),run({reportedTokens:undefined}),run({softThreshold:110}),run({inputBudget:0}),run({softThreshold:0})]`,
      Array(6).fill(null),
    ],
    [
      'guards',
      `['reportedTokens','tokens','inputBudget','softThreshold'].every(key=>[NaN,Infinity,0.2,Number.MAX_SAFE_INTEGER+1,-1,'1'].every(v=>run({[key]:v})===null))`,
      true,
    ],
    [
      'improved',
      `[run({tokens:100,reportedTokens:99}).underestimatedPressure,run({tokens:102,reportedTokens:103}).underestimatedPressure,run({tokens:0,reportedTokens:102}).underestimatedPressure]`,
      [false, false, true],
    ],
  ],
}
