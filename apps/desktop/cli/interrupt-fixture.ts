import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Interrupt just the isolated child at a SQLite boundary. No crash switches in production.
export async function interruptReservation(base: string, interruptAt: number, after: boolean) {
  const trap = join(base, 'crash.mjs')
  await writeFile(
    trap,
    `
          import { StatementSync } from 'node:sqlite'
          const save = StatementSync.prototype.run
          let calls = 0
          StatementSync.prototype.run = function (...args) {
            if (/^INSERT INTO attempts /i.test(this.sourceSQL) && ++calls === ${interruptAt}) {
              if (${after}) save.apply(this, args)
              process.kill(process.pid, 'SIGKILL')
            }
            return save.apply(this, args)
          }
        `,
  )
  return ['--import', trap]
}
