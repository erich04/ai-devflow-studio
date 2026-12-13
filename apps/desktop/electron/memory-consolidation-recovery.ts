export type BankCounts = { failed: number; pending: number; active: number }
export type BankSnapshot = BankCounts & { revision: string }
export type BankPort = {
  inspect(): Promise<BankSnapshot>
  assertCurrent(revision: string): Promise<void>
  recover(): Promise<number>
  start(): Promise<string>
}
export type BankRecovery = { status: 'changed' | 'busy' | 'idle' | 'submitted' | 'unconfirmed'; reset: number }

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export async function resumeConsolidation(port: BankPort, expected: BankSnapshot): Promise<BankRecovery> {
  const snapshot = await port.inspect()
  if (
    typeof snapshot.revision !== 'string' ||
    snapshot.revision === '' ||
    snapshot.revision !== expected.revision ||
    !isCount(snapshot.failed) ||
    !isCount(snapshot.pending) ||
    !isCount(snapshot.active) ||
    snapshot.failed !== expected.failed ||
    snapshot.pending !== expected.pending ||
    snapshot.active !== expected.active
  ) {
    return { status: 'changed', reset: 0 }
  }
  if (snapshot.active > 0) return { status: 'busy', reset: 0 }
  if (snapshot.pending === 0 && snapshot.failed === 0) return { status: 'idle', reset: 0 }

  let reset = 0
  if (snapshot.failed > 0) {
    await port.assertCurrent(expected.revision)
    let recovered: number
    try {
      recovered = await port.recover()
    } catch {
      return { status: 'unconfirmed', reset: 0 }
    }
    if (!isCount(recovered)) return { status: 'unconfirmed', reset: 0 }
    if (recovered !== snapshot.failed) return { status: 'changed', reset: recovered }
    reset = recovered
  }

  await port.assertCurrent(expected.revision)
  let id: string
  try {
    id = await port.start()
  } catch {
    return { status: 'unconfirmed', reset }
  }
  if (typeof id !== 'string' || id.trim() === '') return { status: 'unconfirmed', reset }
  return { status: 'submitted', reset }
}
