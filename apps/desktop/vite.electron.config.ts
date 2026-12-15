import { readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { defineConfig } from 'vite'
import { es2022Library } from './electron/harness/typescript-library'

const nodeExternals = builtinModules.flatMap((name) => [name, `node:${name}`])

export default defineConfig({
  // Bundled CommonJS dependencies (TypeScript's language service) still consult
  // these globals. Electron's Node 24 main entry is ESM, including in packages.
  define: { __filename: 'import.meta.filename', __dirname: 'import.meta.dirname' },
  plugins: [{
    name: 'desktop-runtime-assets',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'typescript-es2022.d.ts', source: es2022Library() })
      this.emitFile({ type: 'asset', fileName: 'typescript.LICENSE.txt',
        source: readFileSync(new URL('../../node_modules/typescript/LICENSE.txt', import.meta.url)) })
      for (const file of ['deepseek-v4.bpe.br', 'deepseek-v4.LICENSE.txt']) {
        this.emitFile({ type: 'asset', fileName: 'tokenizers/' + file,
          source: readFileSync(new URL('./electron/tokenizers/' + file, import.meta.url)) })
      }
      this.emitFile({ type: 'asset', fileName: 'opencode-document-schema.LICENSE.txt',
        source: readFileSync(new URL('./node_modules/zod/LICENSE', import.meta.url)) })
    },
  }],
  build: {
    outDir: 'dist-electron',
    emptyOutDir: true,
    lib: {
      entry: {
        main: 'electron/main.ts',
        'type-preview-worker': 'electron/harness/type-preview-worker.ts',
        'opencode-document-schema': 'electron/opencode-document-schema.js',
        'local-mcp-fixture-server': 'electron/local-mcp-fixture-server.ts',
      },
      formats: ['es'],
    },
    rollupOptions: {
      external: ['electron', 'sql.js', ...nodeExternals],
      output: {
        entryFileNames: entry => entry.name === 'type-preview-worker' ? '[name].mjs' : '[name].js',
      },
    },
  },
})
