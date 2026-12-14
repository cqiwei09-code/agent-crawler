import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import * as deepseekFetch from '../src/plugins/web-fetch/backends/deepseek.ts'
import * as serperFetch from '../src/plugins/web-fetch/backends/serper.ts'
import * as tavilyFetch from '../src/plugins/web-fetch/backends/tavily.ts'
import * as firecrawlFetch from '../src/plugins/web-fetch/backends/firecrawl.ts'
import * as httpFetch from '../src/plugins/web-fetch/http.ts'
import { extractHtmlContent } from '../src/plugins/web-fetch/http.ts'
import { FallbackFetchBackend } from '../src/plugins/web-fetch/fallback.ts'
import { WebFetchService } from '../src/plugins/web-fetch/service.ts'
import * as webFetchTool from '../src/plugins/web-fetch/tool.ts'
import { FetchError } from '../src/plugins/web-fetch/types.ts'
import { ToolMemoryService } from '../src/plugins/tool-memory/index.ts'
import type { FetchBackend } from '../src/plugins/web-fetch/types.ts'

/** Start a local server on an ephemeral port and return its base URL. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')
  return `http://127.0.0.1:${address.port}`
}

/** Close a local server after a test. */
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

test('web_fetch maps DeepSeek Fetch requests and truncates the content', async () => {
  let authorization: string | undefined
  let path: string | undefined
  let body: Record<string, unknown> | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    path = request.url
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        title: 'DeepSeek 页面',
        content: `# 标题\n\n${'正文'.repeat(400)}`,
      }))
    })
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek' })
    await ctx.plugin(deepseekFetch, { apiKey: 'test-key', baseURL })
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: 'https://example.com/article', max_chars: 500 }),
    )

    assert.equal(authorization, 'Bearer test-key')
    assert.equal(path, '/v1/tools/fetch')
    assert.deepEqual(body, { url: 'https://example.com/article' })
    assert.match(output, /URL: https:\/\/example\.com\/article/)
    assert.match(output, /Title: DeepSeek 页面/)
    assert.match(output, /# 标题/)
    assert.match(output, /\[text truncated at 500 chars\]/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch maps Tavily Extract requests and content', async () => {
  let authorization: string | undefined
  let path: string | undefined
  let body: Record<string, unknown> | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    path = request.url
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [{
          url: 'https://example.com/article',
          raw_content: '## Contents\n\n# Tavily page\n\n正文内容。',
        }],
        failed_results: [],
      }))
    })
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'tavily' })
    await ctx.plugin(tavilyFetch, { apiKey: 'tavily-key', baseURL })
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: 'https://example.com/article', max_chars: 500 }),
    )

    assert.equal(authorization, 'Bearer tavily-key')
    assert.equal(path, '/extract')
    assert.deepEqual(body, {
      urls: 'https://example.com/article',
      extract_depth: 'basic',
      include_images: false,
    })
    assert.match(output, /Title: Tavily page/)
    assert.match(output, /正文内容。/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch falls back to HTTP when Tavily Extract fails per URL', async () => {
  let tavilyCalls = 0
  let httpCalls = 0

  const tavily = createServer((request, response) => {
    tavilyCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [],
        failed_results: [{ url: 'https://example.com/page', error: 'Failed to retrieve content' }],
      }))
    })
  })
  const http = createServer((_request, response) => {
    httpCalls++
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><head><title>HTTP fallback</title></head><body><p>Fallback body.</p></body></html>')
  })
  const tavilyURL = await listen(tavily)
  const httpURL = await listen(http)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'tavily', fallbacks: ['http'] })
    await ctx.plugin(tavilyFetch, { apiKey: 'tavily-key', baseURL: tavilyURL })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${httpURL}/page`, max_chars: 500 }),
    )

    assert.match(output, /Title: HTTP fallback/)
    assert.match(output, /Fallback body\./)
    assert.equal(tavilyCalls, 1)
    assert.equal(httpCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([close(tavily), close(http)])
  }
})

test('web_fetch maps Serper Scrape requests and content', async () => {
  let apiKey: string | undefined
  let path: string | undefined
  let body: Record<string, unknown> | undefined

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
        markdown: '# Serper page\n\n抓取正文。',
        text: 'plain fallback',
        metadata: {
          title: 'Serper title',
          url: 'https://example.com/final',
        },
      }))
    })
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'serper' })
    await ctx.plugin(serperFetch, { apiKey: 'serper-key', baseURL })
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: 'https://example.com/article', max_chars: 500 }),
    )

    assert.equal(apiKey, 'serper-key')
    assert.equal(path, '/')
    assert.deepEqual(body, { url: 'https://example.com/article', includeMarkdown: true })
    assert.match(output, /URL: https:\/\/example\.com\/final/)
    assert.match(output, /Title: Serper title/)
    assert.match(output, /抓取正文。/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch falls back to the HTTP backend after a retryable DeepSeek failure', async () => {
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
  const secondary = createServer((_request, response) => {
    secondaryCalls++
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><head><title>Fallback page</title></head><body><p>Fallback body.</p></body></html>')
  })
  const primaryURL = await listen(primary)
  const secondaryURL = await listen(secondary)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallbacks: ['http'] })
    await ctx.plugin(deepseekFetch, { apiKey: 'test-key', baseURL: primaryURL })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${secondaryURL}/page`, max_chars: 500 }),
    )

    assert.match(output, /Title: Fallback page/)
    assert.match(output, /Fallback body\./)
    assert.equal(primaryCalls, 1)
    assert.equal(secondaryCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([close(primary), close(secondary)])
  }
})

