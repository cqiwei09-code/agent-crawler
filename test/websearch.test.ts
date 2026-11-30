import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import * as deepseekSearch from '../src/plugins/websearch/backends/deepseek.ts'
import * as serperSearch from '../src/plugins/websearch/backends/serper.ts'
import * as tavilySearch from '../src/plugins/websearch/backends/tavily.ts'
import { WebSearchService } from '../src/plugins/websearch/service.ts'
import * as webSearchTool from '../src/plugins/websearch/tool.ts'

test('web_search maps DeepSeek Search results and request fields', async () => {
  let body: Record<string, unknown> | undefined
  let authorization: string | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [{
          title: 'DeepSeek V4',
          url: 'https://example.com/v4',
          snippet: '短摘要',
          summary: '长摘要'.repeat(200),
          site_name: 'Example News',
          date: '2026-06-01T00:00:00+00:00',
          authority: 3,
        }],
      }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'deepseek' })
    await ctx.plugin(deepseekSearch, {
      apiKey: 'test-key',
      baseURL: `http://127.0.0.1:${address.port}`,
    })
    await ctx.plugin(webSearchTool)

    const output = await ctx.tools.execute(
      'web_search',
      JSON.stringify({ query: 'AI Agent', count: 2 }),
    )

    assert.equal(authorization, 'Bearer test-key')
    assert.deepEqual(body, { query: 'AI Agent', count: 2 })
    assert.match(output, /1\. DeepSeek V4/)
    assert.match(output, /URL: https:\/\/example\.com\/v4/)
    assert.match(output, /Date: 2026-06-01T00:00:00\+00:00/)
    assert.match(output, /Authority: 3/)
    assert.match(output, /Summary: 长摘要/)
    assert.match(output, /\[summary truncated\]/)

    await assert.rejects(
      () => ctx.tools.execute('web_search', JSON.stringify({ query: '' })),
      /query is required/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_search', JSON.stringify({ query: 'AI', count: 51 })),
      /count must be an integer between 1 and 50/,
    )
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('web_search maps Tavily Search results and request fields', async () => {
  let body: Record<string, unknown> | undefined
  let authorization: string | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [{
          title: 'Tavily result',
          url: 'https://example.com/tavily',
          content: 'Tavily snippet',
          published_date: '2026-06-02',
        }],
      }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'tavily' })
    await ctx.plugin(tavilySearch, {
      apiKey: 'tavily-key',
      baseURL: `http://127.0.0.1:${address.port}`,
    })
    await ctx.plugin(webSearchTool)

    const output = await ctx.tools.execute(
      'web_search',
      JSON.stringify({ query: 'AI Agent', count: 25 }),
    )

    assert.equal(authorization, 'Bearer tavily-key')
    assert.deepEqual(body, {
      query: 'AI Agent',
      max_results: 20,
      search_depth: 'basic',
      include_raw_content: false,
      include_published_date: true,
      topic: 'general',
    })
    assert.match(output, /1\. Tavily result/)
    assert.match(output, /URL: https:\/\/example\.com\/tavily/)
    assert.match(output, /Date: 2026-06-02/)
    assert.match(output, /Summary: Tavily snippet/)
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('web_search maps Serper Search results and request fields', async () => {
  let body: Record<string, unknown> | undefined
  let apiKey: string | undefined
  let path: string | undefined

  const server = createServer((request, response) => {
    apiKey = request.headers['x-api-key'] as string | undefined
    path = request.url
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        organic: [{
          title: 'Serper result',
          link: 'https://example.com/serper',
          snippet: 'Serper snippet',
          date: '2026-06-03',
        }],
      }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'serper' })
    await ctx.plugin(serperSearch, {
      apiKey: 'serper-key',
      baseURL: `http://127.0.0.1:${address.port}`,
    })
    await ctx.plugin(webSearchTool)

    const output = await ctx.tools.execute(
      'web_search',
      JSON.stringify({ query: 'AI Agent', count: 5 }),
    )

    assert.equal(apiKey, 'serper-key')
    assert.equal(path, '/search')
    assert.deepEqual(body, { q: 'AI Agent', num: 5 })
    assert.match(output, /1\. Serper result/)
    assert.match(output, /URL: https:\/\/example\.com\/serper/)
    assert.match(output, /Date: 2026-06-03/)
    assert.match(output, /Summary: Serper snippet/)
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('web_search falls back to Tavily after a retryable DeepSeek failure', async () => {
  let primaryCalls = 0
  let secondaryCalls = 0

  const primary = createServer((request, response) => {
    primaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'unavailable' } }))
    })
  })
  const secondary = createServer((request, response) => {
    secondaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [{ title: 'Fallback result', url: 'https://example.com/fallback' }],
      }))
    })
  })

  await Promise.all([
    new Promise<void>((resolve) => primary.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => secondary.listen(0, '127.0.0.1', resolve)),
  ])
  const primaryAddress = primary.address()
  const secondaryAddress = secondary.address()
  if (!primaryAddress || typeof primaryAddress === 'string') throw new Error('primary server has no port')
  if (!secondaryAddress || typeof secondaryAddress === 'string') throw new Error('secondary server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'deepseek', fallback: 'tavily' })
    await ctx.plugin(deepseekSearch, {
      apiKey: 'deepseek-key',
      baseURL: `http://127.0.0.1:${primaryAddress.port}`,
    })
    await ctx.plugin(tavilySearch, {
      apiKey: 'tavily-key',
      baseURL: `http://127.0.0.1:${secondaryAddress.port}`,
    })
    await ctx.plugin(webSearchTool)

    const output = await ctx.tools.execute(
      'web_search',
      JSON.stringify({ query: 'AI Agent', count: 2 }),
    )

    assert.match(output, /1\. Fallback result/)
    assert.match(output, /URL: https:\/\/example\.com\/fallback/)
    assert.equal(primaryCalls, 1)
    assert.equal(secondaryCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        primary.close((error) => (error ? reject(error) : resolve()))
      }),
      new Promise<void>((resolve, reject) => {
        secondary.close((error) => (error ? reject(error) : resolve()))
      }),
    ])
  }
})

