import { builtinModules } from 'node:module'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  define: { __filename: 'import.meta.filename', __dirname: 'import.meta.dirname' },
  plugins: [
    {
      name: 'devflow-cli-assets',
      generateBundle() {
        const asset = (fileName: string, source: string) =>
          this.emitFile({ type: 'asset', fileName, source: readFileSync(new URL(source, import.meta.url)) })
        for (const file of ['deepseek-v4.bpe.br', 'deepseek-v4.LICENSE.txt'])
          asset('tokenizers/' + file, './electron/tokenizers/' + file)
        for (const file of ['LICENSE', 'package.json', 'dist/sql-wasm.js', 'dist/sql-wasm.wasm'])
          asset('node_modules/sql.js/' + file, './node_modules/sql.js/' + file)
        asset('README.md', './cli/README.md')
        asset('licenses/zod.txt', './node_modules/zod/LICENSE')
        asset('licenses/typescript.txt', '../../node_modules/typescript/LICENSE.txt')
      },
      writeBundle(output, bundle) {
        const directory = output.dir
        if (!directory || !Object.hasOwn(bundle, 'devflow.mjs')) throw Error('Incomplete CLI bundle')
        chmodSync(join(directory, 'devflow.mjs'), 0o755)
        // Cover the files as written by Rollup, including the shebang and WASM bytes.
        const lines = Object.keys(bundle)
          .sort()
          .map((path) => {
            const hash = createHash('sha256')
              .update(readFileSync(join(directory, path)))
              .digest('hex')
            return hash + '  ' + path
          })
        writeFileSync(join(directory, 'SHA256SUMS'), lines.join('\n') + '\n')
      },
    },
  ],
  build: {
    target: 'node24',
    outDir: 'dist-cli',
    emptyOutDir: true,
    minify: false,
    lib: { entry: 'cli/main.ts', formats: ['es'] },
    rollupOptions: {
      external: ['sql.js', ...builtinModules.flatMap((m) => [m, 'node:' + m])],
      output: { entryFileNames: 'devflow.mjs', inlineDynamicImports: true, banner: '#!/usr/bin/env node' },
    },
  },
})
