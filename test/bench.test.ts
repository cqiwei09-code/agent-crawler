import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCli } from '../src/app/cli.ts'

test('bench mode parses baseurl, key and the verbatim prompt', () => {
  const options = parseCli([
    '--baseurl', 'https://bench/model/v1',
    '--key', 'temp-key',
    'prompt', '求 19 与 23 的和，并把结果写入 answer.txt。',
  ])

  assert.deepEqual(options.bench, {
    baseURL: 'https://bench/model/v1',
    key: 'temp-key',
    prompt: '求 19 与 23 的和，并把结果写入 answer.txt。',
  })
  assert.equal(options.topic, undefined)
})

test('bench mode keeps attachment links in the prompt', () => {
  const options = parseCli([
    '--baseurl', 'u', '--key', 'k',
    'prompt', '核对金额。![附件 1](https://x/invoice.png) [附件 2](https://x/items.csv)',
  ])
  assert.match(options.bench?.prompt ?? '', /!\[附件 1\]\(https:\/\/x\/invoice\.png\)/)
})

test('bench mode requires both baseurl and key', () => {
  assert.throws(() => parseCli(['--baseurl', 'u', 'prompt', 'x']), /--key is required/)
  assert.throws(() => parseCli(['--key', 'k', 'prompt', 'x']), /--baseurl is required/)
})

test('bench mode requires the prompt subcommand', () => {
  assert.throws(() => parseCli(['--baseurl', 'u', '--key', 'k', 'ask', 'x']), /expects: --baseurl/)
})

test('bench mode rejects an empty prompt', () => {
  assert.throws(() => parseCli(['--baseurl', 'u', '--key', 'k', 'prompt', '  ']), /non-empty prompt/)
})

test('ordinary topic mode is unaffected', () => {
  const options = parseCli(['some', 'topic'])
  assert.equal(options.bench, undefined)
  assert.equal(options.topic, 'some topic')
})
