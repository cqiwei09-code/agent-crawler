import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import * as deepseekFetch from '../src/plugins/web-fetch/backends/deepseek.ts'
import * as serperFetch from '../src/plugins/web-fetch/backends/serper.ts'
import * as tavilyFetch from '../src/plugins/web-fetch/backends/tavily.ts'
import * as httpFetch from '../src/plugins/web-fetch/http.ts'
import { FallbackFetchBackend } from '../src/plugins/web-fetch/fallback.ts'
import { WebFetchService } from '../src/plugins/web-fetch/service.ts'
import * as webFetchTool from '../src/plugins/web-fetch/tool.ts'
import { FetchError } from '../src/plugins/web-fetch/types.ts'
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
    await ctx.plugin(WebFetchService, { provider: 'tavily', fallback: 'http' })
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
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallback: 'http' })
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

test('web_fetch reports DeepSeek 404 without trying the fallback', async () => {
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
    response.end('<title>Should not be used</title>')
  })
  const primaryURL = await listen(primary)
  const secondaryURL = await listen(secondary)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallback: 'http' })
    await ctx.plugin(deepseekFetch, { apiKey: 'test-key', baseURL: primaryURL })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url: `${secondaryURL}/page` })),
      (error: Error) => {
        assert.ok(error instanceof FetchError)
        assert.equal(error.status, 404)
        assert.equal(error.retryable, false)
        assert.match(error.message, /no readable content/)
        return true
      },
    )
    assert.equal(primaryCalls, 1)
    assert.equal(secondaryCalls, 0)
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
  const backend = new FallbackFetchBackend({
    name: 'primary',
    async fetch() {
      throw new FetchError('unauthorized', 401, false)
    },
  }, secondary)

  await assert.rejects(() => backend.fetch({ url: 'https://example.com' }), /unauthorized/)
  assert.equal(secondaryCalls, 0)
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
    await ctx.plugin(WebFetchService, { provider: 'deepseek', fallback: 'http' })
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