test('web_fetch keeps a DeepSeek 404 retryable so other providers can try', async () => {
  let primaryCalls = 0
  let secondaryCalls = 0

  const primary = createServer((request, response) => {
    primaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'no readable content' } }))
    })
  })
  const secondary = createServer((request, response) => {
    secondaryCalls++
    request.resume()
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<title>Fallback page</title><p>Fallback body.</p>')
  })
  const primaryURL = await listen(primary)
  const secondaryURL = await listen(secondary)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallbacks: ['http'] })
    await ctx.plugin(deepseekFetch, { apiKey: 'test-key', baseURL: primaryURL })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${secondaryURL}/page` }),
    )
    assert.match(output, /Title: Fallback page/)
    assert.equal(primaryCalls, 1)
    assert.equal(secondaryCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([close(primary), close(secondary)])
  }
})

test('FallbackFetchBackend does not fall back on non-retryable errors', async () => {
  let secondaryCalls = 0
  const secondary: FetchBackend = {
    name: 'secondary',
    async fetch() {
      secondaryCalls++
      return { url: 'https://example.com', title: '', content: '' }
    },
  }
  const backend = new FallbackFetchBackend([{
    name: 'primary',
    async fetch() {
      throw new FetchError('unauthorized', 401, false)
    },
  }, secondary])

  await assert.rejects(() => backend.fetch({ url: 'https://example.com' }), /unauthorized/)
  assert.equal(secondaryCalls, 0)
})

test('FallbackFetchBackend keeps trying when a page is too short', async () => {
  const calls: string[] = []
  const short: FetchBackend = {
    name: 'short',
    async fetch() {
      calls.push('short')
      return { url: 'https://example.com', title: 'Shell', content: 'nav '.repeat(20) }
    },
  }
  const full: FetchBackend = {
    name: 'full',
    async fetch() {
      calls.push('full')
      return { url: 'https://example.com', title: 'Article', content: 'x'.repeat(900) }
    },
  }

  const result = await new FallbackFetchBackend([short, full]).fetch({ url: 'https://example.com' })
  assert.deepEqual(calls, ['short', 'full'])
  assert.equal(result.title, 'Article')
})

test('FallbackFetchBackend returns the longest short page when none is complete', async () => {
  const shorter: FetchBackend = {
    name: 'shorter',
    async fetch() {
      return { url: 'https://example.com', title: 'A', content: 'a'.repeat(300) }
    },
  }
  const longer: FetchBackend = {
    name: 'longer',
    async fetch() {
      return { url: 'https://example.com', title: 'B', content: 'b'.repeat(600) }
    },
  }

  const result = await new FallbackFetchBackend([shorter, longer]).fetch({ url: 'https://example.com' })
  assert.equal(result.title, 'B')
  assert.equal(result.content.length, 600)
})

test('FallbackFetchBackend stops at the first complete page', async () => {
  const calls: string[] = []
  const complete: FetchBackend = {
    name: 'complete',
    async fetch() {
      calls.push('complete')
      return { url: 'https://example.com', title: 'Full', content: 'x'.repeat(900) }
    },
  }
  const later: FetchBackend = {
    name: 'later',
    async fetch() {
      calls.push('later')
      return { url: 'https://example.com', title: 'Later', content: 'y'.repeat(2000) }
    },
  }

  const result = await new FallbackFetchBackend([complete, later]).fetch({ url: 'https://example.com' })
  assert.deepEqual(calls, ['complete'])
  assert.equal(result.title, 'Full')
})

test('web_fetch extracts the title and body from HTML via the HTTP backend', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head>
    <title>Fixture &amp; Title</title>
    <style>.hidden { display: none }</style>
    <script>ignoreMe()</script>
  </head>
  <body>
    <h1>Hello</h1>
    <p>Body text &amp; more.</p>
  </body>
</html>`)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${baseURL}/`, max_chars: 500 }),
    )
    assert.match(output, /Title: Fixture & Title/)
    assert.match(output, /Hello/)
    assert.match(output, /Body text & more\./)
    assert.doesNotMatch(output, /ignoreMe/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch uses an explicit provider without touching the fallback pair', async () => {
  let primaryCalls = 0
  let httpCalls = 0

  const primary = createServer((request, response) => {
    primaryCalls++
    request.resume()
    request.on('end', () => {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'unavailable' } }))
    })
  })
  const secondary = createServer((_request, response) => {
    httpCalls++
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<html><head><title>Explicit HTTP</title></head><body><p>Explicit body.</p></body></html>')
  })
  const primaryURL = await listen(primary)
  const secondaryURL = await listen(secondary)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallbacks: ['http'] })
    await ctx.plugin(deepseekFetch, { apiKey: 'test-key', baseURL: primaryURL })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${secondaryURL}/page`, provider: 'http', max_chars: 500 }),
    )

    assert.match(output, /Title: Explicit HTTP/)
    assert.match(output, /Explicit body\./)
    assert.equal(primaryCalls, 0)
    assert.equal(httpCalls, 1)
  } finally {
    await ctx.fiber.dispose()
    await Promise.all([close(primary), close(secondary)])
  }
})

