import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../packages/tools/src/registry.ts'
import * as webFetch from '../packages/tools/src/web-fetch.ts'

/** Create a minimal context with only the fetch tool loaded. */
async function createFetchContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(webFetch)
  return ctx
}

test('web_fetch extracts the title and body from HTML', async () => {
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

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = await createFetchContext()
  try {
    const output = await ctx.tools.execute(
      'web_fetch',
      JSON.stringify({ url: `http://127.0.0.1:${address.port}/`, max_chars: 500 }),
    )
    assert.match(output, /Title: Fixture & Title/)
    assert.match(output, /Hello/)
    assert.match(output, /Body text & more\./)
    assert.doesNotMatch(output, /ignoreMe/)
    console.log('local fixture extraction:\n' + output)
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('live: web_fetch extracts the Baidu title and body', async () => {
  const url = 'https://www.baidu.com/'
  const ctx = await createFetchContext()
  try {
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

test('live: web_fetch reports the ncat1 anti-bot challenge', async () => {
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

  const ctx = await createFetchContext()
  try {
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
