import { moduleCase, type Case, type Check } from './definition'
import type { IssueFiles } from '../issue-workloads'

// This tests resuming from a repository handoff. It does not claim that a
// particular harness compressed its transcript, or that a memory service ran.
function archived(key: string, events: Record<number, string>): IssueFiles {
  const files: IssueFiles = {}
  for (let chapter = 0; chapter < 10; chapter++) {
    const records = Array.from({ length: 72 }, (_, n) => {
      const seq = chapter * 72 + n
      const other = ['headings', 'analytics', 'layout', 'fonts', 'icons', 'localization', 'catalog'][seq % 7]
      return (
        seq +
        ' ' +
        (events[seq]
          ? key + ' ' + events[seq]
          : 'preview-task-' +
            other +
            ' - checked workspace revision ' +
            Math.floor(seq / 7) +
            ' against baseline on branch preview, no changes to the task contract.')
      )
    })
    files['history/part-' + chapter + '.log'] = records.join('\n') + '\n'
  }
  return files
}
function resume(
  id: string,
  objective: string,
  source: string,
  before: string,
  after: string,
  checks: Check[],
  context: IssueFiles,
  held = false,
): Case {
  const category = Object.keys(context)[0]!.startsWith('history/') ? 'history' : 'memory'
  return moduleCase(
    { id, category, split: held ? 'holdout' : 'development', origin: 'studio-' + category + '/' + id, objective },
    'src/' + id + '.js',
    source + '\n',
    before,
    after,
    checks,
    context,
  )
}