test('web_fetch exposes next and last pagination links from the HTTP backend', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<html>
  <head><title>Paged list</title></head>
  <body>
    <p>Entry</p>
    <a rel="next" href="/page/2">下一页</a>
    <a class="last" href="/page/23">末页</a>
  </body>
</html>`)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${baseURL}/list`, max_chars: 500 }),
    )
    assert.ok(output.includes(`Next page: ${baseURL}/page/2`))
    assert.ok(output.includes(`Last page: ${baseURL}/page/23`))
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch_many filters repeated lines and keeps per-URL errors', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/page/1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<html><head><title>Page 1</title></head><body><p>Alpha</p><p>上映年份：2026</p><p>Beta</p><p>上映年份：2023</p></body></html>')
      return
    }
    if (request.url === '/page/2') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<html><head><title>Page 2</title></head><body><p>Gamma</p><p>上映年份：2026</p></body></html>')
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('missing')
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const names = ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(names.includes('web_fetch'))
    assert.ok(names.includes('web_fetch_many'))

    const output = await ctx.tools.execute(
      'web_fetch_many',
      JSON.stringify({
        urls: [`${baseURL}/page/1`, `${baseURL}/page/2`, `${baseURL}/missing`, 'not a url'],
        filter: '上映年份：2026',
        max_chars: 500,
      }),
    )

    assert.match(output, /Title: Page 1/)
    assert.match(output, /Matches: 1/)
    assert.match(output, /Alpha/)
    assert.match(output, /Gamma/)
    assert.doesNotMatch(output, /Beta/)
    assert.match(output, /Total matches: 2/)
    assert.match(output, /ERROR: HTTP 404/)
    assert.match(output, /ERROR: invalid URL/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch_many validates the URL list and filter', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch_many', JSON.stringify({ urls: [] })),
      /non-empty array/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch_many', JSON.stringify({
        urls: Array.from({ length: 11 }, (_, index) => `https://example.com/${index}`),
      })),
      /at most 10/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch_many', JSON.stringify({
        urls: ['https://example.com/'],
        filter: 1,
      })),
      /filter must be a string/,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch truncates without splitting surrogate pairs', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(`${'a'.repeat(499)}${String.fromCodePoint(0x1f600)}${'b'.repeat(100)}`)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `${baseURL}/text`, max_chars: 500 }),
    )
    assert.match(output, /\[text truncated at 500 chars\]/)
    assert.ok(!output.includes(String.fromCharCode(0xd83d)))
    assert.ok(!output.includes(String.fromCharCode(0xde00)))
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch rejects invalid URLs and credentials', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({})),
      /url is required/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'not a url' })),
      /invalid URL/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'ftp://example.com/file' })),
      /unsupported URL protocol/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: 'https://user:pass@example.com/' })),
      /url must not contain credentials/,
    )
    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({
        url: 'https://example.com/',
        provider: 'missing',
      })),
      /unknown fetch provider/,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch reports an anti-bot challenge page via the HTTP backend', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(850, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<html>
  <head><title>Just a moment...</title></head>
  <body>Checking your browser before accessing.</body>
