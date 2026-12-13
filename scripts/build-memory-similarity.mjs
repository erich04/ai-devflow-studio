import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// An optional build-time optimization. Runtime never invokes the compiler or reads a project executable.
if (process.platform === 'darwin') {
  const desktop = fileURLToPath(new URL('../apps/desktop/', import.meta.url))
  const output = path.join(desktop, 'dist-electron/native/memory-similarity')
  if (spawnSync('/usr/bin/xcode-select', ['-p']).status !== 0) {
    console.warn('Swift toolchain unavailable. Project memory will retain first-pass results.')
  } else {
    mkdirSync(path.dirname(output), { recursive: true })
    const result = spawnSync(
      '/usr/bin/xcrun',
      ['swiftc', '-O', path.join(desktop, 'electron/memory-similarity.swift'), '-o', output],
      { stdio: 'inherit' },
    )
    if (result.error || result.status !== 0) throw new Error('Could not build macOS memory similarity helper')
  }
}
