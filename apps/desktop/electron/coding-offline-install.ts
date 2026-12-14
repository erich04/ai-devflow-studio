// Only the trusted host can supply this callback. A command, prompt or
// checked-in project cannot select a host cache or a cache source directory.
export type StageOfflinePackages = (cwd: string, signal?: AbortSignal) => Promise<void>
export const packageStore = '.cache/devflow-pnpm-store'
export const frozenPnpmInstall = 'corepack pnpm install --frozen-lockfile'
export const isolatedPnpmInstall = `${frozenPnpmInstall} --store-dir ${packageStore} --verify-store-integrity`

export function runsIsolatedInstall(command: { executable: string; args: string[] }) {
  return (
    command.executable === '/bin/sh' &&
    command.args.length === 2 &&
    command.args[0] === '-c' &&
    command.args[1] === isolatedPnpmInstall
  )
}
