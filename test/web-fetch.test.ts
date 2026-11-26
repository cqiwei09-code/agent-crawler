import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import * as deepseekFetch from '../src/plugins/web-fetch/backends/deepseek.ts'
import * as httpFetch from '../src/plugins/web-fetch/backends/http.ts'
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
  } finally {
    await ctx.fiber.dispose()
  }
})

test('live: web_fetch extracts the Baidu title and body via the HTTP backend', async () => {
  const url = 'https://www.baidu.com/'
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url, max_chars: 2000 }),
    )
    console.log('baidu extraction:\n' + output)
    assert.match(output, /URL: https:\/\/www\.baidu\.com\//)
    assert.match(output, /Title: 百度一下/)
    assert.match(output, /关于百度/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('live: web_fetch reports the ncat1 anti-bot challenge via the HTTP backend', async () => {
  const url = 'https://www.ncat1.app/'
  const response = await fetch(url, {
    headers: {
      'user-agent': 'AgentCrawler/0.1',
      accept: 'text/html,application/xhtml+xml',
    },
  })
  const html = await response.text()
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '(none)'

  console.log(`source URL: ${url}`)
  console.log(`HTTP status: ${response.status}`)
  console.log(`final URL: ${response.url}`)
  console.log(`content-type: ${response.headers.get('content-type')}`)
  console.log(`body bytes: ${Buffer.byteLength(html)}`)
  console.log(`response title: ${title}`)

  assert.equal(response.status, 850)

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(WebFetchService, { provider: 'http' })
    await ctx.plugin(httpFetch)
    await ctx.plugin(webFetchTool)

    await assert.rejects(
      () => ctx.tools.execute('web_fetch', JSON.stringify({ url, max_chars: 6000 })),
      (error: Error) => {
        console.log(`web_fetch error: ${error.message}`)
        assert.match(error.message, /HTTP 850/)
        assert.match(error.message, /anti-bot\/JavaScript challenge page/)
        return true
      },
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