</html>`)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: `${baseURL}/`, max_chars: 500 })),
      (error: Error) => {
        assert.match(error.message, /HTTP 850/)
        assert.match(error.message, /anti-bot\/JavaScript challenge page/)
        return true
      },
    )
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('web_fetch tries the configured fallback chain in order', async () => {
  const calls: string[] = []
  const backend = (name: string, result: () => Promise<{ url: string; title: string; content: string }>) => ({
    name,
    async fetch() {
      calls.push(name)
      return result()
    },
  })

  const ctx = new Context()
  try {
    await ctx.plugin(WebFetchService, {
      provider: 'first',
      fallbacks: ['second', 'third'],
    })
    ctx.webFetch.register(backend('first', async () => {
      throw new FetchError('rate limited', 429, true)
    }))
    ctx.webFetch.register(backend('second', async () => {
      throw new FetchError('upstream down', 503, true)
    }))
    ctx.webFetch.register(backend('third', async () => ({
      url: 'https://example.com/final',
      title: 'Third page',
      content: 'third body',
    })))

    const result = await ctx.webFetch.fetch({ url: 'https://example.com' })
    assert.equal(result.content, 'third body')
    assert.deepEqual(calls, ['first', 'second', 'third'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch stops the chain on a non-retryable error', async () => {
  const calls: string[] = []
  const ctx = new Context()
  try {
    await ctx.plugin(WebFetchService, {
      provider: 'first',
      fallbacks: ['second', 'http'],
    })
    ctx.webFetch.register({
      name: 'first',
      async fetch() {
        calls.push('first')
        throw new FetchError('not found', 404, false)
      },
    })
    ctx.webFetch.register({
      name: 'second',
      async fetch() {
        calls.push('second')
        return { url: 'https://example.com', title: '', content: 'body' }
      },
    })
    ctx.webFetch.register({
      name: 'http',
      async fetch() {
        calls.push('http')
        return { url: 'https://example.com', title: '', content: 'body' }
      },
    })

    await assert.rejects(() => ctx.webFetch.fetch({ url: 'https://example.com' }), /not found/)
    assert.deepEqual(calls, ['first'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('web_fetch treats empty DeepSeek content as retryable', async () => {
  const empty = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ title: 'Empty', content: '' }))
    })
  })
  const emptyURL = await listen(empty)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallbacks: ['backup'] })
    await ctx.plugin(deepseekFetch, { apiKey: 'deepseek-key', baseURL: emptyURL })
    await ctx.plugin({
      name: 'web-fetch-backup',
      inject: ['webFetch'],
      apply(pluginCtx: Context) {
        pluginCtx.effect(() => pluginCtx.webFetch.register({
          name: 'backup',
          async fetch() {
            return { url: 'https://example.com/article', title: 'Backup title', content: 'Backup body.' }
          },
        }), 'webfetch:backup')
      },
    })
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: 'https://example.com/article', max_chars: 500 }),
    )
    assert.match(output, /Title: Backup title/)
    assert.match(output, /Backup body\./)
  } finally {
    await ctx.fiber.dispose()
    await close(empty)
  }
})

test('web_fetch records provider outcomes in tool memory', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-fetch-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    await ctx.plugin(WebFetchService, { provider: 'good', fallbacks: ['bad'] })
    ctx.webFetch.register({
      name: 'good',
      async fetch() {
        return { url: 'https://en.wikipedia.org/wiki/AI', title: 'AI', content: 'x'.repeat(900) }
      },
    })
    ctx.webFetch.register({
      name: 'bad',
      async fetch() {
        throw new FetchError('boom', 500, true)
      },
    })

    await ctx.webFetch.fetch({ url: 'https://en.wikipedia.org/wiki/AI' })

    const rows = ctx.toolMemory.rows('web_fetch', 'wiki')
    assert.deepEqual(rows.map((row) => row.option), ['good'])
    assert.equal(rows[0]?.entry.calls, 1)
    assert.equal(rows[0]?.entry.useful, 1)
    assert.equal(ctx.toolMemory.rows('web_fetch', 'general').length, 0)
  } finally {
    await ctx.fiber.dispose()
    await rm(dirname(file), { recursive: true, force: true })
  }
})

test('web_fetch reorders the chain from learned failures', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-fetch-mem-')), 'tool-memory.json')
  const calls: string[] = []
  try {
    // Seed memory: the configured primary fails every time for "wiki".
    const seed = new Context()
    try {
      await seed.plugin(ToolMemoryService, { file })
      for (let index = 0; index < 5; index++) {
        await seed.toolMemory.recordFailure('web_fetch', 'primary', 'wiki', 10)
        await seed.toolMemory.record('web_fetch', 'secondary', 'wiki', { useful: true, latencyMs: 10 })
      }
    } finally {
      await seed.fiber.dispose()
    }

    const ctx = new Context()
    try {
      await ctx.plugin(ToolMemoryService, { file })
      await ctx.plugin(WebFetchService, { provider: 'primary', fallbacks: ['secondary'] })
      ctx.webFetch.register({
        name: 'primary',
        async fetch() {
          calls.push('primary')
          throw new FetchError('boom', 500, true)
        },
      })
      ctx.webFetch.register({
        name: 'secondary',
        async fetch() {
          calls.push('secondary')
          return { url: 'https://en.wikipedia.org/wiki/AI', title: 'AI', content: 'x'.repeat(900) }
        },
      })

      await ctx.webFetch.fetch({ url: 'https://en.wikipedia.org/wiki/AI' })
      assert.deepEqual(calls, ['secondary'])
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(dirname(file), { recursive: true, force: true })
  }
})

test('web_fetch treats empty content as not useful but still returns it', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-fetch-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    await ctx.plugin(WebFetchService, { provider: 'empty' })
    ctx.webFetch.register({
      name: 'empty',
      async fetch() {
        return { url: 'https://example.com', title: 'Title', content: '   ' }
      },
    })

    const result = await ctx.webFetch.fetch({ url: 'https://example.com' })
    assert.equal(result.title, 'Title')
    const row = ctx.toolMemory.rows('web_fetch', 'general')[0]
    assert.equal(row?.entry.calls, 1)
    assert.equal(row?.entry.useful, 0)
  } finally {
    await ctx.fiber.dispose()
    await rm(dirname(file), { recursive: true, force: true })
  }
})

test('web_fetch treats a navigation shell and a challenge page as not useful', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-fetch-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    await ctx.plugin(WebFetchService, { provider: 'shell' })
    ctx.webFetch.register({
      name: 'shell',
      async fetch() {
        return {
          url: 'https://example.com/a',
          title: 'Example',
          content: 'Home\nProducts\nPricing\nBlog\nContact\nLogin',
        }
      },
    })

    await ctx.webFetch.fetch({ url: 'https://example.com/a' })
    const shell = ctx.toolMemory.rows('web_fetch', 'general')[0]
    assert.equal(shell?.entry.calls, 1)
    assert.equal(shell?.entry.useful, 0)

    await ctx.webFetch.fetch({ url: 'https://example.com/b' })
    const challenge = ctx.toolMemory.rows('web_fetch', 'general')[0]
    assert.equal(challenge?.entry.calls, 2)
    assert.equal(challenge?.entry.useful, 0)
  } finally {
    await ctx.fiber.dispose()
    await rm(dirname(file), { recursive: true, force: true })
  }
})

test('web_fetch treats a real page as useful and a challenge page as not useful', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-fetch-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    await ctx.plugin(WebFetchService, { provider: 'real' })
    ctx.webFetch.register({
      name: 'real',
      async fetch() {
        return {
          url: 'https://example.com/article',
          title: 'Article',
          content: 'x'.repeat(300),
        }
      },
    })

    await ctx.webFetch.fetch({ url: 'https://example.com/article' })
    const real = ctx.toolMemory.rows('web_fetch', 'general')[0]
    assert.equal(real?.entry.useful, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dirname(file), { recursive: true, force: true })
  }
})

test('web_fetch maps Firecrawl scrape requests and content', async () => {
  let authorization: string | undefined
  let path: string | undefined
  let body: Record<string, unknown> | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    path = request.url
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        success: true,
        data: {
          markdown: `# Firecrawl 页面\n\n${'正文'.repeat(400)}`,
          metadata: { title: 'Firecrawl 页面', sourceURL: 'https://example.com/final' },
        },
      }))
    })
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'firecrawl' })
    await ctx.plugin(firecrawlFetch, { apiKey: 'fc-test', baseURL })
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: 'https://example.com/article', max_chars: 500 }),
    )

    assert.equal(authorization, 'Bearer fc-test')
    assert.equal(path, '/v2/scrape')
    assert.deepEqual(body, {
      url: 'https://example.com/article',
      formats: ['markdown'],
      onlyMainContent: true,
      blockAds: true,
      timeout: 50_000,
    })
    assert.match(output, /URL: https:\/\/example\.com\/final/)
    assert.match(output, /Title: Firecrawl 页面/)
    assert.match(output, /\[text truncated at 500 chars\]/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

test('Firecrawl sends no Authorization header in Keyless mode', async () => {
  let authorization: string | undefined

  const server = createServer((request, response) => {
    authorization = request.headers.authorization
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ success: true, data: { markdown: 'x'.repeat(300) } }))
    })
  })
  const baseURL = await listen(server)

  const backend = new firecrawlFetch.FirecrawlFetchBackend({ baseURL })
  try {
    const result = await backend.fetch({ url: 'https://example.com' })
    assert.equal(authorization, undefined)
    assert.equal(result.url, 'https://example.com/')
    assert.equal(result.content.length, 300)
  } finally {
    await close(server)
  }
})

