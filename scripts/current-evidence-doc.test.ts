// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'

// Historical reports may refer to checkouts and commands since retired.
// Only enforce local pointers in the live reading and reproduction paths.
const pages = [
  'README.md',
  'CONTEXT.md',
  'docs/roadmap.md',
  'docs/evaluation/README.md',
  'docs/product/product-definition.md',
  'docs/validation/README.md',
  'docs/product/project-introduction.zh-CN.md',
  'docs/engineering/automatic-memory.md',
  'docs/engineering/project-memory.md',
  'docs/engineering/testing-strategy.md',
  'docs/guides/native-coding-harness-v3.md',
  'docs/guides/devflow-task-lifecycle.zh-CN.md',
  'docs/guides/devflow-worker-operations.zh-CN.md',
  'docs/guides/devflow-tested-delivery.md',
]

it.each(pages)('keeps the source and reproduction links in %s usable offline', (page) => {
  const markdown = readFileSync(page, 'utf8')
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts
  const missing = new Set<string>()
  for (const [, href] of markdown.matchAll(/\]\(([^)\s]+)\)/gu)) {
    if (!href || /^(?:#|[a-z]+:)/iu.test(href)) continue
    const file = decodeURIComponent(href.split('#')[0]!)
    if (!existsSync(resolve(dirname(page), file))) missing.add(href)
  }
  for (const [, command] of markdown.matchAll(/corepack pnpm (?:run )?([a-z][a-z0-9-]*:[a-z0-9:-]+)/gu)) {
    if (command && !Object.hasOwn(scripts, command)) missing.add(command)
  }
  expect([...missing]).toEqual([])
})
