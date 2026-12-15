import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// The bundled compiler and this ES-only standard library come from the same
// pinned development dependency. Never consult the candidate's node_modules.
export function es2022Library() {
  const root = dirname(createRequire(import.meta.url).resolve('typescript'))
  return readdirSync(root)
    .filter(
      (name) =>
        /^lib\.es(?:5|20(?:1[5-9]|2[0-2]))(?:\.[\w.-]+)?\.d\.ts$/u.test(name) && !name.endsWith('.full.d.ts'),
    )
    .sort()
    .map((name) => readFileSync(join(root, name), 'utf8'))
    .join('\n')
}
