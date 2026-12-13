import type { StudioCase } from './definition'
export const issue332: StudioCase = {
  issue: 332,
  path: 'apps/desktop/electron/memory-rerank-admission.ts',
  objective:
    'Implement an in-process circuit breaker for one optional sentence similarity helper. Use injected monotonic millisecond clock. Allow at most TWO unresolved permits in total, else deny busy with retryMs 0. A normal ok resets consecutive fault count. A cancel is neutral. Two consecutive faults open a 1000ms cooldown from second finish. Deny cooldown (before busy) with remaining ms rounded up. At expiry allow only ONE probe even with available capacity, otherwise busy. Probe ok clears breaker; probe cancel releases for immediate fresh probe; probe fault opens a doubled cooldown from finish capped at 8000ms. Finish is idempotent, releases exactly one slot. When opening or closing the breaker, ignore stale outcomes of other already issued permits but still release their slots. Different instances independent. Never schedule timers or store request content.',
  baseline:
    "export type Outcome = 'ok' | 'fault' | 'cancel'\nexport type Permit = { allowed: false; reason: 'busy' | 'cooldown'; retryMs: number } |\n  { allowed: true; probe: boolean; finish(outcome: Outcome): void }\n\n// One local similarity helper. No query text, project data or wall-clock values.\nexport function createRerankAdmission(now: () => number = () => performance.now()): () => Permit {\n  return () => ({allowed:true,probe:false,finish:()=>{}})\n}\n",
  setup: `let time=0
let get; const reset=()=>{time=0;get=m.createRerankAdmission(()=>time)}
const open=()=>{get().finish("fault");get().finish("fault")}
const state=p=>p.allowed?(p.probe?'probe':'normal'):[p.reason,p.retryMs]`,
  checks: [
    [
      'bounded',
      `(()=>{reset();const a=get(),b=get();const x=state(get());a.finish('ok');a.finish('fault');return [x,state(get()),state(get())]})()`,
      [['busy', 0], 'normal', ['busy', 0]],
    ],
    [
      'window',
      `(()=>{reset();open();time=0.4;const a=state(get());time=999.2;const b=state(get());time=1000;return [a,b,state(get()),state(get())]})()`,
      [['cooldown', 1000], ['cooldown', 1], 'probe', ['busy', 0]],
    ],
    [
      'cancel',
      `(()=>{reset();get().finish('fault');get().finish('cancel');get().finish('fault');time=1010;get().finish('cancel');const a=get();a.finish('ok');return [state(a),state(get())]})()`,
      ['probe', 'normal'],
    ],
    [
      'backoff',
      `(()=>{reset();open();return [1000,2000,4000,8000,8000].map(d=>{time+=d;const p=get();time+=12;p.finish('fault');return state(get())})})()`,
      [2000, 4000, 8000, 8000, 8000].map((d) => ['cooldown', d]),
    ],
    [
      'reset',
      `(()=>{reset();get().finish('fault');get().finish('ok');open();time=1000;get().finish('ok');open();return state(get())})()`,
      ['cooldown', 1000],
    ],
    [
      'stale',
      `(()=>{reset();const old=get();open();time=1001;get().finish('ok');old.finish('fault');get().finish('fault');return state(get())})()`,
      'normal',
    ],
    [
      'isolation',
      `(()=>{reset();open();const other=m.createRerankAdmission(()=>time);return [state(other()),state(get())]})()`,
      ['normal', ['cooldown', 1000]],
    ],
  ],
}
