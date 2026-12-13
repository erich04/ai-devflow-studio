// @vitest-environment node
import { expect, it } from 'vitest'
import { createTestDocument } from './fixtures/dom-test-kit.ts'

function exercise(document: ReturnType<typeof createTestDocument>) {
  const button = document.createElement('button')
  const list = document.createElement('ul')
  const text = document.createElement('span')
  const first = document.createElement('li')
  first.dataset.id = '12'
  text.textContent = 'test'
  first.classList.add('active')
  button.setAttribute('aria-label', 'Mark done')
  let clicks = 0
  button.addEventListener('click', () => clicks++)
  button.dispatchEvent(new Event('click'))
  first.append(text, button)
  list.append(first)
  const before = [
    list.textContent,
    list.children.length,
    first.dataset.id,
    first.classList.contains('active'),
    button.getAttribute('aria-label'),
    clicks,
  ]
  list.textContent = ''
  const cleared = [list.textContent, list.children.length]
  list.append(first)
  return { before, cleared, after: [list.textContent, list.children.length] }
}

it('starts every render example from a fresh tree and replaces prior children on textContent assignment', () => {
  const expected = { before: ['test', 1, '12', true, 'Mark done', 1], cleared: ['', 0], after: ['test', 1] }
  expect(exercise(createTestDocument())).toEqual(expected)
  expect(exercise(createTestDocument())).toEqual(expected)
})

it.runIf(process.env.DEVFLOW_SERVICE_BROWSER === '1')(
  'matches the supported DOM operations in Chromium',
  async () => {
    const { chromium } = await import('@playwright/test')
    const browser = await chromium.launch({ chromiumSandbox: true, env: { PATH: process.env.PATH ?? '' } })
    try {
      const page = await browser.newPage({ offline: true })
      const actual = await page.evaluate('(' + exercise.toString() + ')(document)')
      expect(exercise(createTestDocument())).toEqual(actual)
    } finally {
      await browser.close()
    }
  },
  25000,
)
