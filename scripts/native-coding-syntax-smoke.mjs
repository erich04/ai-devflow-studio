import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'

// In the Agent fixture the first three tools are glob, read and plan.
// Two writes leave the same extra brace one line apart. A third write in
// another file should not hide the repeated failure. The user question
// keeps the panel inspectable across a real reload before the final repair.
const scratch = 'src/other.js'
export const writeScope = ['src/message.js', scratch]
export const finalRead = 10
export const correction = 'native-tool-11'
export const calls = 14

export function checkTurn(results, name, tools) {
  const offered = tools.map((tool) => tool.function.name)
  expect(offered).toContain(name)
  if (results.length === 6) {
    expect(results.at(-1).devflowRuntimeState.development.next).toBe('replan')
    expect(offered).not.toContain('write_file')
    expect(offered).not.toContain('apply_patch')
  }
}

export function edits(results, read) {
  const broken = '\n'.repeat(265) + '}\n'
  const write = (index, content) => [
    'write_file',
    { path: 'src/message.js', expectedHash: results[index]?.hash, content },
  ]
  return [
    write(1, broken),
    read,
    write(4, '// shifted\n' + broken),
    ['read_file', { path: 'src/message.js', startLine: 265, limit: 4 }],
    ['write_file', { path: scratch, expectedHash: '', content: '}\n' }],
  ]
}

export function cleanup(results) {
  return ['delete_file', { path: scratch, expectedHash: results[7]?.nextPatch?.hash }]
}

export async function inspect(page, view, output) {
  expect(view.revision).toBeUndefined()
  expect(view.development).toMatchObject({
    next: 'replan',
    syntax: {
      path: 'src/message.js',
      line: 267,
      column: 1,
      code: 1128,
      repeats: 2,
      pendingFiles: 2,
    },
  })
  const note = page.getByLabel('写入时的语法诊断')
  await expect(note).toContainText('src/message.js')
  await expect(note).toContainText('第 267 行第 1 列')
  await expect(note).toContainText('TS1128')
  await expect(note).toContainText('连续 2 次')
  await expect(note).toContainText('还有 2 个文件存在语法错误')
  const original = page.viewportSize()
  try {
    if (output) await mkdir(output, { recursive: true })
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await expect(note).toBeVisible()
      await expect.poll(() => note.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
      await note.evaluate((node) => node.scrollIntoView({ block: 'center' }))
      await expect
        .poll(() =>
          note.evaluate((node) => {
            const box = node.getBoundingClientRect()
            return [box.top + 8, box.bottom - 8].every((y) =>
              [box.left + 8, box.right - 8].every((x) => node.contains(document.elementFromPoint(x, y))),
            )
          }),
        )
        .toBe(true)
      if (output) await note.screenshot({ path: join(output, 'syntax-' + width + '.png') })
    }
  } finally {
    if (original) await page.setViewportSize(original)
  }
}