test('web_search uses an explicit provider without touching the fallback pair', async () => {
  let primaryCalls = 0
  let secondaryCalls = 0

  const primary = createServer((request, response) => {
    primaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'unavailable' } }))
    })
  })
  const secondary = createServer((request, response) => {
    secondaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [{ title: 'Explicit result', url: 'https://example.com/explicit' }],
      }))
    })
  })

  await Promise.all([
    new Promise<void>((resolve) => primary.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => secondary.listen(0, '127.0.0.1', resolve)),
  ])
  const primaryAddress = primary.address()
  const secondaryAddress = secondary.address()
  if (!primaryAddress || typeof primaryAddress === 'string') throw new Error('primary server has no port')
  if (!secondaryAddress || typeof secondaryAddress === 'string') throw new Error('secondary server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'deepseek', fallback: 'tavily' })
    await ctx.plugin(deepseekSearch, {
      apiKey: 'deepseek-key',
      baseURL: `http://127.0.0.1:${primaryAddress.port}`,
    })
    await ctx.plugin(tavilySearch, {
      apiKey: 'tavily-key',
      baseURL: `http://127.0.0.1:${secondaryAddress.port}`,
    })
    await ctx.plugin(webSearchTool)

    const output = await ctx.tools.execute(
      'web_search',
      JSON.stringify({ query: 'AI Agent', provider: 'tavily' }),
    )

    assert.match(output, /1\. Explicit result/)
    assert.match(output, /URL: https:\/\/example\.com\/explicit/)
    assert.equal(primaryCalls, 0)
    assert.equal(secondaryCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        primary.close((error) => (error ? reject(error) : resolve()))
      }),
      new Promise<void>((resolve, reject) => {
        secondary.close((error) => (error ? reject(error) : resolve()))
      }),
    ])
  }
})

test('web_search rejects an unknown provider and exposes providers in the schema', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebSearchService, { provider: 'deepseek' })
    await ctx.plugin(tavilySearch, { apiKey: 'tavily-key' })
    await ctx.plugin(webSearchTool)

    const schema = ctx.tools.schemas().find((tool) => tool.name === 'web_search')
    assert.ok(schema !== undefined)
    const provider = schema.parameters.properties?.provider as Record<string, unknown> | undefined
    assert.deepEqual(provider?.enum, ['auto', 'tavily'])

    await assert.rejects(
      () => ctx.tools.execute('web_search', JSON.stringify({ query: 'AI Agent', provider: 'missing' })),
      /unknown search provider: missing/,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_search ranks providers by observed result quality', async () => {
  let poorCalls = 0
  let richCalls = 0

  const poor = {
    name: 'poor',
    async search() {
      poorCalls++
      return [{
        title: 'AI Agent link',
        url: 'https://one.example/result',
        snippet: 'AI Agent',
        summary: 'AI Agent',
      }]
    },
  }
  const rich = {
    name: 'rich',
    async search() {
      richCalls++
      return Array.from({ length: 5 }, (_, index) => ({
        title: `AI Agent result ${index}`,
        url: `https://site${index}.example/result`,
        snippet: 'Detailed AI Agent result. '.repeat(10),
        summary: 'Detailed AI Agent result. '.repeat(10),
      }))
    },
  }

  const ctx = new Context()
  try {
    await ctx.plugin(WebSearchService, { provider: 'poor', fallback: 'rich' })
    ctx.webSearch.register(poor)
    ctx.webSearch.register(rich)

    const first = await ctx.webSearch.search({ query: 'AI Agent', count: 10 })
    assert.equal(first.length, 5)
    assert.match(first[0]?.url ?? '', /site0\.example/)
    assert.equal(poorCalls, 1)
    assert.equal(richCalls, 1)

    const second = await ctx.webSearch.search({ query: 'AI Agent', count: 10 })
    assert.equal(second.length, 5)
    assert.equal(poorCalls, 1)
    assert.equal(richCalls, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})
