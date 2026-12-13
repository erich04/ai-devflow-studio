import { edit, type Case, type Check } from './definition'

function pair(
  id: string,
  objective: string,
  a: [string, string, string, string],
  b: [string, string, string, string],
  checks: Check[],
  held = false,
): Case {
  const x = 'src/' + a[0] + '.js',
    y = 'src/' + b[0] + '.js'
  return {
    id,
    category: 'cross',
    split: held ? 'holdout' : 'development',
    origin: 'studio-scenario/' + id,
    objective,
    files: { [x]: a[1] + '\n', [y]: b[1] + '\n' },
    edits: [edit(x, a[2], a[3]), edit(y, b[2], b[3])],
    checks,
    setup: 'const a=await import("./' + x + '"), b=await import("./' + y + '")',
  }
}
export const features: Case[] = [
  pair(
    'queue-view',
    'Expose a separate Draining state in both the queue and the status totals. A running job with cancelRequested === true is draining. A queued job stays queued even if cancellation was requested. Use lowercase state ids in state() and include all four buckets (including zero) in counts(). Preserve the done fallback and do not mutate rows.',
    [
      'stage',
      `export function state(job) {
  if (job.finished) return 'done'
  return job.started ? 'running' : 'queued'
}`,
      'return job.started ?',
      "if (job.started && job.cancelRequested === true) return 'draining'\n  return job.started ?",
    ],
    [
      'queue',
      `import { state } from './stage.js'
const labels = { queued:'Waiting', running:'Working', done:'Ended' }
export const label = job => labels[state(job)]
export function counts(rows) {
  const out={ queued:0, running:0, done:0 }
  for (const row of rows) out[state(row)]++
  return out
}`,
      `done:'Ended' }
export const label = job => labels[state(job)]
export function counts(rows) {
  const out={ queued:0, running:0, done:0`,
      `done:'Ended', draining:'Draining' }
export const label = job => labels[state(job)]
export function counts(rows) {
  const out={ queued:0, running:0, done:0, draining:0`,
    ],
    [
      [
        'states',
        '[{},{started:1},{started:1,finished:1}].map(o=>a.state(Object.freeze({...o,cancelRequested:true})))',
        ['queued', 'draining', 'done'],
      ],
      ['empty', 'b.counts([])', { queued: 0, running: 0, done: 0, draining: 0 }],
      [
        'totals',
        'b.counts([{started:true,cancelRequested:1},{started:true,cancelRequested:true},{}])',
        { queued: 1, running: 1, draining: 1, done: 0 },
      ],
      ['copy', 'b.label({started:true,cancelRequested:true})', 'Draining'],
    ],
  ),
  pair(
    'tag-search',
    'Support case-insensitive exact tag filters in the search box. parse(text) returns {words,tags} in input order per list, lowercase. Split on whitespace. Nonempty tag:VALUE tokens become tags without the prefix. Bare tag: stays a word. Ignore duplicate tags. Match titles by all words as substrings and require every filter tag on the row, treating missing tags as empty. Preserve input order and identity.',
    [
      'parse',
      `export function parse(text) {
  return {words:text.toLowerCase().split(/\\s+/).filter(Boolean)}
}`,
      `return {words:text.toLowerCase().split(/\\s+/).filter(Boolean)}`,
      `const words=[], tags = new Set()
  for(const item of text.toLowerCase().split(/\\s+/).filter(Boolean)) {
    if(item.startsWith('tag:') && item.length>4) tags.add(item.slice(4))
    else words.push(item)
  }
  return {words,tags:[...tags]}`,
    ],
    [
      'search',
      `import { parse } from './parse.js'
export function search(rows, text) {
  const {words}=parse(text)
  return rows.filter(r=>words.every(w=>r.title.toLowerCase().includes(w)))
}`,
      `const {words}=parse(text)
  return rows.filter(r=>words.every(w=>r.title.toLowerCase().includes(w)))`,
      `const {words,tags}=parse(text)
  return rows.filter(r=>words.every(w=>r.title.toLowerCase().includes(w)) && tags.every(t=>r.tags?.some(s=>s.toLowerCase()===t)))`,
    ],
    [
      ['parse', `a.parse('  Hi TAG:Db Tag: M tag:db  tag:z ')`, { words: ['hi', 'tag:', 'm'], tags: ['db', 'z'] }],
      [
        'intersection',
        `b.search([{title:'X',tags:['db']},{title:'aX',tags:['Db','y']},{title:'x',tags:['db2','y']},{title:'x'}],'x tag:y tag:Db')`,
        [{ title: 'aX', tags: ['Db', 'y'] }],
      ],
      ['legacy', `(()=>{const r={title:'Patch'};return b.search([r,{title:'bad'}],'a ch')[0]===r})()`, true],
    ],
  ),
  pair(
    'stream-records',
    'Carry multi-line strings through the event stream. frame(id,text) emits the id line, one "data: " line per line of text (including trailing empties), and a blank terminator, using LF. Normalize CRLF inputs to LF on both ends. read(frame) returns {id,text} strings, skips comment/other lines, and removes at most one space after each colon. Preserve inner colons, leading spaces and Unicode.',
    [
      'emit',
      `export const frame = (id,text) => 'id: '+id+'\\ndata: '+text+'\\n\\n'`,
      "'\\ndata: '+text+",
      `'\\n'+text.replaceAll('\\r\\n','\\n').split('\\n').map(t=>'data: '+t).join('\\n')+`,
    ],
    [
      'read',
      `export function read(frame) {
  const rows=frame.split('\\n')
  return {id:rows[0].slice(4),text:rows[1].slice(6)}
}`,
      `const rows=frame.split('\\n')
  return {id:rows[0].slice(4),text:rows[1].slice(6)}`,
      `const rows=frame.split(/\\r?\\n/)
  const id=rows.find(s=>s.startsWith('id:'))?.replace(/^id: ?/,'') ?? ''
  const text=rows.filter(s=>s.startsWith('data:')).map(s=>s.replace(/^data: ?/,'')).join('\\n')
  return {id,text}`,
    ],
    [
      ['encoding', `a.frame(3,'q\\r\\n\\n')`, 'id: 3\ndata: q\ndata: \ndata: \n\n'],
      [
        'comments',
        `b.read(': k\\r\\nid:ab\\r\\ndata:  x:y\\r\\nevent: line\\r\\ndata:end\\r\\n\\r\\n')`,
        { id: 'ab', text: ' x:y\nend' },
      ],
      ['round-trip', `b.read(a.frame(5,'中文\\nx:y\\n'))`, { id: '5', text: '中文\nx:y\n' }],
    ],
  ),
  pair(
    'config-migration',
    'Migrate notification settings from legacy boolean beep to sound ("on", "off" or "auto"). load accepts a plain object, a valid sound wins over beep. Invalid or absent sound falls back to a boolean beep, then "auto". save returns a normalized object tagged version:2. Both APIs drop beep, preserve unrelated fields and never mutate the input. Loading does not add a version.',
    [
      'normalize',
      `export function load(raw) {
  return {...raw,beep:!!raw.beep}
}`,
      'return {...raw,beep:!!raw.beep}',
      `const {beep,sound,...rest}=raw
  return {...rest,sound:['on','off','auto'].includes(sound)?sound:typeof beep==='boolean'?(beep?'on':'off'):'auto'}`,
    ],
    [
      'persist',
      `import {load} from './normalize.js'
export const save = raw => ({...load(raw), version:1})`,
      'version:1',
      'version:2',
    ],
    [
      [
        'legacy',
        '[{},{beep:false},{beep:true},{beep:"on"}].map(a.load)',
        [{ sound: 'auto' }, { sound: 'off' }, { sound: 'on' }, { sound: 'auto' }],
      ],
      ['prefer', 'a.load({sound:"auto",beep:true,x:1})', { sound: 'auto', x: 1 }],
      [
        'idempotent',
        'b.save(b.save(Object.freeze({sound:"yes",beep:false,x:2,version:1})))',
        { sound: 'off', x: 2, version: 2 },
      ],
    ],
  ),
  pair(
    'activity-export',
    'Complete cursor pagination. page(sortedIds,after,limit) returns {items,next} starting strictly after a present id, null starts the list, unknown id is empty, limit is positive. next is the final returned id only when more exist, otherwise null. collect(fetch) calls the async fetch(cursor) starting at null until next is null. Preserve all items and order even across empty pages. Zero is a valid cursor. Reject a repeated non-null cursor with Error("cursor loop") before fetching it twice.',
    [
      'page',
      `export function page(ids,after,limit) {
  return {items:ids.slice(0,limit),next:null}
}`,
      'return {items:ids.slice(0,limit),next:null}',
      `const start=after===null?0:ids.indexOf(after)+1
  if(!start && after!==null)return {items:[],next:null}
  const items=ids.slice(start,start+limit)
  return {items,next:start+items.length<ids.length?items.at(-1):null}`,
    ],
    [
      'export',
      `export async function collect(fetch) {
  return (await fetch(null)).items
}`,
      'return (await fetch(null)).items',
      `const seen=new Set(), ids=[]
  let cursor=null
  do {
    if(seen.has(cursor)) throw Error('cursor loop')
    seen.add(cursor)
    const {items,next}=await fetch(cursor)
    ids.push(...items)
    cursor=next
  } while(cursor!==null)
  return ids`,
    ],
    [
      [
        'boundaries',
        '[null,0,2,3,8].map(id=>a.page([0,1,2,3],id,2))',
        [
          { items: [0, 1], next: 1 },
          { items: [1, 2], next: 2 },
          { items: [3], next: null },
          { items: [], next: null },
          { items: [], next: null },
        ],
      ],
      ['zero', 'b.collect(async i=>a.page([0,1,2],i,1))', [0, 1, 2]],
      ['empty', 'b.collect(async i=>i===null?{items:[],next:7}:{items:[9],next:null})', [9]],
      [
        'loop',
        `(async()=>{let n=0;try{await b.collect(async i=>({items:[],next:++n>3?null:i===1?2:1}))}catch(e){return [n,e.message]}})()`,
        [3, 'cursor loop'],
      ],
    ],
    true,
  ),
  pair(
    'draft-revision',
    'Prevent lost updates when saving drafts. put(store, request) reads a Map keyed by id with values {rev,text}. Require an exact expectedRev (missing draft has rev 0). On mismatch return {status:409,rev:currentRevision} without writing, otherwise store {rev:currentRevision+1,text} and return {status:200,rev:newRevision}. save(send,draft) sends {id,text,expectedRev:draft.rev} once, returns a new updated draft on 200 preserving extra fields and throws Error("stale draft") on 409. Do not mutate caller data.',
    [
      'store',
      `export function put(store, {id,text}) {
  store.set(id,{rev:1,text})
  return {status:200,rev:1}
}`,
      `{id,text}) {
  store.set(id,{rev:1,text})
  return {status:200,rev:1}`,
      `{id,text,expectedRev}) {
  const rev=store.get(id)?.rev ?? 0
  if(rev!==expectedRev)return {status:409,rev}
  store.set(id,{rev:rev+1,text})
  return {status:200,rev:rev+1}`,
    ],
    [
      'client',
      `export async function save(send,draft) {
  await send({id:draft.id,text:draft.text})
  return draft
}`,
      `await send({id:draft.id,text:draft.text})
  return draft`,
      `const r=await send({id:draft.id,text:draft.text,expectedRev:draft.rev})
  if(r.status===409) throw Error('stale draft')
  return {...draft,rev:r.rev}`,
    ],
    [
      ['missing', `a.put(new Map(),{id:'b',text:'q'})`, { status: 409, rev: 0 }],
      [
        'race',
        `(()=>{const s=new Map(); const call=text=>a.put(s,{id:'j',text,expectedRev:0});return [call('x'),call('b'),s.get('j')]})()`,
        [
          { status: 200, rev: 1 },
          { status: 409, rev: 1 },
          { text: 'x', rev: 1 },
        ],
      ],
      [
        'wire',
        `(async()=>{const sent=[];const d=await b.save(r=>{sent.push(r);return {status:200,rev:5}},Object.freeze({id:2,text:'p',rev:4,x:1}));return [sent,d]})()`,
        [[{ id: 2, text: 'p', expectedRev: 4 }], { id: 2, text: 'p', rev: 5, x: 1 }],
      ],
      [
        'conflict',
        `(async()=>{let n=0;try{await b.save(()=>{n++;return {status:409,rev:6}},{id:'q',rev:1})}catch(e){return [n,e.message]}})()`,
        [1, 'stale draft'],
      ],
    ],
    true,
  ),
]
