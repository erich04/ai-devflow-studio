import { constants, lstatSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { open, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { codingDigest } from '../electron/coding-candidate-workspace'
import { assignment, assertAssignment, definitions, catalogueName, type Entry } from '../electron/harness/profiles'

type Kind = keyof Entry
export async function readExplicitFile(file: string) {
  const path = resolve(file)
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file without symlinks')
  const descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await descriptor.stat()
    if (!stat.isFile() || stat.size > 32768) throw new Error('Expected a short regular file')
    const buf = Buffer.alloc(32769)
    const { bytesRead } = await descriptor.read(buf)
    if (bytesRead !== stat.size) throw new Error('File changed during import')
    return new TextDecoder('utf8', { fatal: true }).decode(buf.subarray(0, bytesRead))
  } finally {
    await descriptor.close()
  }
}

// Deliberately a small text-only subset. No auto-discovery, YAML tags, hooks or includes.
export async function readSkill(file: string) {
  const lines = (await readExplicitFile(file)).replace(/\r\n/gu, '\n').split('\n')
  if (lines.shift() !== '---' || lines[2] !== '---') throw new Error('Expected name and description only')
  const fields = new Map<string, string>()
  for (const header of lines.splice(0, 2)) {
    const match = /^(name|description): +(.+)$/u.exec(header)
    if (!match || fields.has(match[1]!)) throw new Error('Invalid skill header')
    fields.set(match[1]!, match[2]!.trim())
  }
  return definitions.skill.parse({
    name: fields.get('name'),
    description: fields.get('description'),
    body: lines.slice(1).join('\n').trim(),
  })
}

export function privateDirectory(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const info = lstatSync(home)
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error('Use a private directory owned by the current user (0700)')
}

export function privateDatabase(
  home: string,
  name: string,
  access: 'open' | 'create' | 'existing' | 'read' = 'open',
) {
  privateDirectory(home)
  const path = join(home, name)
  if (access === 'create' || access === 'open') {
    const flags = constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK
    closeSync(openSync(path, access === 'create' ? flags | constants.O_EXCL : flags, 0o600))
  }
  const info = lstatSync(path)
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('Expected a private database')
  return new DatabaseSync(path, { allowExtension: false, timeout: 1000, readOnly: access === 'read' })
}

export function openLibrary(home: string) {
  const db = privateDatabase(home, 'catalog.sqlite')
  db.exec(
    'PRAGMA trusted_schema = OFF; CREATE TABLE IF NOT EXISTS entries(kind TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,name)) STRICT',
  )
  const transaction = <T>(callback: () => T) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function get<K extends Kind>(kind: K, name: string) {
    const row = db.prepare('SELECT body FROM entries WHERE kind=? AND name=?').get(kind, catalogueName.parse(name))
    if (typeof row?.body !== 'string') throw new Error('Missing ' + kind + ' ' + name)
    const value = definitions[kind].parse(JSON.parse(row.body)) as Entry[K]
    if (value.name !== name) throw new Error('Inconsistent catalogue')
    return { value, digest: codingDigest(row.body) }
  }
  function list(kind: Kind) {
    return db
      .prepare('SELECT name FROM entries WHERE kind=? ORDER BY name')
      .all(kind)
      .map((row) => {
        const name = String(row.name)
        return { name, digest: get(kind, name).digest }
      })
  }
  function resolveAgent(name: string) {
    const item = get('agent', name).value
    const profile = { ...item, skills: item.skills.map((s) => get('skill', s).value) }
    return assignment({ profile }).profile
  }
  function select(input: { agent?: string; squad?: string }) {
    if ((input.agent !== undefined) === (input.squad !== undefined)) throw new Error('Choose one agent or squad')
    const team = input.squad !== undefined ? get('squad', input.squad).value : undefined
    const value = assignment({
      profile: resolveAgent(team?.lead ?? input.agent!),
      ...(team && {
        squad: {
          name: team.name,
          members: team.members.map(({ agent, ...rest }) => ({ ...rest, profile: resolveAgent(agent) })),
        },
      }),
    })
    assertAssignment(value, 'lead')
    return value
  }
  function validateDependencies() {
    for (const item of list('agent')) resolveAgent(item.name)
    for (const item of list('squad')) select({ squad: item.name })
  }
  return {
    put(kind: Kind, body: unknown, expected?: string) {
      const value = definitions[kind].parse(body)
      return transaction(() => {
        if (expected !== undefined) {
          if (get(kind, value.name).digest !== expected) throw new Error('Stale digest')
        } else if (Number(db.prepare('SELECT count(*) AS n FROM entries').get()!.n) >= 256)
          throw new Error('Catalogue limit reached')
        db.prepare(
          expected === undefined
            ? 'INSERT INTO entries(body,kind,name) VALUES(?,?,?)'
            : 'UPDATE entries SET body=? WHERE kind=? AND name=?',
        ).run(JSON.stringify(value), kind, value.name)
        validateDependencies()
        return { name: value.name, digest: get(kind, value.name).digest }
      })
    },
    remove(kind: Kind, name: string, expected: string) {
      return transaction(() => {
        if (get(kind, name).digest !== expected) throw new Error('Stale digest')
        db.prepare('DELETE FROM entries WHERE kind=? AND name=?').run(kind, name)
        try {
          validateDependencies()
        } catch {
          throw new Error('Entry in use')
        }
        return { removed: name }
      })
    },
    list: (kind: Kind) => transaction(() => list(kind)),
    get,
    resolve: (input: Parameters<typeof select>[0]) => transaction(() => select(input)),
    close: () => db.close(),
  }
}
