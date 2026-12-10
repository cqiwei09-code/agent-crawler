import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../src/core/agent/index.ts'
import { AgentLoop } from '../src/core/agent-loop/index.ts'
import { LlmService, ToolCallId } from '../src/core/llm/index.ts'
import type { LlmRequest } from '../src/core/llm/runtime.ts'
import { SessionStore } from '../src/core/session/index.ts'
import { SystemPrompt } from '../src/core/system-prompt/index.ts'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import { LocalAttachmentStore } from '../src/plugins/attachment/store.ts'
import * as readImageTool from '../src/tools/read-image.ts'
import { adaptBenchPreset, inferBenchModel, runBench, type TraceLine } from '../src/app/bench.ts'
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
    TAVILY_API_KEY: 'tvly-test',
    SERPER_API_KEY: 'serp-test',
    FIRECRAWL_API_KEY: 'fc-test',
  })
  const searchInFull = fullKey.plugins.find((p) => p.name === 'tool-web-search')
  const fetchSvcInFull = fullKey.plugins.find((p) => p.name === 'web-fetch-service')
  assert.equal(searchInFull?.disabled, undefined)
  assert.deepEqual(fetchSvcInFull?.config, {
    provider: 'tavily',
    fallbacks: ['firecrawl', 'http', 'serper'],
  })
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
          content: [{ type: 'text', text: 'final answer 42' }],
        }
      },
    })

    const code = await runBench(
      ctx.agent,
      { baseURL: 'http://mock', key: 'k', prompt: 'test parallel tools' },
      workdir,
      ctx.attachments,
    )
    assert.equal(code, 0)

    const rawTrace = await readFile(join(workdir, 'trace.jsonl'), 'utf8')
    const lines = rawTrace.trim().split('\n').map((line) => JSON.parse(line) as TraceLine)

    // seq must be contiguous 0..N-1, and every tool record must carry a string result!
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
