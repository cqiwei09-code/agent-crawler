import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import { BrowseError, BrowseService } from '../src/plugins/firecrawl-browse/service.ts'
import * as browseTool from '../src/plugins/firecrawl-browse/tool.ts'

interface Request {
  method: string
  path: string
  body?: Record<string, unknown>
}

/** Start a fake interact API and record requests. */
async function fakeApi(
  handler: (request: Request) => { status?: number; body: unknown },
): Promise<{ baseURL: string; requests: Request[]; close: () => void }> {
  const requests: Request[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { raw += chunk })
    req.on('end', () => {
      const entry: Request = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        ...(raw === '' ? {} : { body: JSON.parse(raw) as Record<string, unknown> }),
      }
      requests.push(entry)
      const reply = handler(entry)
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { baseURL: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
}

test('open creates a session and keeps its live view urls', async () => {
  const api = await fakeApi(() => ({
    body: {
      success: true,
      id: 'sess-1',
      liveViewUrl: 'https://live.example/view/1',
      interactiveLiveViewUrl: 'https://live.example/take/1',
      expiresAt: '2026-12-10T00:00:00Z',
    },
  }))
  try {
    const ctx = new Context()
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    const session = await ctx.browse.open({ profile: 'douyin', ttl: 600 })

    assert.equal(session.id, 'sess-1')
    assert.equal(session.interactiveLiveViewUrl, 'https://live.example/take/1')
    const create = api.requests[0]
    assert.equal(create?.method, 'POST')
    assert.equal(create?.path, '/v2/interact')
    assert.deepEqual(create?.body, { ttl: 600, profile: { name: 'douyin', saveChanges: true } })
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('run executes code and returns stdout', async () => {
  const api = await fakeApi((request) => {
    if (request.path.endsWith('/execute')) {
      return { body: { success: true, stdout: 'hello', stderr: '', exitCode: 0 } }
    }
    return { body: { success: true, id: 'sess-1' } }
  })
  try {
    const ctx = new Context()
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    const session = await ctx.browse.open()

    const result = await ctx.browse.run(session.id, {
      type: 'code',
      code: 'console.log("hello")',
    })

    assert.equal(result.output, 'hello')
    const execute = api.requests.find((r) => r.path.endsWith('/execute'))
    assert.equal(execute?.body?.['language'], 'node')
    assert.equal(execute?.body?.['code'], 'console.log("hello")')
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('a goto action navigates and reports the title', async () => {
  const api = await fakeApi((request) => {
    if (request.path.endsWith('/execute')) {
      return { body: { success: true, stdout: 'Page title' } }
    }
    return { body: { success: true, id: 'sess-1' } }
  })
  try {
    const ctx = new Context()
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    const session = await ctx.browse.open()
    const result = await ctx.browse.run(session.id, { type: 'goto', url: 'https://example.com' })

    assert.equal(result.output, 'Page title')
    const execute = api.requests.find((r) => r.path.endsWith('/execute'))
    assert.match(String(execute?.body?.['code']), /page\.goto\("https:\/\/example\.com"/)
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('execution errors surface as ERROR text', async () => {
  const api = await fakeApi((request) => {
    if (request.path.endsWith('/execute')) {
      return { body: { success: false, error: 'element not found' } }
    }
    return { body: { success: true, id: 'sess-1' } }
  })
  try {
    const ctx = new Context()
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    const session = await ctx.browse.open()
    const result = await ctx.browse.run(session.id, { type: 'code', code: 'bad()' })
    assert.equal(result.output, 'ERROR: element not found')
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('close deletes the session and forgets it', async () => {
  const api = await fakeApi((request) => (
    request.method === 'DELETE'
      ? { body: { success: true } }
      : { body: { success: true, id: 'sess-1' } }
  ))
  try {
    const ctx = new Context()
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    const session = await ctx.browse.open()
    await ctx.browse.close(session.id)

    assert.deepEqual(ctx.browse.list(), [])
    assert.ok(api.requests.some((r) => r.method === 'DELETE' && r.path === '/v2/interact/sess-1'))
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('a missing key fails fast', async () => {
  const ctx = new Context()
  await ctx.plugin(BrowseService, {})
  await assert.rejects(() => ctx.browse.open(), (error: unknown) => {
    assert.ok(error instanceof BrowseError)
    assert.equal(error.retryable, false)
    return true
  })
  await ctx.fiber.dispose()
})

test('rate limits are retryable and auth failures are not', async () => {
  for (const [status, retryable] of [[429, true], [500, true], [401, false]] as const) {
    const api = await fakeApi(() => ({ status, body: { error: `status ${status}` } }))
    try {
      const ctx = new Context()
      await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
      await assert.rejects(() => ctx.browse.open(), (error: unknown) => {
        assert.ok(error instanceof BrowseError)
        assert.equal(error.status, status)
        assert.equal(error.retryable, retryable)
        return true
      })
      await ctx.fiber.dispose()
    } finally {
      api.close()
    }
  }
})

test('the tool opens a session, runs actions and closes on request', async () => {
  const api = await fakeApi((request) => {
    if (request.path.endsWith('/execute')) return { body: { success: true, stdout: 'ok' } }
    if (request.method === 'DELETE') return { body: { success: true } }
    return { body: { success: true, id: 'sess-9', interactiveLiveViewUrl: 'https://live/take' } }
  })
  try {
    const ctx = new Context()
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(BrowseService, { apiKey: 'k', baseURL: api.baseURL })
    await ctx.plugin(browseTool)

    const output = await ctx.tools.execute('browse_interact', JSON.stringify({
      profile: 'douyin',
      actions: [
        { type: 'goto', url: 'https://www.douyin.com/video/1' },
        { type: 'text' },
      ],
      close: true,
    }))

    assert.match(output, /Take over \(for login\): https:\/\/live\/take/)
    assert.match(output, /Session: sess-9/)
    assert.match(output, /\[0\] goto/)
    assert.match(output, /\[1\] text/)
    assert.match(output, /Session closed; profile saved/)
    await ctx.fiber.dispose()
  } finally {
    api.close()
  }
})

test('the tool rejects malformed actions', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(BrowseService, { apiKey: 'k' })
    await ctx.plugin(browseTool)

    await assert.rejects(
      () => ctx.tools.execute('browse_interact', JSON.stringify({ actions: [] })),
      /non-empty array/,
    )
    await assert.rejects(
      () => ctx.tools.execute('browse_interact', JSON.stringify({ actions: [{ type: 'goto' }] })),
      /url is required/,
    )
    await assert.rejects(
      () => ctx.tools.execute('browse_interact', JSON.stringify({ actions: [{ type: 'wat' }] })),
      /must be goto, text or code/,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