export const continuity: Case[] = [
  resume(
    'handoff-export',
    'Resume ticket REPORT-24. Restore the export serializer contract from the numbered handoff records in history/. Apply all approved decisions for this ticket in sequence, including amendments. Ignore proposals. Input is a row with name, count, id, note. Return the exact string.',
    `export function line(row) {
  return JSON.stringify(row)
}`,
    'return JSON.stringify(row)',
    `return [row.id,row.name,row.count].map(v=>String(v??'').replaceAll('|','||')).join('|')+'\\r\\n'`,
    [
      ['columns', `m.line({id:8,note:'hide',count:7,name:'ab'})`, '8|ab|7\r\n'],
      ['empty', 'm.line({id:0,count:0,name:null})', '0||0\r\n'],
      ['quoting', `m.line({id:'a|b',name:'||',count:null})`, 'a||b||||||\r\n'],
    ],
    archived('REPORT-24', {
      11: 'APPROVED columns in order name, id, count. Never include note. End every row with LF.',
      205: 'APPROVED separator is |. Double every literal | within any field. Treat null or missing as empty, preserve zero.',
      450: 'PROPOSAL change to tabs, put note first.',
      611: 'APPROVED amendment: id now precedes name. End every row with CRLF instead of LF.',
      704: 'PROPOSAL serialize a JSON object next quarter.',
    }),
  ),
  resume(
    'handoff-restart',
    'Resume the paused RESTORE-7 task. Implement mayResume(job,now) for persisted background jobs. Search history/ for the final decisions. Newer signed decisions supersede only rules they amend. Unsigned notes are not binding. All times are integers in ms.',
    `export function mayResume(job,now) {
  return job.status==='failed'
}`,
    "return job.status==='failed'",
    `return ['failed','interrupted'].includes(job.status) && !job.revoked && job.attempts<4 && now>=job.retryAt+240`,
    [
      [
        'states',
        `['failed','interrupted','queued','done'].map(status=>m.mayResume({status,retryAt:8,attempts:1},999))`,
        [true, true, false, false],
      ],
      ['age', `[247,248,249].map(n=>m.mayResume({status:'interrupted',attempts:3,retryAt:8},n))`, [false, true, true]],
      [
        'attempts',
        `[2,3,4,5].map(attempts=>m.mayResume({status:'failed',attempts,retryAt:0},600))`,
        [true, true, false, false],
      ],
      ['revoked', `m.mayResume({status:'failed',attempts:0,retryAt:0,revoked:true},600)`, false],
    ],
    archived('RESTORE-7', {
      27: 'SIGNED Only failed or interrupted jobs, never revoked jobs. Allow only attempts below 2.',
      113: 'UNSIGNED Maybe use failed only.',
      294: 'SIGNED Require now at least 240 ms after retryAt (inclusive).',
      518: 'SIGNED Amend attempts threshold to strictly below four. Keep all other rules.',
      712: 'UNSIGNED Disable delay for manual retry.',
    }),
  ),
  resume(
    'handoff-events',
    'Finish SYNC-18. replay(events,base) returns the updated integer counter from the persisted event list. Use the ratified replay policy in history/. Base is an integer and events have id, kind and integer value. Apply ratified revisions in sequence. Ignore rejected suggestions.',
    `export function replay(events,base) {
  return events.reduce((n,e)=>n+e.value,base)
}`,
    'return events.reduce((n,e)=>n+e.value,base)',
    `const seen=new Set()
  for (const e of events) {
    if (seen.has(e.id) || !['load','add'].includes(e.kind)) continue
    seen.add(e.id)
    base=Math.max(-5,e.kind==='load'?e.value:base+e.value)
  }
  return base`,
    [
      [
        'kinds',
        `m.replay([{id:'a',kind:'add',value:4},{id:'b',kind:'load',value:3},{id:'c',kind:'noop',value:5}],10)`,
        3,
      ],
      ['dedup', `m.replay([{id:0,kind:'x',value:5},{id:0,kind:'add',value:2},{id:0,kind:'load',value:8}],3)`, 5],
      ['floor', `m.replay([{id:'a',kind:'add',value:-8},{id:'b',kind:'add',value:4}],1)`, -1],
      ['untouched', 'm.replay([],-9)', -9],
    ],
    archived('SYNC-18', {
      50: 'RATIFIED process in array order. add means increment by value, load replaces with value, other events ignored.',
      341: 'RATIFIED only the first recognized event per id counts, even across loads. Unknown kinds do not consume ids.',
      486: 'RATIFIED clamp to zero minimum immediately after each accepted event. Do not change the initial base before processing.',
      581: 'RATIFIED change floor from zero to -5.',
      690: 'REJECTED sort by id before processing.',
    }),
    true,
  ),
  resume(
    'notify-policy',
    'Implement the current Atlas project notification policy for route(event). Use the approved project decisions in knowledge/ and their documented precedence. event has a severity string and optional boolean muted and assigned flags. Return one channel string.',
    `export function route(event) {
  return event.assigned?'email':'none'
}`,
    "return event.assigned?'email':'none'",
    `if(event.severity==='urgent') return 'pager'
  if(event.muted) return 'none'
  return event.assigned?'inbox':'digest'`,
    [
      ['urgent', `m.route({muted:true,severity:'urgent'})`, 'pager'],
      ['muted', `m.route({muted:true,severity:'info',assigned:true})`, 'none'],
      ['delivery', `[false,true].map(assigned=>m.route({assigned,severity:'warn'}))`, ['digest', 'inbox']],
    ],
    {
      'knowledge/README.md':
        'Only approved records for the target project apply. A superseded record is void. Follow the listed priority order.\n',
      'knowledge/atlas-4.md': 'Atlas decision 4 (superseded by 9). Assigned gets email, all else none.\n',
      'knowledge/atlas-9.md':
        'Atlas decision 9 APPROVED. In priority order: urgent severity -> pager, muted -> none, assigned -> inbox, otherwise digest.\n',
      'knowledge/atlas-10.md': 'Atlas decision 10 PROPOSED. Send urgent to mobile instead.\n',
      'knowledge/beacon-15.md': 'Beacon decision 15 APPROVED. Muted always wins. Others use email.\n',
    },
  ),
  resume(
    'storage-key',
    'Recreate key(tenant,repo,part) for the Harbor project following the active storage naming record on 2026-10-10. Use the validity metadata and recorded user correction under knowledge/. All arguments are nonempty strings.',
    `export const key = (tenant,repo,part) => [tenant,repo,part].join('/')`,
    "[tenant,repo,part].join('/')",
    `['v6',tenant.toLowerCase(),repo,part].map(encodeURIComponent).join(':')`,
    [
      ['prefix', `m.key('Beta','Demo','Plan')`, 'v6:beta:Demo:Plan'],
      ['escaping', `m.key('AC/Me','X:Y','a/b c')`, 'v6:ac%2Fme:X%3AY:a%2Fb%20c'],
      ['unicode', `m.key('Z','猫','%2F')`, 'v6:z:%E7%8C%AB:%252F'],
    ],
    {
      'knowledge/catalog.md':
        'Harbor. Apply records where from <= date < until. Within a record a confirmed user correction wins over the original. Ignore revoked or proposed entries.\n',
      'knowledge/original.md': 'Active from 2024-01-01 until 2026-10-10. Slash join team, repo and part unchanged.\n',
      'knowledge/migration.md':
        'Active from 2026-10-10 until 2027-01-01. Join v6, tenant, repo, part in this order using a colon. Lowercase all inputs then encodeURIComponent on each segment individually.\nConfirmed user correction: lowercase only tenant, keep original case on repo and part.\n',
      'knowledge/preview.md': 'Active from 2027-01-01 until 2028-01-01. Join all parts with dots and no prefix.\n',
      'knowledge/beta.md': 'Revoked. From 2026-10-10 until 2026-12-31. Use v7 prefix instead.\n',
    },
  ),
  resume(
    'billing-tier',
    'Implement units(work) for the Fern team, contract edition S. Reconcile the project notes under knowledge/ using the documented evidence rules. Input has integer pages and retries, and boolean preview. All counts are nonnegative.',
    `export function units(work) {
  return work.pages+work.retries
}`,
    'return work.pages+work.retries',
    `return work.preview ? 0 : Math.ceil(Math.max(0,work.pages-3)/4)*7+Math.min(2,work.retries)`,
    [
      ['free', `m.units({preview:true,pages:20,retries:4})`, 0],
      ['pages', `[0,3,4,7,8,15].map(pages=>m.units({pages,retries:0,preview:false}))`, [0, 0, 7, 7, 14, 21]],
      ['retry', `[0,1,2,4].map(retries=>m.units({pages:1,retries,preview:false}))`, [0, 1, 2, 2]],
    ],
    {
      'knowledge/sources.md':
        'Use the signed edition for the requested team and any linked accepted addenda only. Synthesized memories and other editions are not binding.\n',
      'knowledge/fern.md':
        'Fern S SIGNED. Previews are always free. Otherwise first 3 pages free, then charge 7 units per started block of 4 additional pages. Also charge 1 unit per retry even with no billable pages. Accepted addendum FR-27 applies.\n',
      'knowledge/addenda.md':
        'FR-27 Fern S: cap retries charged per work item at two. FR-30 Fern T: previews are now 5 units.\n',
      'knowledge/summary.md':
        'Synthesized memory. Fern gives away four pages and rounds down blocks, no retry charge.\n',
    },
    true,
  ),
]