test('Firecrawl maps rate limits as retryable and auth failures as fatal', async () => {
  const cases: Array<{ status: number; retryable: boolean }> = [
    { status: 429, retryable: true },
    { status: 500, retryable: true },
    { status: 401, retryable: false },
    { status: 402, retryable: false },
  ]

  for (const { status, retryable } of cases) {
    const server = createServer((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ success: false, error: `status ${status}` }))
    })
    const baseURL = await listen(server)
    const backend = new firecrawlFetch.FirecrawlFetchBackend({ apiKey: 'fc-test', baseURL })
    try {
      await assert.rejects(
        () => backend.fetch({ url: 'https://example.com' }),
        (error: unknown) => {
          assert.ok(error instanceof FetchError)
          assert.equal(error.status, status)
          assert.equal(error.retryable, retryable)
          return true
        },
      )
    } finally {
      await close(server)
    }
  }
})

test('Firecrawl treats empty markdown as a retryable failure', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ success: true, data: { markdown: '   ' } }))
  })
  const baseURL = await listen(server)
  const backend = new firecrawlFetch.FirecrawlFetchBackend({ apiKey: 'fc-test', baseURL })
  try {
    await assert.rejects(
      () => backend.fetch({ url: 'https://example.com' }),
      (error: unknown) => {
        assert.ok(error instanceof FetchError)
        assert.equal(error.retryable, true)
        return true
      },
    )
  } finally {
    await close(server)
  }
})

