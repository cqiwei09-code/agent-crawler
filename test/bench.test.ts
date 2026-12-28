import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../src/core/agent/index.ts'
import { AgentLoop, projectMessagesAtCheckpoints, projectMessagesForLlm } from '../src/core/agent-loop/index.ts'
import {
  LlmService,
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../src/core/llm/index.ts'
import type { LlmRequest } from '../src/core/llm/runtime.ts'
import { SessionStore } from '../src/core/session/index.ts'
import { SystemPrompt } from '../src/core/system-prompt/index.ts'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import { AttachmentId } from '../src/plugins/attachment/index.ts'
import { LocalAttachmentStore } from '../src/plugins/attachment/store.ts'
import { FallbackFetchBackend } from '../src/plugins/web-fetch/fallback.ts'
import { focusContent } from '../src/plugins/web-fetch/tool.ts'
import { WebSearchService } from '../src/plugins/websearch/service.ts'
import * as readImageTool from '../src/tools/read-image.ts'
import { adaptBenchPreset, inferBenchModel, makeScrubber, runBench, type TraceLine } from '../src/app/bench.ts'
import { preparePrompt } from '../src/app/bench-attachments.ts'
import { parseCli } from '../src/app/cli.ts'
import { BENCH_PRESET_FILE, loadPresetFile } from '../src/app/preset-loader.ts'

/** A valid 1x1 PNG image. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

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

test('inferBenchModel decodes model id from runner key and ignores plain keys', () => {
  const payload = Buffer.from('model:run_abc:ws-1:194:1796869203:deepseek-v4.1-flash').toString('base64url')
  assert.equal(inferBenchModel(`${payload}.signature`), 'deepseek-v4.1-flash')
  // Newer runners prefix the token with `pf_` and use a `preflight:` kind.
  const pfPayload = Buffer.from('preflight:LFLIFFAQALM6XKQWSNAQWFWBHM:image-001:363:1797326417:deepseek-v4.1-flash').toString('base64url')
  assert.equal(inferBenchModel(`pf_${pfPayload}.signature`), 'deepseek-v4.1-flash')
  assert.equal(inferBenchModel('sk-plain-api-key'), undefined)
})

test('adaptBenchPreset enables keyed backends when keys exist and falls back to http when empty', async () => {
  const raw = await loadPresetFile(BENCH_PRESET_FILE)

  const zeroKey = adaptBenchPreset(raw, {})
  const searchInZero = zeroKey.plugins.find((p) => p.name === 'tool-web-search')
  const fetchSvcInZero = zeroKey.plugins.find((p) => p.name === 'web-fetch-service')
  assert.equal(searchInZero?.disabled, true)
  assert.deepEqual(fetchSvcInZero?.config, { provider: 'http', fallbacks: [] })

  const fullKey = adaptBenchPreset(raw, {
    DEEPSEEK_API_KEY: 'ds-test',
    TAVILY_API_KEY: 'tvly-test',
    SERPER_API_KEY: 'serp-test',
    FIRECRAWL_API_KEY: 'fc-test',
  })
  const searchInFull = fullKey.plugins.find((p) => p.name === 'tool-web-search')
  const fetchSvcInFull = fullKey.plugins.find((p) => p.name === 'web-fetch-service')
  const httpInFull = fullKey.plugins.find((p) => p.name === 'web-fetch-http')
  assert.equal(searchInFull?.disabled, undefined)
  // Pure cloud-API fallback chain under bench: firecrawl leads and tavily/serper/deepseek
  // back it up on 429 rate limits, while host-direct http stays disabled.
  assert.deepEqual(fetchSvcInFull?.config, {
    provider: 'firecrawl',
    fallbacks: ['tavily', 'serper', 'deepseek'],
  })
  assert.equal(httpInFull?.disabled, true)

  const noFirecrawl = adaptBenchPreset(raw, {
    TAVILY_API_KEY: 'tvly-test',
  })
  const fetchSvcNoFc = noFirecrawl.plugins.find((p) => p.name === 'web-fetch-service')
  const httpInNoFc = noFirecrawl.plugins.find((p) => p.name === 'web-fetch-http')
  assert.deepEqual(fetchSvcNoFc?.config, {
    provider: 'tavily',
    fallbacks: [],
  })
  assert.equal(httpInNoFc?.disabled, true)
})

test('preparePrompt detects extensionless image assets, saves CSV assets, keeps web URLs, and scrubs tickets', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'bench-prep-'))
  const ctx = new Context()
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/assets/run/ws/0')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(PNG_BYTES)
      return
    }
    if (req.url?.startsWith('/assets/run/ws/1')) {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' })
      res.end('item,price\napple,10\n')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`

  try {
    await ctx.plugin(LocalAttachmentStore, { root: join(workdir, 'attachments') })
    const rawPrompt = [
      '请核对索引图与清单，并参考 [官网说明](https://example.org/guide)。',
      `![附件 1](${base}/assets/run/ws/0?ticket=secret_ticket_1)`,
      `[附件 2](${base}/assets/run/ws/1?ticket=secret_ticket_2)`,
      `![附件 3](${base}/assets/run/ws/2?ticket=secret_ticket_3)`,
    ].join('\n')

    const prepared = await preparePrompt(rawPrompt, ctx.attachments, workdir)
    assert.equal(prepared.images.length, 1)
    assert.equal(prepared.images[0]?.mediaType, 'image/png')
    assert.equal(prepared.files.length, 1)
    assert.equal(prepared.files[0], 'attachment-2-1.csv')

    const savedCsv = await readFile(join(workdir, 'attachment-2-1.csv'), 'utf8')
    assert.equal(savedCsv, 'item,price\napple,10\n')

    // Normal web URLs stay intact; signed tickets are completely scrubbed.
    assert.match(prepared.prompt, /https:\/\/example\.org\/guide/)
    assert.doesNotMatch(prepared.prompt, /secret_ticket/)
  } finally {
    server.close()
    await ctx.fiber.dispose()
    await rm(workdir, { recursive: true, force: true })
  }
})

test('read_image tool supports extensionless image URLs via byte inspection', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'bench-read-img-'))
  const ctx = new Context()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(PNG_BYTES)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LocalAttachmentStore, { root: join(workdir, 'attachments') })
    await ctx.plugin(readImageTool, { root: workdir })

    const output = await ctx.tools.execute('read_image', JSON.stringify({
      path: `http://127.0.0.1:${port}/assets/0`,
    }))
    assert.ok(Array.isArray(output))
    assert.equal(output[1]?.type, 'image')
  } finally {
    server.close()
    await ctx.fiber.dispose()
    await rm(workdir, { recursive: true, force: true })
  }
})

test('read_image resolves bare attachment references to the attached image', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'bench-read-attached-'))
  const ctx = new Context()

  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LocalAttachmentStore, { root: join(workdir, 'attachments') })
    await ctx.plugin(readImageTool, { root: workdir })

    const ref = await ctx.attachments.saveImageValidated({
      data: new Uint8Array(PNG_BYTES),
      mediaType: 'image/png',
      name: 'attachment-1',
    })

    const release = readImageTool.registerAttachedImages([ref])
    try {
      // Indexed and bare forms must both resolve to the attached image: models
      // pass a bare `attachment` whenever the prompt carries a single image.
      for (const path of ['附件 1', '附件', 'attachment', 'attachment 1', 'image 1', '图片']) {
        const output = await ctx.tools.execute('read_image', JSON.stringify({ path }))
        assert.ok(Array.isArray(output), `expected an image block for ${path}`)
        assert.equal(output[1]?.type, 'image', `expected an image block for ${path}`)
      }
    } finally {
      release()
    }

    // After release the same reference must fall back to local-path resolution.
    await assert.rejects(() => ctx.tools.execute('read_image', JSON.stringify({ path: 'attachment' })))
  } finally {
    await ctx.fiber.dispose()
    await rm(workdir, { recursive: true, force: true })
  }
})

test('runBench writes valid trace.jsonl when multiple tools finish out of order in parallel', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'bench-trace-'))
  const ctx = new Context()

  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LocalAttachmentStore, { root: join(workdir, 'attachments') })
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-v1' })

    ctx.tools.register({
      name: 'echo_delay',
      description: 'Echo text after a delay.',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string' }, ms: { type: 'integer' } },
        required: ['label', 'ms'],
      },
      async execute(raw) {
        const { label, ms } = raw as { label: string; ms: number }
        await new Promise((resolve) => setTimeout(resolve, ms))
        return `result:${label}`
      },
    })

    let turnCount = 0
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(_req: LlmRequest) {
        turnCount++
        if (turnCount === 1) {
          return {
            finishReason: { kind: 'tool-calls' },
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            content: [
              {
                type: 'tool-call',
                id: ToolCallId('call-slow'),
                name: 'echo_delay',
                arguments: JSON.stringify({ label: 'first', ms: 40 }),
              },
              {
                type: 'tool-call',
                id: ToolCallId('call-fast'),
                name: 'echo_delay',
                arguments: JSON.stringify({ label: 'second', ms: 5 }),
              },
            ],
          }
        }
        return {
          finishReason: { kind: 'stop' },
          usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
          content: [{ type: 'text', text: 'final answer 42' }],
        }
      },
    })

    const historyFile = join(workdir, 'history.jsonl')
    const code = await runBench(
      ctx.agent,
      { baseURL: 'http://mock', key: 'k', prompt: 'test parallel tools' },
      workdir,
      ctx.attachments,
      historyFile,
    )
    assert.equal(code, 0)

    const rawTrace = await readFile(join(workdir, 'trace.jsonl'), 'utf8')
    const lines = rawTrace.trim().split('\n').map((line) => JSON.parse(line) as TraceLine)

    lines.forEach((record, index) => {
      assert.equal(record.seq, index)
      assert.ok(record.turn >= 1)
      if (record.role === 'tool') {
        assert.equal(typeof record.name, 'string')
        assert.equal(typeof record.arguments, 'object')
        assert.equal(typeof record.result, 'string')
        assert.notEqual(record.result, '')
        assert.ok((record.end_time ?? 0) >= record.time)
      } else {
        assert.equal(typeof record.content, 'string')
      }
    })

    const toolRecords = lines.filter((r) => r.role === 'tool')
    assert.equal(toolRecords.length, 2)
    assert.equal(toolRecords[0]?.result, 'result:first')
    assert.equal(toolRecords[1]?.result, 'result:second')

    const history = JSON.parse((await readFile(historyFile, 'utf8')).trim()) as {
      usage: { totalTokens: number }
      toolCalls: number
    }
    assert.equal(history.usage.totalTokens, 370)
    assert.equal(history.toolCalls, 2)
  } finally {
    await ctx.fiber.dispose()
    await rm(workdir, { recursive: true, force: true })
  }
})

test('AgentLoop synthesizes a final tool-free answer when synthesizeOnLimit is enabled', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-v1' })

    ctx.tools.register({
      name: 'noop',
      description: 'No-op tool',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return 'some clue'
      },
    })

    const seenToolChoices: Array<string | undefined> = []
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(req: LlmRequest) {
        seenToolChoices.push(req.toolChoice)
        if (req.toolChoice === 'none') {
          return {
            finishReason: { kind: 'stop' },
            content: [{ type: 'text', text: 'synthesized answer from clues' }],
          }
        }
        return {
          finishReason: { kind: 'tool-calls' },
          content: [{
            type: 'tool-call',
            id: ToolCallId(`call-${seenToolChoices.length}`),
            name: 'noop',
            arguments: '{}',
          }],
        }
      },
    })

    const answer = await ctx.agent.run('deep task', {
      maxRounds: 2,
      synthesizeOnLimit: true,
    })
    assert.equal(answer, 'synthesized answer from clues')
    assert.equal(seenToolChoices.at(-1), 'none')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('projectMessagesForLlm folds stale tool outputs and drops initial images from round 3 onward', () => {
  const imageRef = {
    attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
    mediaType: 'image/png' as const,
    bytes: 100,
    width: 10,
    height: 10,
  }
  const longText = 'X'.repeat(2_000)
  const messages = [
    createUserMessage({
      content: [
        { type: 'text', text: '看图找信息' },
        { type: 'image', attachment: imageRef },
      ],
      source: { kind: 'user' },
    }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'web_fetch', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({ callId: ToolCallId('c1'), content: [{ type: 'text', text: longText }] }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'web_fetch', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({ callId: ToolCallId('c2'), content: [{ type: 'text', text: longText }] }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c3'), name: 'web_fetch', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({ callId: ToolCallId('c3'), content: [{ type: 'text', text: longText }] }),
  ]

  // Round 2 still keeps the initial image.
  const r2 = projectMessagesForLlm(messages, 2)
  assert.equal(r2[0]?.content.some((b) => b.type === 'image'), true)

  // Round 3 drops the initial image, folds rounds 1 & 2 long tool results, and keeps latest round (3) intact.
  const r3 = projectMessagesForLlm(messages, 3)
  assert.equal(r3[0]?.content.some((b) => b.type === 'image'), false)
  const t1 = r3[2]?.content[0]
  const t2 = r3[4]?.content[0]
  const t3 = r3[6]?.content[0]
  assert.ok(t1?.type === 'text' && t1.text.includes('历史工具输出已折叠') && t1.text.length < 500)
  assert.ok(t2?.type === 'text' && t2.text.includes('历史工具输出已折叠') && t2.text.length < 500)
  assert.ok(t3?.type === 'text' && t3.text.length === 2_000)
})

test('projectMessagesForLlm folds JSON tool output by keeping scalar fields instead of slicing', () => {
  const longUrl = `https://picx.zhimg.com/${'a'.repeat(200)}.jpg`
  const payload = {
    id: 'eb67c87bde5ed3b991f942e7d4b81838',
    url_token: 'MarryMea',
    name: '赵泠',
    avatar_url: longUrl,
    avatar_url_template: longUrl,
    headline: '要为真理而斗争',
    answer_count: 21533,
    articles_count: 681,
  }
  const toolText = `URL: https://www.zhihu.com/api/v4/members/eb67c87bde5ed3b991f942e7d4b81838?include=answer_count\nTitle: (untitled)\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``
  const messages = [
    createUserMessage({ content: [{ type: 'text', text: '查回答数' }], source: { kind: 'user' } }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'web_fetch', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({ callId: ToolCallId('c1'), content: [{ type: 'text', text: toolText }] }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'web_search', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({ callId: ToolCallId('c2'), content: [{ type: 'text', text: 'later' }] }),
  ]

  const projected = projectMessagesForLlm(messages, 5)
  const folded = projected[2]?.content[0]
  assert.ok(folded?.type === 'text')
  assert.ok(folded.text.includes('历史工具输出已折叠'))
  assert.ok(folded.text.includes('"answer_count":21533'))
  assert.ok(folded.text.includes('MarryMea'))
  assert.ok(!folded.text.includes(longUrl))
})

test('focusContent extracts relevant context windows around keywords', () => {
  const page = [
    'Navigation Menu Item 1',
    'Navigation Menu Item 2',
    ...Array.from({ length: 20 }, (_, i) => `Unrelated filler paragraph ${i}`),
    'Section: Landing Details',
    'The OSIRIS-REx capsule touched down at 8:52 a.m. MDT on Sept. 24, 2023.',
    'Location: Utah Test and Training Range.',
    ...Array.from({ length: 20 }, (_, i) => `Footer link ${i}`),
  ].join('\n')

  const focused = focusContent(page, 'MDT Utah')
  assert.ok(focused.matches >= 2)
  assert.match(focused.text, /8:52 a\.m\. MDT/)
  assert.match(focused.text, /Utah Test and Training Range/)
  assert.ok(focused.text.length < page.length)
})

test('LocalAttachmentStore honors custom normalization policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bench-norm-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LocalAttachmentStore, {
      root,
      normalization: { maxPixels: 1_280_000, maxDimension: 1_440, maxBytes: 1_048_576 },
    })
    assert.equal(ctx.attachments.normalization.maxPixels, 1_280_000)
    assert.equal(ctx.attachments.normalization.maxDimension, 1_440)
    assert.equal(ctx.attachments.normalization.maxBytes, 1_048_576)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('FallbackFetchBackend stops immediately on a valid compact JSON payload', async () => {
  let secondCalled = false
  const fallback = new FallbackFetchBackend([
    {
      name: 'first',
      async fetch() {
        return { url: 'https://api.example/user', title: '', content: '{"answer_count":21477,"name":"demo"}' }
      },
    },
    {
      name: 'second',
      async fetch() {
        secondCalled = true
        return { url: 'https://api.example/user', title: '', content: 'X'.repeat(1_000) }
      },
    },
  ])

  const result = await fallback.fetch({ url: 'https://api.example/user' })
  assert.equal(secondCalled, false)
  assert.match(result.content, /21477/)
})

test('WebSearchService respects configured provider priority in cascade mode', async () => {
  const ctx = new Context()
  const order: string[] = []
  try {
    await ctx.plugin(WebSearchService, { provider: 'tavily', fallback: 'deepseek', strategy: 'cascade' })
    const makeResults = (provider: string) => Array.from({ length: 6 }, (_, i) => ({
      title: `${provider} result ${i}`,
      url: `https://site${i}.example/p`,
      snippet: 'A'.repeat(200),
      summary: 'A'.repeat(200),
    }))
    ctx.webSearch.register({
      name: 'tavily',
      async search() {
        order.push('tavily')
        return makeResults('tavily')
      },
    })
    ctx.webSearch.register({
      name: 'deepseek',
      async search() {
        order.push('deepseek')
        return makeResults('deepseek')
      },
    })

    await ctx.webSearch.search({ query: '知乎 赵泠 回答数' })
    assert.equal(order[0], 'tavily')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop deduplicates identical read-only tool calls and trips circuit breaker on blocked hosts', async () => {
  const ctx = new Context()
  let searchExecutions = 0
  let fetchExecutions = 0
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-v1' })

    ctx.tools.register({
      name: 'web_search',
      description: 'search',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      async execute() {
        searchExecutions++
        return 'search hit'
      },
    })
    ctx.tools.register({
      name: 'web_fetch',
      description: 'fetch',
      parameters: { type: 'object', properties: { url: { type: 'string' } } },
      async execute() {
        fetchExecutions++
        throw new Error('HTTP 403 Forbidden (anti-bot)')
      },
    })

    let round = 0
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete() {
        round++
        if (round === 1) {
          return {
            finishReason: { kind: 'tool-calls' },
            content: [{ type: 'tool-call', id: ToolCallId('s1'), name: 'web_search', arguments: '{"query":"same"}' }],
          }
        }
        if (round === 2) {
          return {
            finishReason: { kind: 'tool-calls' },
            content: [
              { type: 'tool-call', id: ToolCallId('s2'), name: 'web_search', arguments: '{"query":"same"}' },
              { type: 'tool-call', id: ToolCallId('f1'), name: 'web_fetch', arguments: '{"url":"https://blocked.example/1"}' },
              { type: 'tool-call', id: ToolCallId('f2'), name: 'web_fetch', arguments: '{"url":"https://blocked.example/2"}' },
            ],
          }
        }
        if (round === 3) {
          return {
            finishReason: { kind: 'tool-calls' },
            content: [{ type: 'tool-call', id: ToolCallId('f3'), name: 'web_fetch', arguments: '{"url":"https://blocked.example/3"}' }],
          }
        }
        return {
          finishReason: { kind: 'stop' },
          content: [{ type: 'text', text: 'done' }],
        }
      },
    })

    const answer = await ctx.agent.run('test guards')
    assert.equal(answer, 'done')
    assert.equal(searchExecutions, 1)
    assert.equal(fetchExecutions, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch reuses cached page across different focus queries without re-fetching', async () => {
  const ctx = new Context()
  let fetchCount = 0
  try {
    await ctx.plugin(ToolRegistry)
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        fetchCount++
        return {
          url: req.url,
          title: 'Mock Article',
          content: 'Intro line\nAlpha fact: 2024\nMiddle line\nBeta fact: UIUC\nEnd line',
          provider: 'mock',
        }
      },
    })
    const webFetchTool = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(webFetchTool)

    const out1 = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/post', focus: 'Alpha' }))
    const out2 = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/post', focus: 'Beta' }))
    assert.equal(fetchCount, 1)
    assert.match(String(out1), /Alpha fact: 2024/)
    assert.match(String(out2), /Beta fact: UIUC/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop treats read_image and distinct paginated web_fetch URLs as progress without false stall', async () => {
  const ctx = new Context()
  const seenToolOutputs: string[] = []
  let callIndex = 0
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)

    const fakeRef = {
      attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
      mediaType: 'image/png' as const,
    }
    ctx.tools.register({
      name: 'read_image',
      description: 'mock read_image',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      async execute() {
        return [
          { type: 'text', text: 'Image: mock.png (100x100)' },
          { type: 'image', attachment: fakeRef },
        ]
      },
    })
    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock web_fetch',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      async execute(args) {
        const { url } = args as { url: string }
        return `URL: ${url}\nTitle: Page\n${'Notice item 2024-09-01 '.repeat(10)}`
      },
    })

    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(request) {
        for (const m of request.messages) {
          if (m.role === 'tool') {
            for (const b of m.content) if (b.type === 'text') seenToolOutputs.push(b.text)
          }
        }
        callIndex++
        if (callIndex === 1) {
          return { finishReason: { kind: 'tool-calls' }, content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'read_image', arguments: '{"path":"a.png"}' }] }
        }
        if (callIndex === 2) {
          return { finishReason: { kind: 'tool-calls' }, content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'web_fetch', arguments: '{"url":"https://example.edu.cn/list1.htm"}' }] }
        }
        if (callIndex === 3) {
          return { finishReason: { kind: 'tool-calls' }, content: [{ type: 'tool-call', id: ToolCallId('c3'), name: 'web_fetch', arguments: '{"url":"https://example.edu.cn/list2.htm"}' }] }
        }
        if (callIndex === 4) {
          return { finishReason: { kind: 'tool-calls' }, content: [{ type: 'tool-call', id: ToolCallId('c4'), name: 'web_fetch', arguments: '{"url":"https://example.edu.cn/list3.htm"}' }] }
        }
        return { finishReason: { kind: 'stop' }, content: [{ type: 'text', text: 'done' }] }
      },
    })

    const answer = await ctx.agentLoop.run('check pages and image', {
      provider: 'mock',
      model: 'm',
      maxRounds: 6,
      advisorInterval: 0,
    })
    assert.equal(answer, 'done')
    assert.deepEqual(seenToolOutputs.filter((t) => t.includes('监控打断') || t.includes('监控巡检')), [])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('WebSearchService parallel mode returns early after grace window when one provider stalls', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebSearchService, {
      provider: 'fast1',
      fallback: 'fast2',
      strategy: 'parallel',
      parallelGraceMs: 40,
      parallelMaxWaitMs: 300,
    })
    ctx.webSearch.register({
      name: 'fast1',
      async search() {
        return [{ title: 'A', url: 'https://a.example/1', snippet: 'alpha', summary: 'alpha' }]
      },
    })
    ctx.webSearch.register({
      name: 'fast2',
      async search() {
        return [{ title: 'B', url: 'https://b.example/2', snippet: 'beta', summary: 'beta' }]
      },
    })
    ctx.webSearch.register({
      name: 'slow',
      async search() {
        await new Promise((r) => { const t = setTimeout(r, 2_000); t.unref?.() })
        return [{ title: 'C', url: 'https://c.example/3', snippet: 'gamma', summary: 'gamma' }]
      },
    })

    const t0 = Date.now()
    const res = await ctx.webSearch.searchDetailed({ query: 'test', count: 6, strategy: 'parallel' })
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 500, `expected early return under 500ms, got ${elapsed}ms`)
    assert.equal(res.results.length, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch strips base64 placeholders and repeated blank-alt icons while keeping unique images', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    const iconSpam = '![](https://cdn.example/get_app.png)'.repeat(20)
    const base64Spam = '![](<Base64-Image-Removed>)'.repeat(10)
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        return {
          url: req.url,
          title: 'Profile',
          content: `${iconSpam}${base64Spam}\n# Real Profile\nIP属地：四川\n![](https://cdn.example/poster-unique.jpg)`,
          provider: 'mock',
        }
      },
    })
    const webFetchTool = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(webFetchTool)

    const out = String(await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/u/1' })))
    assert.ok(!out.includes('Base64-Image-Removed'))
    assert.ok(!out.includes('get_app.png'))
    assert.ok(out.includes('IP属地：四川'))
    assert.ok(out.includes('poster-unique.jpg'))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('projectMessagesForLlm preserves recent tool-returned read_image blocks on later rounds', () => {
  const userImg = {
    attachmentId: AttachmentId(`sha256:${'1'.repeat(64)}`),
    mediaType: 'image/png' as const,
  }
  const toolImg = {
    attachmentId: AttachmentId(`sha256:${'2'.repeat(64)}`),
    mediaType: 'image/png' as const,
  }
  const messages = [
    createUserMessage({
      content: [{ type: 'text', text: 'check image' }, { type: 'image', attachment: userImg }],
      source: { kind: 'user' },
    }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'read_image', arguments: '{"path":"https://a/b.png"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({
      callId: ToolCallId('c1'),
      content: [{ type: 'text', text: 'Image: https://a/b.png (500x300)' }, { type: 'image', attachment: toolImg }],
    }),
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'web_search', arguments: '{"query":"verify"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    createToolResultMessage({
      callId: ToolCallId('c2'),
      content: [{ type: 'text', text: 'search result' }],
    }),
  ]

  const projected = projectMessagesForLlm(messages, 8)
  // Initial user image is still dropped on round 3+
  assert.equal(projected[0]?.content.some((b) => b.type === 'image'), false)
  // Tool-returned read_image block stays visible so the model does not forget it on synthesis
  assert.equal(projected[2]?.content.some((b) => b.type === 'image'), true)
})

test('WebFetchService fails over to backup backends when an explicit provider returns 429', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const { FetchError } = await import('../src/plugins/web-fetch/types.ts')
    await ctx.plugin(WebFetchService, { provider: 'primary', fallbacks: ['backup'] })
    ctx.webFetch.register({
      name: 'primary',
      async fetch() {
        throw new FetchError('primary 429: Rate limit exceeded', 429, true)
      },
    })
    ctx.webFetch.register({
      name: 'backup',
      async fetch(req) {
        return { url: req.url, title: 'Backup', content: 'Recovered page body', provider: 'backup' }
      },
    })

    const res = await ctx.webFetch.fetch({ url: 'https://example.com/list29.htm', provider: 'primary' })
    assert.equal(res.provider, 'backup')
    assert.equal(res.content, 'Recovered page body')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('makeScrubber redacts the temporary model key and proxy credentials', () => {
  const scrub = makeScrubber('secret-key-123', {
    HTTPS_PROXY: 'http://runner:proxy-token-456@127.0.0.1:44405',
  })
  const text = 'Bearer secret-key-123 via runner:proxy-token-456 and https://x/a.png?ticket=abc'
  const out = scrub(text)
  assert.ok(!out.includes('secret-key-123'))
  assert.ok(!out.includes('proxy-token-456'))
  assert.ok(!out.includes('ticket=abc'))
  assert.ok(out.includes('[redacted]'))
})

test('FallbackFetchBackend honors custom minCompleteChars and stops early after 2 consecutive 403s', async () => {
  const { FetchError } = await import('../src/plugins/web-fetch/types.ts')
  const calls: string[] = []
  const shortOk = new FallbackFetchBackend([
    {
      name: 'first',
      async fetch(req) {
        calls.push('first')
        return { url: req.url, title: 'Short', content: 'A'.repeat(450) }
      },
    },
    {
      name: 'second',
      async fetch(req) {
        calls.push('second')
        return { url: req.url, title: 'Long', content: 'B'.repeat(1200) }
      },
    },
  ], 400)
  const r1 = await shortOk.fetch({ url: 'https://example.com/notice' })
  assert.deepEqual(calls, ['first'])
  assert.equal(r1.content.length, 450)

  const authCalls: string[] = []
  const fourBackends = new FallbackFetchBackend(['b1', 'b2', 'b3', 'b4'].map((name) => ({
    name,
    async fetch() {
      authCalls.push(name)
      throw new FetchError(`${name} HTTP 403`, 403, true)
    },
  })), 400)
  await assert.rejects(() => fourBackends.fetch({ url: 'https://zhihu.com/people/x' }), /403/)
  assert.deepEqual(authCalls, ['b1', 'b2'])
})

test('FirecrawlFetchBackend scales server timeout with timeoutMs and treats target 404 as non-retryable', async () => {
  const { FirecrawlFetchBackend } = await import('../src/plugins/web-fetch/backends/firecrawl.ts')
  const { FetchError } = await import('../src/plugins/web-fetch/types.ts')
  let seenBody: Record<string, unknown> | undefined
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { markdown: '', metadata: { statusCode: 404 } },
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const backend = new FirecrawlFetchBackend({
      apiKey: 'fc-test',
      baseURL: `http://127.0.0.1:${port}`,
      timeoutMs: 15_000,
    })
    await assert.rejects(
      () => backend.fetch({ url: 'https://example.com/missing' }),
      (err: unknown) => err instanceof FetchError && err.status === 404 && err.retryable === false,
    )
    assert.equal(seenBody?.['timeout'], 12_000)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('WebSearchService parallel dedup normalizes trailing slashes and tracking params', async () => {
  const ctx = new Context()
  try {
    const { WebSearchService } = await import('../src/plugins/websearch/service.ts')
    await ctx.plugin(WebSearchService, { provider: 'a', fallback: 'b', strategy: 'parallel' })
    ctx.webSearch.register({
      name: 'a',
      async search() {
        return [{ title: 'Page A', url: 'https://Example.com/post/?utm_source=x#top', snippet: 's1', summary: 's1' }]
      },
    })
    ctx.webSearch.register({
      name: 'b',
      async search() {
        return [
          { title: 'Page A dup', url: 'https://example.com/post', snippet: 's1', summary: 's1' },
          { title: 'Page B', url: 'https://example.com/other', snippet: 's2', summary: 's2' },
        ]
      },
    })
    const res = await ctx.webSearch.search({ query: 'example post', count: 5 })
    assert.equal(res.length, 2)
    assert.deepEqual(res.map((r) => r.title), ['Page A', 'Page B'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop does not false-stall on normal >1500-char Chinese pages containing "登录"', async () => {
  const ctx = new Context()
  const seenToolOutputs: string[] = []
  let round = 0
  try {
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete({ messages }) {
        round++
        for (const msg of messages) {
          if (msg.role === 'tool') {
            seenToolOutputs.push(msg.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
          }
        }
        if (round <= 2) {
          return {
            content: [{
              type: 'tool-call',
              id: ToolCallId(`c${round}`),
              name: 'web_fetch',
              arguments: JSON.stringify({ url: `https://example.edu.cn/list${round}.htm` }),
            }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        return {
          content: [{ type: 'text', text: '完成统计' }],
          finishReason: { kind: 'stop' },
        }
      },
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-1' })
    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock fetch',
      parameters: { type: 'object' },
      async execute() {
        return '导航：首页 | 登录 | 注册\n' + '2024-09-01 本科生课程安排通知正文。'.repeat(100)
      },
    })

    const out = await ctx.agent.run('统计公告', { maxRounds: 6, advisorInterval: 0 })
    assert.equal(out, '完成统计')
    assert.equal(seenToolOutputs.filter((t) => t.includes('监控打断')).length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch surfaces image URLs from the truncated tail when clipping a long page', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const toolWebFetch = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        return {
          url: req.url,
          title: 'Long Post',
          content: 'Intro text. '.repeat(200) + '\n![](https://example.com/charts/compare_acc.png)\nTail.',
        }
      },
    })
    await ctx.plugin(toolWebFetch, { maxCharsCap: 1000 })

    const out = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/post', max_chars: 600 }))
    assert.equal(typeof out, 'string')
    assert.match(out as string, /\[text truncated at 600 chars\]/)
    assert.match(out as string, /compare_acc\.png/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('FallbackFetchBackend surfaces original 403 and stops early when backup returns 200-empty or 404', async () => {
  const { FetchError } = await import('../src/plugins/web-fetch/types.ts')
  const calls: string[] = []
  const chain = new FallbackFetchBackend([
    {
      name: 'firecrawl',
      async fetch() {
        calls.push('firecrawl')
        throw new FetchError('Firecrawl target returned HTTP 403', 403, true)
      },
    },
    {
      name: 'tavily',
      async fetch() {
        calls.push('tavily')
        throw new FetchError('Tavily extract returned no readable content', 200, true)
      },
    },
    {
      name: 'serper',
      async fetch() {
        calls.push('serper')
        throw new FetchError('Serper scrape failed', 500, true)
      },
    },
    {
      name: 'deepseek',
      async fetch() {
        calls.push('deepseek')
        throw new FetchError('DeepSeek fetch 404: failed to fetch URL', 404, true)
      },
    },
  ], 400)

  await assert.rejects(
    () => chain.fetch({ url: 'https://www.zhihu.com/people/x' }),
    (err: unknown) => err instanceof FetchError && err.status === 403,
  )
  assert.deepEqual(calls, ['firecrawl', 'tavily'])
})

test('web_fetch decodes escaped unicode JSON payloads and blocks search-engine SERP URLs', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const toolWebFetch = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        return {
          url: req.url,
          title: 'API',
          content: '{"msg":"\\u5185\\u5bb9\\u5373\\u5c06\\u4e0a\\u7ebf\\uff0c\\u656c\\u8bf7\\u671f\\u5f85"}',
        }
      },
    })
    await ctx.plugin(toolWebFetch, { blockSearchEngines: true })

    const decoded = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://m.weibo.cn/api/container/getIndex' }))
    assert.match(decoded as string, /内容即将上线，敬请期待/)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://www.baidu.com/s?wd=test' })),
      /use web_search instead/i,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://www.bing.com/search?q=test' })),
      /use web_search instead/i,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://www.douyin.com/search/test' })),
      /use web_search instead/i,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop deduplicates read_image, blocks web_fetch_many on blocked hosts, and allows focused continuation without stall', async () => {
  const ctx = new Context()
  const toolExecs: string[] = []
  let round = 0
  try {
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete() {
        round++
        if (round === 1) {
          return {
            content: [
              { type: 'tool-call', id: ToolCallId('i1'), name: 'read_image', arguments: JSON.stringify({ path: 'https://example.com/a.png' }) },
              { type: 'tool-call', id: ToolCallId('f1'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://blocked.example/1' }) },
            ],
            finishReason: { kind: 'tool-calls' },
          }
        }
        if (round === 2) {
          return {
            content: [
              { type: 'tool-call', id: ToolCallId('i2'), name: 'read_image', arguments: JSON.stringify({ path: 'https://example.com/a.png' }) },
              { type: 'tool-call', id: ToolCallId('f2'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://blocked.example/2' }) },
            ],
            finishReason: { kind: 'tool-calls' },
          }
        }
        if (round === 3) {
          return {
            content: [
              { type: 'tool-call', id: ToolCallId('fm1'), name: 'web_fetch_many', arguments: JSON.stringify({ urls: ['https://blocked.example/3', 'https://blocked.example/4'] }) },
            ],
            finishReason: { kind: 'tool-calls' },
          }
        }
        return { content: [{ type: 'text', text: 'done' }], finishReason: { kind: 'stop' } }
      },
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-1' })

    ctx.tools.register({
      name: 'read_image',
      description: 'mock read_image',
      parameters: { type: 'object' },
      async execute() {
        toolExecs.push('read_image')
        return 'Image: https://example.com/a.png'
      },
    })
    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock fetch',
      parameters: { type: 'object' },
      async execute() {
        toolExecs.push('web_fetch')
        throw new Error('HTTP 403 Forbidden')
      },
    })
    ctx.tools.register({
      name: 'web_fetch_many',
      description: 'mock fetch_many',
      parameters: { type: 'object' },
      async execute() {
        toolExecs.push('web_fetch_many')
        return 'should not execute'
      },
    })

    const out = await ctx.agent.run('test dedup & breaker', { maxRounds: 6, advisorInterval: 0 })
    assert.equal(out, 'done')
    assert.equal(toolExecs.filter((n) => n === 'read_image').length, 1)
    assert.equal(toolExecs.filter((n) => n === 'web_fetch_many').length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop preserveCacheOnSynthesis tries auto first and falls back to none only if tool_call is emitted', async () => {
  const ctx = new Context()
  const choicesSeen: Array<string | undefined> = []
  let calls = 0
  try {
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete({ toolChoice }) {
        calls++
        choicesSeen.push(toolChoice)
        if (calls === 1) {
          return {
            content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'web_search', arguments: JSON.stringify({ query: 'q' }) }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        // Synthesis auto attempt obeys stop instruction directly!
        return { content: [{ type: 'text', text: 'cached final answer' }], finishReason: { kind: 'stop' } }
      },
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-1' })
    ctx.tools.register({
      name: 'web_search',
      description: 'mock',
      parameters: { type: 'object' },
      async execute() {
        return '1. Hit\n   URL: https://example.com\n   Summary: fact'
      },
    })

    const out = await ctx.agent.run('q', {
      maxRounds: 1,
      synthesizeOnLimit: true,
      preserveCacheOnSynthesis: true,
    })
    assert.equal(out, 'cached final answer')
    assert.deepEqual(choicesSeen, [undefined, 'auto'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('FallbackFetchBackend rejects HTTP 200 Error 401 shell pages via shared SSOT and falls back to backup', async () => {
  const calls: string[] = []
  const chain = new FallbackFetchBackend([
    {
      name: 'primary',
      async fetch(req) {
        calls.push('primary')
        return {
          url: req.url,
          title: 'YouTube',
          content: 'Error 401 (Bad Request)!!1\n\n**401.** That’s an error.\n' + 'x'.repeat(850),
        }
      },
    },
    {
      name: 'backup',
      async fetch(req) {
        calls.push('backup')
        return {
          url: req.url,
          title: 'Channel Videos',
          content: 'Real channel videos list: ' + 'video item '.repeat(100),
        }
      },
    },
  ])

  const res = await chain.fetch({ url: 'https://www.youtube.com/@example/videos' })
  assert.deepEqual(calls, ['primary', 'backup'])
  assert.equal(res.title, 'Channel Videos')
})

test('AgentLoop allows explicit provider retry on previously fetched URL and never locks error shells as complete', async () => {
  const ctx = new Context()
  const fetchCalls: Array<{ url: string; provider?: string }> = []
  let round = 0
  try {
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete() {
        round++
        if (round === 1) {
          return {
            content: [{ type: 'tool-call', id: ToolCallId('f1'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com/page' }) }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        if (round === 2) {
          return {
            content: [{ type: 'tool-call', id: ToolCallId('f2'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com/page', provider: 'serper' }) }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        return { content: [{ type: 'text', text: 'recovered' }], finishReason: { kind: 'stop' } }
      },
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-1' })

    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock fetch',
      parameters: { type: 'object' },
      async execute(raw) {
        const obj = raw as { url: string; provider?: string }
        fetchCalls.push(obj)
        if (obj.provider === 'serper') return 'URL: https://example.com/page\n\n' + 'Full real body '.repeat(40)
        return 'URL: https://example.com/page\n\n' + 'Short non-truncated page '.repeat(10)
      },
    })

    const out = await ctx.agent.run('test explicit provider retry', { maxRounds: 5, advisorInterval: 0 })
    assert.equal(out, 'recovered')
    assert.equal(fetchCalls.length, 2)
    assert.equal(fetchCalls[1]?.provider, 'serper')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('projectMessagesAtCheckpoints freezes prefix across R1-R4 and R5-R8, folds stale searches and >4500c fetches, and keeps <=4500c pages intact', async () => {
  const {
    createSystemMessage,
    createUserMessage,
    createAssistantMessage,
    createToolResultMessage,
  } = await import('../src/core/llm/index.ts')

  const longSearch = Array.from({ length: 5 }, (_, idx) => (
    `${idx + 1}. Result Title ${idx + 1}\n   URL: https://example.com/item/${idx + 1}\n   Date: 2026-10-01\n   Summary: Detailed snippet number ${idx + 1} with lots of context words repeated to exceed threshold.`
  )).join('\n\n')
  const normalFetch = 'URL: https://example.com/list\nTitle: Notices\n\n' + '2024-09-01 Notice entry line.\n'.repeat(80) // ~2500 chars <= 4500
  const hugeFetch = 'URL: https://example.com/huge\nTitle: Huge\n\n' + 'Paragraph content block. '.repeat(350) // ~8800 chars > 4500

  const makeRound = (n: number, toolName: string, output: string) => ([
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId(`tc-${n}`), name: toolName, arguments: '{}' }],
      source: { kind: 'model', provider: 'mock', model: 'mock-1' },
    }),
    createToolResultMessage({
      callId: ToolCallId(`tc-${n}`),
      content: [{ type: 'text', text: output }],
      isError: false,
    }),
  ])

  const messages = [
    createSystemMessage('sys'),
    createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
    ...makeRound(1, 'web_search', longSearch),
    ...makeRound(2, 'web_fetch', normalFetch),
    ...makeRound(3, 'web_fetch', hugeFetch),
    ...makeRound(4, 'web_search', longSearch),
    ...makeRound(5, 'web_fetch', normalFetch),
  ]

  // Rounds 1-4: zero mutation
  const r4 = projectMessagesAtCheckpoints(messages, 4)
  assert.deepEqual(r4, messages)

  // Round 5 (checkpoint 1, cutoff = round 3): compacts R1-R3 only
  const r5 = projectMessagesAtCheckpoints(messages, 5)
  const r1ToolText = (r5[3]!.content[0] as { text: string }).text
  const r2ToolText = (r5[5]!.content[0] as { text: string }).text
  const r3ToolText = (r5[7]!.content[0] as { text: string }).text
  const r4ToolText = (r5[9]!.content[0] as { text: string }).text

  assert.match(r1ToolText, /\[历史搜索索引已压缩\]/)
  assert.match(r1ToolText, /https:\/\/example\.com\/item\/1/)
  assert.ok(r1ToolText.length < longSearch.length)
  // Normal primary page (<= 4500c) stays 100% untouched!
  assert.equal(r2ToolText, normalFetch)
  // Oversized fetch (> 4500c) is trimmed cleanly to head + tail
  assert.match(r3ToolText, /\[历史长页已折叠中间/)
  assert.ok(r3ToolText.length < hugeFetch.length)
  // Round 4 search is NOT compacted yet at R5
  assert.equal(r4ToolText, longSearch)

  // Rounds 6-8: exact same projected prefix as R5 (KV cache preserved!)
  const r6 = projectMessagesAtCheckpoints(messages, 6)
  const r8 = projectMessagesAtCheckpoints(messages, 8)
  assert.deepEqual(r6, r5)
  assert.deepEqual(r8, r5)
})

test('projectMessagesAtCheckpoints preserves latest structured Markdown tables up to 10k chars and supports R13 checkpoint', async () => {
  const {
    createSystemMessage,
    createUserMessage,
    createAssistantMessage,
    createToolResultMessage,
  } = await import('../src/core/llm/index.ts')

  const tablePage = 'URL: https://example.com/hotels\nTitle: Hotels\n\n| Name | District | Code | Address |\n|---|---|---|---|\n'
    + Array.from({ length: 120 }, (_, i) => `| Hotel ${i + 1} | Chaoyang | 1150${String(i + 1).padStart(3, '0')} | Road No. ${i + 1} |`).join('\n')
  assert.ok(tablePage.length > 4500 && tablePage.length < 10000)

  const prosePage = 'URL: https://example.com/prose\nTitle: Prose\n\n' + 'Long prose paragraph sentence without tables. '.repeat(200)
  assert.ok(prosePage.length > 4500)

  const makeRound = (n: number, toolName: string, output: string) => ([
    createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId(`tc-t-${n}`), name: toolName, arguments: '{}' }],
      source: { kind: 'model', provider: 'mock', model: 'mock-1' },
    }),
    createToolResultMessage({
      callId: ToolCallId(`tc-t-${n}`),
      content: [{ type: 'text', text: output }],
      isError: false,
    }),
  ])

  const rounds: any[] = []
  rounds.push(...makeRound(1, 'web_fetch', tablePage))
  rounds.push(...makeRound(2, 'web_fetch', prosePage))
  for (let r = 3; r <= 12; r++) {
    rounds.push(...makeRound(r, 'web_fetch', prosePage))
  }

  const messages = [
    createSystemMessage('sys'),
    createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
    ...rounds,
  ]

  // At R5, structured table in R1 stays 100% intact while prose in R2 is compacted
  const r5 = projectMessagesAtCheckpoints(messages, 5)
  assert.equal((r5[3]!.content[0] as { text: string }).text, tablePage)
  assert.match((r5[5]!.content[0] as { text: string }).text, /\[历史长页已折叠中间/)

  // R9-R12 freeze cutoff at R7; R13 advances cutoff to R11 (compacting R8-R11 prose while keeping R1 table intact)
  const r12 = projectMessagesAtCheckpoints(messages, 12)
  const r13 = projectMessagesAtCheckpoints(messages, 13)
  assert.equal((r12[3]!.content[0] as { text: string }).text, tablePage)
  assert.equal((r13[3]!.content[0] as { text: string }).text, tablePage)
  // Round 10 tool result is at index 2 + 9*2 + 1 = 21
  assert.equal((r12[21]!.content[0] as { text: string }).text, prosePage)
  assert.match((r13[21]!.content[0] as { text: string }).text, /\[历史长页已折叠中间/)
})

test('web_fetch supports offset pagination from pageCache and agent-loop allows offset continuation', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const webFetchTool = await import('../src/plugins/web-fetch/tool.ts')
    let fetchCount = 0
    const longBody = Array.from({ length: 120 }, (_, i) => `ROW-${String(i + 1).padStart(3, '0')}: item value ${i + 1}`).join('\n')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        fetchCount++
        return { url: req.url, title: 'Long Table', content: longBody }
      },
    })
    await ctx.plugin(webFetchTool)

    const first = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/long', max_chars: 1000 }))
    assert.equal(typeof first, 'string')
    const match = /pass offset=(\d+) to continue/.exec(first as string)
    assert.ok(match, 'should include continuation offset hint')
    const nextOffset = Number(match[1])

    const second = await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/long', max_chars: 1000, offset: nextOffset }))
    assert.equal(typeof second, 'string')
    assert.match(second as string, /\[continued from char/)
    assert.equal(fetchCount, 1, 'second chunk must hit in-memory pageCache with 0 extra network calls')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch cleanContent strips footnote/edit/anchor noise and wiki internal URLs inside table rows while preserving normal links', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const webFetchTool = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    const rawWiki = [
      '## Tour Dates [edit](https://en.wikipedia.org/w/index.php?title=Tour&action=edit&section=1)',
      'See [Official Report](https://example.org/report.pdf) and [Jump to notes](#notes)[[1]](https://en.wikipedia.org/wiki/Tour#cite_note-1).',
      '',
      '| Date | City | Venue | Source |',
      '|---|---|---|---|',
      '| 2024-05-10 | [Dalian](https://zh.wikipedia.org/wiki/%E5%A4%A7%E9%80%A3%E5%B8%82) | [Dalian Sports Center](https://en.wikipedia.org/wiki/Dalian_Sports_Center) | [Press](https://example.org/dalian) |',
    ].join('\n')
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) {
        return { url: req.url, title: 'Tour', content: rawWiki }
      },
    })
    await ctx.plugin(webFetchTool)
    const out = String(await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://en.wikipedia.org/wiki/Tour' })))
    assert.doesNotMatch(out, /\[edit\]/)
    assert.doesNotMatch(out, /#cite_note-1/)
    assert.doesNotMatch(out, /\(#notes\)/)
    assert.match(out, /Jump to notes/)
    assert.doesNotMatch(out, /zh\.wikipedia\.org\/wiki\//)
    assert.match(out, /\| 2024-05-10 \| Dalian \| Dalian Sports Center \| \[Press\]\(https:\/\/example\.org\/dalian\) \|/)
    assert.match(out, /\[Official Report\]\(https:\/\/example\.org\/report\.pdf\)/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('parseCli preserves bench prompts starting with dashes or flags verbatim', () => {
  const dash = parseCli(['--baseurl', 'https://m.example', '--key', 'k', 'prompt', '- item 1\n--help'])
  assert.equal(dash.bench?.prompt, '- item 1\n--help')
  assert.equal(dash.help, false)

  const flagOnly = parseCli(['--baseurl', 'https://m.example', '--key', 'k', 'prompt', '--help'])
  assert.equal(flagOnly.bench?.prompt, '--help')
  assert.equal(flagOnly.help, false)
})

test('web_fetch cleanContent preserves [[PDF]]/[[arXiv]] links, parenthesized Wiki URLs, images, and SPA #/ routes', async () => {
  const ctx = new Context()
  try {
    const { WebFetchService } = await import('../src/plugins/web-fetch/service.ts')
    const webFetchTool = await import('../src/plugins/web-fetch/tool.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'mock', fallbacks: [] })
    const raw = [
      '## Orbit [edit](https://en.wikipedia.org/w/index.php?title=Mercury_(planet)&action=edit&section=2)',
      'Links: [[PDF]](https://arxiv.org/pdf/2501.00001) [[arXiv]](https://arxiv.org/abs/2501.00001) [[1]](https://en.wikipedia.org/wiki/Mercury_(planet)#cite_note-1)',
      'Image: ![diagram](#fig1) and SPA: [Details](#/products/123) and anchor: [Top](#top)',
      '',
      '| Name | Link |',
      '|---|---|',
      '| [John Smith](https://en.wikipedia.org/wiki/John_Smith_(footballer)) | [Paper](https://example.org/p.pdf) |',
    ].join('\n')
    ctx.webFetch.register({
      name: 'mock',
      async fetch(req) { return { url: req.url, title: 'Test', content: raw } },
    })
    await ctx.plugin(webFetchTool)
    const out = String(await ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://en.wikipedia.org/wiki/Test' })))
    assert.doesNotMatch(out, /&action=edit/)
    assert.match(out, /\[\[PDF\]\]\(https:\/\/arxiv\.org\/pdf\/2501\.00001\)/)
    assert.match(out, /\[\[arXiv\]\]\(https:\/\/arxiv\.org\/abs\/2501\.00001\)/)
    assert.doesNotMatch(out, /#cite_note-1/)
    assert.match(out, /!\[diagram\]\(#fig1\)/)
    assert.match(out, /\[Details\]\(#\/products\/123\)/)
    assert.doesNotMatch(out, /\(#top\)/)
    assert.match(out, /\| John Smith \| \[Paper\]\(https:\/\/example\.org\/p\.pdf\) \|/)
    assert.doesNotMatch(out, /John Smith\)/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('FallbackFetchBackend fails over on provider 402 and stops immediately on caller AbortSignal', async () => {
  const { FallbackFetchBackend } = await import('../src/plugins/web-fetch/fallback.ts')
  const { FetchError } = await import('../src/plugins/web-fetch/types.ts')

  let backupCalls = 0
  const chain402 = new FallbackFetchBackend([
    {
      name: 'primary',
      async fetch() { throw new FetchError('out of credits', 402, false) },
    },
    {
      name: 'backup',
      async fetch(req) {
        backupCalls++
        return { url: req.url, title: 'OK', content: 'Valid content '.repeat(80) }
      },
    },
  ])
  const ok = await chain402.fetch({ url: 'https://example.com/a' })
  assert.equal(backupCalls, 1)
  assert.match(ok.content, /Valid content/)

  let abortBackupCalls = 0
  const ac = new AbortController()
  const chainAbort = new FallbackFetchBackend([
    {
      name: 'primary',
      async fetch() {
        ac.abort()
        throw new FetchError('aborted', undefined, true)
      },
    },
    {
      name: 'backup',
      async fetch(req) {
        abortBackupCalls++
        return { url: req.url, title: 'Should not run', content: 'x'.repeat(1000) }
      },
    },
  ])
  await assert.rejects(() => chainAbort.fetch({ url: 'https://example.com/b', signal: ac.signal }))
  assert.equal(abortBackupCalls, 0)
})

test('read_file pretty-prints minified single-line JSON >2000 chars and extracts OOXML .docx via node:zlib', async () => {
  const { mkdtemp, rm, writeFile: writeFileFs } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { deflateRawSync } = await import('node:zlib')
  const toolReadFile = await import('../src/tools/read-file.ts')

  const dir = await mkdtemp(join(tmpdir(), 'readfile-test-'))
  const ctx = new Context()
  try {
    // 1. Minified single-line JSON > 2500 chars
    const bigObj: Record<string, string> = {}
    for (let i = 0; i < 80; i++) bigObj[`key_${i}`] = `value_${i}_padding_text_for_length`
    await writeFileFs(join(dir, 'mini.json'), JSON.stringify(bigObj), 'utf8')

    // 2. Minimal valid ZIP/DOCX containing word/document.xml (stored deflate)
    const xml = Buffer.from('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello OOXML 2025</w:t></w:r></w:p></w:body></w:document>', 'utf8')
    const nameBuf = Buffer.from('word/document.xml', 'utf8')
    const comp = deflateRawSync(xml)
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(8, 8)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(xml.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    const cdOffset = lfh.length + nameBuf.length + comp.length
    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(8, 10)
    cdh.writeUInt32LE(comp.length, 20)
    cdh.writeUInt32LE(xml.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE(0, 42)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdh.length + nameBuf.length, 12)
    eocd.writeUInt32LE(cdOffset, 16)
    await writeFileFs(join(dir, 'sample.docx'), Buffer.concat([lfh, nameBuf, comp, cdh, nameBuf, eocd]))

    await ctx.plugin(ToolRegistry)
    await ctx.plugin(toolReadFile, { root: dir })

    const jsonOut = String(await ctx.tools.execute('read_file', JSON.stringify({ path: 'mini.json', offset: 1, limit: 100 })))
    assert.match(jsonOut, /"key_79": "value_79_padding_text_for_length"/)

    const docxOut = String(await ctx.tools.execute('read_file', JSON.stringify({ path: 'sample.docx' })))
    assert.match(docxOut, /Hello OOXML 2025/)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('AgentLoop appends matching tool_result messages when skipping tools past deadlineMs + 5s before synthesis', async () => {
  const ctx = new Context()
  try {
    let llmCalls = 0
    let toolExecs = 0
    let seenSynthesisMessages: readonly any[] = []
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LlmService)
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(req) {
        llmCalls++
        if (llmCalls === 1) {
          return {
            content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'slow_tool', arguments: '{}' }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        if (llmCalls === 2) {
          return {
            content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'slow_tool', arguments: '{}' }],
            finishReason: { kind: 'tool-calls' },
          }
        }
        seenSynthesisMessages = req.messages
        return {
          content: [{ type: 'text', text: 'synthesized cleanly' }],
          finishReason: { kind: 'stop' },
        }
      },
    })
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'm' })
    ctx.tools.register({
      name: 'slow_tool',
      description: 'test tool',
      parameters: { type: 'object', properties: {} },
      async execute() {
        toolExecs++
        return 'ok'
      },
    })
    const realNow = Date.now
    const fakeNow = 1_000_000
    Date.now = () => (llmCalls >= 2 ? fakeNow + 10_000 : fakeNow)
    try {
      const answer = await ctx.agent.run('test question', {
        maxRounds: 5,
        deadlineMs: fakeNow + 1_000,
        synthesizeOnLimit: true,
        advisorInterval: 0,
      })
      assert.equal(answer, 'synthesized cleanly')
      assert.equal(toolExecs, 1, 'round 2 tool must be skipped past deadlineMs + 5s')
      const c2Result = seenSynthesisMessages.find((m) => m.role === 'tool' && String(m.toolCallId) === 'c2')
      assert.ok(c2Result, 'skipped tool call c2 must have a synthetic tool_result message before synthesis')
    } finally {
      Date.now = realNow
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
