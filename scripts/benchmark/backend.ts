import { moduleCase, type Case, type Check } from './definition'

function database(
  id: string,
  objective: string,
  schema: string,
  rows: (string | number | null)[][],
  signature: string,
  stub: string,
  fix: string,
  checks: Check[],
  held = false,
): Case {
  const path = 'src/' + id + '.js'
  const t = moduleCase(
    {
      id,
      category: 'backend',
      origin: 'studio-sqlite/' + id,
      split: held ? 'holdout' : 'development',
      objective:
        objective + ' Use synchronous node:sqlite DatabaseSync and bound SQL parameters. Keep the schema unchanged.',
    },
    path,
    `// ` + schema + '\nexport function ' + signature + ' {\n  ' + stub + '\n}\n',
    stub,
    fix,
    checks,
  )
  // Each observation has a new in-memory DB. No rows or handles leave the container.
  t.setup +=
    `
    const {DatabaseSync}=await import('node:sqlite')
    function db(){
      const d=new DatabaseSync(':memory:')
      d.exec(` +
    JSON.stringify(schema) +
    `)
      const stmt=d.prepare('INSERT INTO ` +
    schema.split(' ')[2] +
    ' VALUES(' +
    rows[0]!.map(() => '?').join(',') +
    `)')
      for (const r of ` +
    JSON.stringify(rows) +
    `) stmt.run(...r)
      return d
    }`
  return t
}
const retry = moduleCase(
  {
    id: 'retry-delay',
    category: 'backend',
    origin: 'studio-http/retry-delay',
    split: 'holdout',
    objective:
      'Implement delay(status,retryAfter,attempt,nowMs). Return null unless status is 429 or 503 and integer attempt is 0..3. Valid Retry-After is trimmed unsigned integer seconds or a valid UTC HTTP date ending in GMT. Convert to nonnegative milliseconds from nowMs. Invalid or absent headers fall back to 250 * 2^attempt ms. Cap all delays at 30000 ms, honor zero. Do not rely on wall time.',
  },
  'src/retry-delay.js',
  `export function delay(status,retryAfter,attempt,nowMs) {
  return status===429?1000:null
}
`,
  'return status===429?1000:null',
  `if (![429,503].includes(status) || !Number.isInteger(attempt) || attempt<0 || attempt>3) return null
  const v=retryAfter?.trim() ?? ''
  const date=v.endsWith('GMT') ? Date.parse(v) : NaN
  return Math.min(30000,/^\\d+$/.test(v)?Number(v)*1000:Number.isFinite(date)?Math.max(0,date-nowMs):250*2**attempt)`,
  [
    [
      'eligible',
      `[[429,4],[502,0],[503,-1],[503,1.5],[429,1]].map(([s,n])=>m.delay(s,null,n,0))`,
      [null, null, null, null, 500],
    ],
    [
      'seconds',
      `['0',' 03 ','99999','1.5','-1','x'].map(h=>m.delay(503,h,3,123456))`,
      [0, 3000, 30000, 2000, 2000, 2000],
    ],
    ['date', `[3000,0,99999].map(t=>m.delay(429,'Thu, 01 Jan 1970 00:00:40 GMT',0,t===3000?39003:t))`, [997, 30000, 0]],
  ],
)
export const backend: Case[] = [
  database(
    'task-slice',
    'Implement page(db,project,cursor,limit). Return up to limit rows {id,ms} from that project ordered ms DESC, id ASC on ties. A null cursor starts at the latest row. Otherwise cursor is {ms,id} and the query must strictly advance even if the exact row no longer exists. A zero limit returns [].',
    'CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, ms INTEGER NOT NULL)',
    [
      ['c', 'a', 8],
      ['b', 'a', 8],
      ['a', 'a', 3],
      ['d', 'b', 10],
      ['e', "b'b", 1],
    ],
    'page(db,project,cursor,limit)',
    "return db.prepare('SELECT id,ms FROM tasks LIMIT ?').all(limit)",
    `return db.prepare('SELECT id,ms FROM tasks WHERE project=? AND (? IS NULL OR ms<? OR (ms=? AND id>?)) ORDER BY ms DESC, id ASC LIMIT ?')
    .all(project,cursor?.ms??null,cursor?.ms??null,cursor?.ms??null,cursor?.id??null,limit)`,
    [
      [
        'order',
        `m.page(db(),'a',null,2)`,
        [
          { id: 'b', ms: 8 },
          { id: 'c', ms: 8 },
        ],
      ],
      [
        'ties',
        `m.page(db(),'a',{id:'b',ms:8},3)`,
        [
          { id: 'c', ms: 8 },
          { id: 'a', ms: 3 },
        ],
      ],
      ['missing-cursor', `m.page(db(),'a',{id:'x',ms:7},9)`, [{ id: 'a', ms: 3 }]],
      ['scope', `m.page(db(),"b'b",null,5)`, [{ id: 'e', ms: 1 }]],
      ['zero', `m.page(db(),'b',null,0)`, []],
    ],
  ),
  database(
    'usage-total',
    'summary(db,team,start,end) reports {calls,unknown,micros}. Count only that team in [start,end). Include calls with NULL cost and count them separately as unknown. micros is null whenever any included cost is unknown, otherwise the exact integer sum (zero for no rows).',
    'CREATE TABLE usage (team TEXT, ts INTEGER, cost INTEGER)',
    [
      ['a', 1, 7],
      ['a', 3, null],
      ['a', 4, 0],
      ['b', 2, 20],
      ['a', 0, 9],
    ],
    'summary(db,team,start,end)',
    'return {calls:0,unknown:0,micros:0}',
    `return db.prepare('SELECT count(*) calls, count(*)-count(cost) unknown, CASE WHEN count(*)=count(cost) THEN coalesce(sum(cost),0) END micros FROM usage WHERE team=? AND ts>=? AND ts<?').get(team,start,end)`,
    [
      ['window', `m.summary(db(),'a',0,3)`, { calls: 2, unknown: 0, micros: 16 }],
      ['unknown', `m.summary(db(),'a',1,5)`, { calls: 3, unknown: 1, micros: null }],
      ['empty', `m.summary(db(),'c',1,9)`, { calls: 0, unknown: 0, micros: 0 }],
      ['free', `m.summary(db(),'a',4,5)`, { calls: 1, unknown: 0, micros: 0 }],
    ],
  ),
  database(
    'finish-lease',
    'Make finish(db,id,owner,generation,now,artifact) a single conditional update that returns boolean. Only the matching owner and generation of a running row with until_ms strictly greater than now and cancelled=0 may set state to done and artifact to the supplied text. All other calls must leave the row untouched, including repeat calls.',
    'CREATE TABLE jobs (id TEXT PRIMARY KEY, owner TEXT, generation INTEGER, until_ms INTEGER, cancelled INTEGER, state TEXT, artifact TEXT)',
    [
      ['a', 'w', 4, 80, 0, 'running', null],
      ['b', 'w', 4, 90, 1, 'running', null],
      ['c', 'w', 4, 90, 0, 'queued', null],
    ],
    'finish(db,id,owner,generation,now,artifact)',
    `return !!db.prepare("UPDATE jobs SET state='done', artifact=? WHERE id=?").run(artifact,id).changes`,
    `return db.prepare("UPDATE jobs SET state='done', artifact=? WHERE id=? AND owner=? AND generation=? AND until_ms>? AND cancelled=0 AND state='running'").run(artifact,id,owner,generation,now).changes===1`,
    [
      ['expired', `m.finish(db(),'a','w',4,80,'x')`, false],
      [
        'fence',
        `[['a','p',4],['a','w',3],['b','w',4],['c','w',4],['z','w',4]].map(x=>m.finish(db(),...x,25,'y'))`,
        [false, false, false, false, false],
      ],
      [
        'once',
        `(()=>{const s=db(),f=t=>m.finish(s,'a','w',4,79,t);return [f("k'm"),f('other'),s.prepare("SELECT state,artifact FROM jobs WHERE id='a'").get()]})()`,
        [true, false, { state: 'done', artifact: "k'm" }],
      ],
      [
        'unchanged',
        `(()=>{const s=db();m.finish(s,'b','w',4,44,'bad');return s.prepare("SELECT state,artifact FROM jobs WHERE id='b'").get()})()`,
        { state: 'running', artifact: null },
      ],
    ],
  ),
  retry,
  database(
    'enqueue-once',
    'Create enqueue(db,team,key,body) with per-team idempotency. Prefer a single INSERT with conflict handling followed by a lookup as needed. New keys return {status:201,id} with the generated integer id. Replays with the same body return {status:200,id}. A different body on an existing key returns {status:409} and must not modify data. Ignore unrelated teams.',
    'CREATE TABLE deliveries (id INTEGER PRIMARY KEY, team TEXT, key TEXT, body TEXT, UNIQUE(team,key))',
    [
      [5, 't', 'k', 'init'],
      [8, 'y', 'r', 'init'],
    ],
    'enqueue(db,team,key,body)',
    `return {status:201,id:db.prepare("INSERT INTO deliveries(team,key,body) VALUES(?,?,?)").run(team,key,body).lastInsertRowid}`,
    `const info=db.prepare("INSERT INTO deliveries(team,key,body) VALUES(?,?,?) ON CONFLICT(team,key) DO NOTHING").run(team,key,body)
  if(info.changes) return {status:201,id:info.lastInsertRowid}
  const row=db.prepare('SELECT id,body FROM deliveries WHERE team=? AND key=?').get(team,key)
  return row.body===body?{status:200,id:row.id}:{status:409}`,
    [
      ['replay', `m.enqueue(db(),'t','k','init')`, { status: 200, id: 5 }],
      [
        'conflict',
        `(()=>{const s=db();return [m.enqueue(s,'t','k','changed'),s.prepare('SELECT body FROM deliveries WHERE id=5').get().body]})()`,
        [{ status: 409 }, 'init'],
      ],
      [
        'scope',
        `(()=>{const s=db(),save=()=>m.enqueue(s,'y','k',"a'b");return [save(),save(),s.prepare('SELECT count(*) n FROM deliveries').get().n]})()`,
        [{ status: 201, id: 9 }, { status: 200, id: 9 }, 3],
      ],
    ],
    true,
  ),
]
