/** Only a small number of files may be open at once. A caller can immediately
 * tear down its private cache on failure, so settle other writes first. */
export async function forEachDependencyFile<T>(files: readonly T[], apply: (file: T) => Promise<void>) {
  let next = 0
  let failure: { reason: unknown } | undefined
  async function worker() {
    try {
      while (!failure && next < files.length) {
        const file = files[next++]!
        await apply(file)
      }
    } catch (reason) {
      failure ??= { reason }
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, 4) }, worker))
  if (failure) throw failure.reason
}
