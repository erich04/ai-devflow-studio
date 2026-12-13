export function createIsolatedNextBuild(webDir: string): Promise<{
  directory: string
  env: { DEVFLOW_NEXT_DIST_DIR: string; DEVFLOW_E2E_NEXT_DIST_DIR: string }
  close(): Promise<void>
}>
