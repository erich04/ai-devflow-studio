import type { StudioCase } from './definition'
export const issue325: StudioCase = {
  issue: 325,
  path: 'packages/shared/src/brief-reduction.ts',
  objective:
    'Compute safe informational revision guidance for an oversized coding brief using UTF-8 byte counts only. All counts must be nonnegative safe integers, limitBytes strictly positive and bodyBytes <= minimumBytes. Reject invalid input or unsafe minimumBytes + 2 with undefined. The preview minimumBytes includes the current design body but still needs two reserved bytes. Optional requiredBytes is an audited complete runtime measurement already including reservations; never add two to that value. cutBytes = how many bytes the stricter total exceeds the limit, clamped at zero. Removing bytes ONLY from the design must leave at least one original byte, never assume arbitrary expansion. maxBodyBytes = bodyBytes minus cutBytes if positive, otherwise null. otherCuts = amount still to save elsewhere after reducing the body to one byte (zero removable if originally empty). Pure, return exactly those three fields. No string coercion.',
  baseline:
    'export type ReductionInput = {\n  limitBytes: number\n  minimumBytes: number\n  bodyBytes: number\n  requiredBytes?: number\n}\nexport type BriefReduction = {\n  cutBytes: number\n  maxBodyBytes: number | null\n  otherCuts: number\n}\nexport function briefReduction(input: ReductionInput): BriefReduction | undefined {\n  return undefined\n}\n',
  setup: `const ask=(v={})=>m.briefReduction({limitBytes:24000,minimumBytes:28066,bodyBytes:21537,...v})`,
  checks: [
    ['legacy', `ask()`, { cutBytes: 4068, maxBodyBytes: 17469, otherCuts: 0 }],
    ['runtime', `ask({minimumBytes:23050,requiredBytes:25040})`, { cutBytes: 1040, maxBodyBytes: 20497, otherCuts: 0 }],
    ['combined', `ask({requiredBytes:27120,private:'ignored'})`, { cutBytes: 4068, maxBodyBytes: 17469, otherCuts: 0 }],
    ['boundary', `ask({minimumBytes:23998,requiredBytes:24000})`, { cutBytes: 0, maxBodyBytes: 21537, otherCuts: 0 }],
    [
      'infeasible',
      `[ask({bodyBytes:4068}),ask({bodyBytes:0}),ask({bodyBytes:4069})]`,
      [
        { cutBytes: 4068, maxBodyBytes: null, otherCuts: 1 },
        { cutBytes: 4068, maxBodyBytes: null, otherCuts: 4068 },
        { cutBytes: 4068, maxBodyBytes: 1, otherCuts: 0 },
      ],
    ],
    ['empty', `ask({bodyBytes:0,minimumBytes:0})`, { cutBytes: 0, maxBodyBytes: null, otherCuts: 0 }],
    [
      'invalid',
      `['limitBytes','minimumBytes','requiredBytes','bodyBytes'].every(k=>[-1,1.5,'123',null,NaN,Infinity].every(v=>ask({[k]:v})===undefined))`,
      true,
    ],
    [
      'range',
      `[{limitBytes:0},{minimumBytes:Number.MAX_SAFE_INTEGER-1},{bodyBytes:28067}].every(v=>ask(v)===undefined)`,
      true,
    ],
  ],
}
