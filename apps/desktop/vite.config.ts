import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { rendererPolicy } from './electron/renderer-entry'

export default defineConfig({
  base: './',
  plugins: [react(), {
    name: 'desktop-content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [{
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: rendererPolicy(false) },
      injectTo: 'head-prepend',
    }],
  }],
  server: {
    headers: { 'Content-Security-Policy': rendererPolicy(true) },
    host: '127.0.0.1',
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
})
