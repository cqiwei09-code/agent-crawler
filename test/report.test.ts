import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCli } from '../src/app/cli.ts'
import {
  RunLedger,
  buildTopicPrompt,
  renderRunAppendix,
  resolveDateRange,
} from '../src/app/report.ts'

test('CLI parses and validates --from and --to date options', () => {
  const ok = parseCli(['AI Agent', '--from', '2025-01-01', '--to', '2025-12-31'])
  assert.equal(ok.topic, 'AI Agent')
  assert.equal(ok.from, '2025-01-01')
  assert.equal(ok.to, '2025-12-31')

  assert.throws(() => parseCli(['AI', '--from', '2025/01/01']), /YYYY-MM-DD/)
  assert.throws(() => parseCli(['AI', '--from', '2025-02-30']), /valid calendar date/)
  assert.throws(
    () => parseCli(['AI', '--from', '2026-05-01', '--to', '2026-01-01']),
    /must be on or before/,
  )
})

test('resolveDateRange defaults to the last 12 months when omitted', () => {
  const fixedNow = new Date('2026-12-10T08:00:00Z')
  const def = resolveDateRange(undefined, undefined, fixedNow)
  assert.deepEqual(def, { from: '2025-12-10', to: '2026-12-10', defaulted: true })

  const custom = resolveDateRange('2026-01-01', '2026-06-30', fixedNow)
  assert.deepEqual(custom, { from: '2026-01-01', to: '2026-06-30', defaulted: false })

  const prompt = buildTopicPrompt('AI Agent 融资', def)
  assert.match(prompt, /2025-12-10 至 2026-12-10/)
})

test('RunLedger records fetched sources, failed URLs, and usage and renders Markdown appendix', () => {
  const ledger = new RunLedger()
  ledger.recordUsage({ inputTokens: 1000, outputTokens: 200, totalTokens: 1700, cacheReadTokens: 500 })

  // 1. Successful web_fetch with Published metadata
  ledger.recordToolCall('web_fetch', JSON.stringify({ url: 'https://example.org/news/1' }), 'c1')
  ledger.recordToolResult(
    'web_fetch',
    'URL: https://example.org/news/1\nTitle: Official Release | Demo\n\nPublished: 2026-08-26\n\nBody text.',
    'c1',
  )

  // 2. Blocked web_fetch (403 anti-bot)
  ledger.recordToolCall('web_fetch', JSON.stringify({ url: 'https://blocked.example/post' }), 'c2')
  ledger.recordToolResult(
    'web_fetch',
    'Tool error: HTTP 403 Forbidden (anti-bot/JavaScript challenge page)',
    'c2',
  )

  // 3. Batch web_fetch_many with one success and one error
  ledger.recordToolCall('web_fetch_many', JSON.stringify({ urls: ['https://a.example', 'https://b.example'] }), 'c3')
  ledger.recordToolResult(
    'web_fetch_many',
    [
      'URL: https://a.example/page\nTitle: Batch Page\n\nSome content.',
      'URL: https://b.example/paywall\nERROR: HTTP 401 Unauthorized',
    ].join('\n\n---\n\n'),
    'c3',
  )

  const range = { from: '2025-12-10', to: '2026-12-10', defaulted: true }
  const summary = ledger.summary('测试主题', range)
  const sources = ledger.sources()
  const failures = ledger.failures()

  assert.equal(summary.sourcesCount, 2)
  assert.equal(summary.failuresCount, 2)
  assert.equal(summary.totalTokens, 1700)
  assert.equal(sources[0]?.id, 'S1')
  assert.equal(sources[0]?.published, '2026-08-26')
  assert.equal(sources[1]?.id, 'S2')
  assert.equal(sources[1]?.published, 'unknown')
  assert.equal(failures[0]?.url, 'https://blocked.example/post')
  assert.equal(failures[1]?.url, 'https://b.example/paywall')

  const appendix = renderRunAppendix(summary, sources, failures)
  assert.match(appendix, /## 运行摘要/)
  assert.match(appendix, /成功抓取 2 个来源，失败\/不可访问 2 个来源/)
  assert.match(appendix, /缓存命中 33%/)
  assert.match(appendix, /\| S1 \| Official Release \\\| Demo \| 2026-08-26 \|/)
  assert.match(appendix, /\| https:\/\/blocked\.example\/post \| HTTP 403 Forbidden/)
})
