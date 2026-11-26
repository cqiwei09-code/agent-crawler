import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmService } from '../src/core/llm/index.ts'
import * as seed from '../src/plugins/providers/seed/index.ts'

test('seed provider maps an OpenAI-compatible response', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      choices: [{ message: { content: 'seed answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(seed, {
      apiKey: 'test-key',
      baseURL: `http://127.0.0.1:${address.port}`,
    })

    const result = await ctx.llm.complete({
      provider: 'seed',
      model: 'seed-test',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'user' },
      })],
    })

    assert.deepEqual(result.message.content, [{ type: 'text', text: 'seed answer' }])
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('provider replaces lone surrogates before sending JSON', async () => {
  let rawBody = ''
  const server = createServer((request, response) => {
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { rawBody += chunk })
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(seed, {
      apiKey: 'test-key',
      baseURL: `http://127.0.0.1:${address.port}`,
    })

    const loneHigh = String.fromCharCode(0xd83d)
    await ctx.llm.complete({
      provider: 'seed',
      model: 'seed-test',
      messages: [createUserMessage({
        content: [{ type: 'text', text: `bad ${loneHigh} text` }],
        source: { kind: 'user' },
      })],
    })

    assert.ok(!rawBody.includes('\\ud83d'))
    assert.ok(rawBody.includes(`bad ${String.fromCharCode(0xfffd)} text`))
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
