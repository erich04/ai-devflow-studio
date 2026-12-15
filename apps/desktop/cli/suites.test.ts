// @vitest-environment node
import { it, expect } from 'vitest'
import { eligibleNewTest, testSelection } from '../electron/harness/extra-tests'
import { suiteCommand } from './suites'
it('only constructs literal test commands for supported tracked suites', () => {
  const data = [
    'lib/component.ts',
    'one.test.mjs',
    'test_price.py',
    'test_order.py',
    'spec/value_spec.rb',
    'docs/h.md',
  ]
  expect(suiteCommand('python', data)).toBe('python3 -B -m unittest test_order.py test_price.py')
  expect(suiteCommand('node', data)).toBe('node --test one.test.mjs')
  const command = suiteCommand('ruby', data)
  expect(testSelection(command)).toEqual({ files: ['spec/value_spec.rb'], runner: 'ruby' })
  expect(testSelection(command + ' ../escape_test.rb')).toBeUndefined()
  expect(testSelection(command.replace('load file', 'require file'))).toBeUndefined()
  expect(testSelection('ruby --disable-gems -Ilib test_value.rb')).toBeUndefined()
  for (const x of [
    'one.test.tsx',
    '--inspect.test.js',
    '$(foo).test.js',
    'a;b.test.js',
    'one.test.mjs\n',
    'node_modules/lib/my.test.js',
    'one.test.MJS',
  ])
    expect(() => suiteCommand('node', [x])).toThrow()
  expect(() => suiteCommand('python', [...data, 'bad-name/test_bad.py'])).toThrow()
  expect(() => suiteCommand('python', [])).toThrow()
  expect(() => suiteCommand('go', data)).toThrow()
})

it.each(['minitest', 'ruby'])(
  'keeps the Minitest runtime outside %s test discovery and automatic additions',
  (language) => {
    const helper = 'vendor/minitest/lib/minitest/test_task.rb'
    const neighboring = 'vendor/minitest/library/test_task.rb'
    const project = 'test/test_task.rb'
    const command = suiteCommand(language, [helper, project, neighboring])
    expect(testSelection(command)?.files).toEqual([project, neighboring])
    expect(eligibleNewTest(command, helper)).toBe(false)
    expect(eligibleNewTest(command, 'test/added_test.rb')).toBe(true)
    expect(() => suiteCommand(language, [helper])).toThrow()
  },
)