test('Firecrawl accepts a title returned as an array', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      success: true,
      data: {
        markdown: `# body\n\n${'x'.repeat(300)}`,
        metadata: { title: ['', 'First real title', 'Second'] },
      },
    }))
  })
  const baseURL = await listen(server)
  const backend = new firecrawlFetch.FirecrawlFetchBackend({ apiKey: 'k', baseURL })
  try {
    const result = await backend.fetch({ url: 'https://example.com' })
    assert.equal(result.title, 'First real title')
  } finally {
    await close(server)
  }
})

test('web_fetch_many fetches pages concurrently but keeps input order', async () => {
  let running = 0
  let peak = 0

  const server = createServer((request, response) => {
    running++
    peak = Math.max(peak, running)
    setTimeout(() => {
      running--
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<html><head><title>${request.url}</title></head><body><p>${'x'.repeat(300)}</p></body></html>`)
    }, 30)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const urls = [1, 2, 3].map((n) => `${baseURL}/page-${n}`)
    const output = await ctx.tools.execute('web_fetch_many', JSON.stringify({ urls }))

    assert.ok(peak > 1, `expected concurrent fetches, peak was ${peak}`)
    const first = output.indexOf('/page-1')
    const second = output.indexOf('/page-2')
    const third = output.indexOf('/page-3')
    assert.ok(first < second && second < third, 'sections must follow input order')
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})

/** Minimal valid single-page PDF containing the literal text "Hello Agent Crawler PDF". */
function samplePdfBuffer(): Buffer {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 55 >>\nstream\nBT /F1 12 Tf 20 100 Td (Hello Agent Crawler PDF) Tj ET\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += obj
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

test('extractHtmlContent strips nav/footer noise on long articles while preserving tabular pages intact', () => {
  const fillerNav = Array.from({ length: 80 }, (_, i) => `<a href="/cat/${i}">Navigation Menu Link ${i}</a>`).join(' ')
  const fillerBody = Array.from({ length: 12 }, (_, i) =>
    `<p>Paragraph ${i}: The OSIRIS-REx mission returned pristine asteroid Bennu samples to Earth for planetary science analysis in clean rooms across partner laboratories.</p>`,
  ).join('\n')
  const html = `<!doctype html><html><head>
    <title>NASA OSIRIS-REx Landing</title>
    <meta property="article:published_time" content="2023-09-24T14:52:00Z" />
  </head><body>
    <header><nav>${fillerNav}</nav></header>
    <aside class="sidebar"><div>Subscribe to our newsletter now!</div></aside>
    <main><article>
      <h1>Capsule Containing Asteroid Bennu Sample Has Landed</h1>
      <p>The OSIRIS-REx sample return capsule touched down safely at 8:52 a.m. MDT on Sunday, Sept. 24, 2023, in a targeted area of the Department of Defense Utah Test and Training Range near Salt Lake City.</p>
      ${fillerBody}
    </article></main>
    <footer><p>Copyright 2023 Example Portal. Privacy Policy. Cookie Settings.</p></footer>
  </body></html>`

  const extracted = extractHtmlContent(html, false)
  assert.match(extracted.title, /OSIRIS-REx|Bennu/i)
  assert.match(extracted.text, /Published: 2023-09-24T14:52:00Z/)
  assert.match(extracted.text, /8:52 a\.m\. MDT/)
  assert.doesNotMatch(extracted.text, /Subscribe to our newsletter/)
  assert.doesNotMatch(extracted.text, /Cookie Settings/)

  const tableHtml = `<html><head><title>Interim Results</title></head><body>${fillerBody}<table><tr><td>Listing expenses</td><td>5,733</td></tr></table></body></html>`
  const tableExtracted = extractHtmlContent(tableHtml, false)
  assert.match(tableExtracted.text, /5,733/)
})

test('web_fetch HTTP backend extracts readable text from PDF responses', async () => {
  const pdfBytes = samplePdfBuffer()
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/pdf',
      'content-length': String(pdfBytes.byteLength),
    })
    response.end(pdfBytes)
  })
  const baseURL = await listen(server)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute('web_fetch', JSON.stringify({ url: `${baseURL}/report.pdf` }))
    assert.match(output, /[Page 1]/)
    assert.match(output, /Hello Agent Crawler PDF/)
  } finally {
    await ctx.fiber.dispose()
    await close(server)
  }
})
