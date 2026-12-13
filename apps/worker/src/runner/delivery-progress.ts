import { assessVerification, digestExecutionJson, executionRecord, type ExecutionObject } from '@ai-devflow/shared'
import { DeliveryError, type DeliveryAttempt, type FileSet } from './verified-delivery'

type Step = { criterionId:string; files:string[] }
export function planTool(delivery:DeliveryAttempt) {
  return { type:'function', function:{ name:'set_plan',
  description:'Plan which declared files to inspect for each approved criterion. Include every criterion exactly once. This does not change any checks.',
  parameters:{ type:'object', additionalProperties:false, required:['steps'], properties:{ steps:{
    type:'array', minItems:1, maxItems:12, items:{ type:'object', required:['criterionId','files'], additionalProperties:false,
      properties:{ criterionId:{type:'string',enum:delivery.steps.map(row=>row.criterionId)},
        files:{type:'array',minItems:1,items:{type:'string',enum:Object.keys(delivery.files)}} } },
  } } },
} }
}

export function planAction(args: Record<string,unknown>, delivery: DeliveryAttempt) {
  const allowed = delivery.steps
  if (Object.keys(args).length !== 1 || !Array.isArray(args.steps) || args.steps.length !== allowed.length)
    throw new Error('Incomplete delivery plan')
  const criteria = new Set(allowed.map(row => row.criterionId))
  const paths = new Set(Object.keys(delivery.files))
  const steps = args.steps.map(raw => {
    const row = executionRecord(raw)
    if (Object.keys(row).length !== 2 || typeof row.criterionId !== 'string' || !criteria.delete(row.criterionId) ||
        !Array.isArray(row.files) || !row.files.length || new Set(row.files).size !== row.files.length ||
        !row.files.every((file): file is string => typeof file === 'string' && paths.has(file)))
      throw new Error('Invalid plan step')
    return { criterionId:row.criterionId, files:row.files }
  })
  return {name:'set_plan' as const, steps}
}

export class DeliveryProgress {
  private readonly seen = new Set<string>()
  private readonly repairs: ExecutionObject[] = []
  private plan: {source:'criteria'|'agent'; steps:Step[]}
  constructor(private readonly delivery: DeliveryAttempt) {
    this.plan = { source:'criteria', steps:delivery.steps }
  }
  setPlan(steps:Step[]) {
    this.plan = { source:'agent',steps }
    return 'Plan recorded. Only independent checks determine acceptance.'
  }

  async verify(files:FileSet, lastTurn:boolean, diagnostics:ExecutionObject) {
    const revision = await digestExecutionJson(files)
    const executionPlan = this.plan
    if (this.seen.has(revision)) throw new DeliveryError('VERIFICATION_FAILED', 'No new candidate to check',
      { ...diagnostics, executionPlan, repairs:this.repairs, stopReason:'unchanged_candidate' })
    this.seen.add(revision)
    const proof = await this.delivery.check(files)
    const verification = { ...proof, repairRounds:this.repairs.length, repairs:[...this.repairs] }
    const decision = assessVerification({ outcome: proof.status, failedRevisions: this.repairs.length + 1, lastTurn })
    if (decision === 'accepted') return { status:'passed' as const, executionPlan, verification }
    if (decision !== 'repair')
      throw new DeliveryError('VERIFICATION_FAILED', 'Candidate rejected', { ...diagnostics, executionPlan, verification })
    const failed = proof.cases.filter(row => !row.passed).map(row => ({
      id:row.id, layer:row.layer ?? 'cli', reason:row.reason ?? 'unexpected_result', inspect:row.inspect ?? [],
      ...(row.dimension && {dimension:row.dimension}),
    }))
    this.repairs.push({ revision, failed, skipped:proof.coverage.skipped })
    const failure = failed.length && failed.every(item => item.reason === 'unexpected_result') ? 'assertion' as const : 'command' as const
    return { status:'repair' as const, failure,
      feedback:'Independent acceptance failed: ' + (failed.length ? JSON.stringify(failed) : 'unchanged revision') +
        '. Inspect these code paths and repair your implementation. Only the declared files are delivered.' }
  }
}
