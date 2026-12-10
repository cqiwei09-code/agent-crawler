import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { admitEncodedImages } from '../src/plugins/attachment/index.ts'
import { LocalAttachmentStore } from '../src/plugins/attachment/store.ts'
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

test('an image block becomes an OpenAI image_url content part', async () => {
  let body: { messages?: Array<{ role: string; content: unknown }> } | undefined

  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const root = await mkdtemp(join(tmpdir(), 'crawler-provider-attach-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(LocalAttachmentStore, { root })
    await ctx.plugin(seed, { apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}` })

    // A real 1x1 PNG so the attachment store can verify the bytes.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    )
    const [ref] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: png.toString('base64') },
    ])
    const message = createUserMessage({
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image', attachment: ref as never },
      ],
      source: { kind: 'user' },
    })

    await ctx.llm.complete({ provider: 'seed', model: 'm', messages: [message] })

    const content = body?.messages?.[0]?.content
    assert.ok(Array.isArray(content))
    assert.deepEqual(content[0], { type: 'text', text: 'what is this' })
    assert.deepEqual(content[1], {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${png.toString('base64')}` },
    })
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    server.close()
  }
})

test('a text-only message still sends a plain string', async () => {
  let body: { messages?: Array<{ content: unknown }> } | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(seed, { apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}` })
    await ctx.llm.complete({
      provider: 'seed',
      model: 'm',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })
    assert.equal(body?.messages?.[0]?.content, 'hi')
  } finally {
    await ctx.fiber.dispose()
    server.close()
  }
})

test('an image returned by a tool is attached to a following user message', async () => {
  let body: { messages?: Array<{ role: string; content: unknown }> } | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const root = await mkdtemp(join(tmpdir(), 'crawler-tool-image-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(LocalAttachmentStore, { root })
    await ctx.plugin(seed, { apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}` })

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    )
    const [ref] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: png.toString('base64') },
    ])

    const { createToolResultMessage } = await import('../src/core/llm/index.ts')
    const toolMessage = createToolResultMessage({
      callId: 'call-1' as never,
      content: [
        { type: 'text', text: 'Image: a.png' },
        { type: 'image', attachment: ref as never },
      ],
      isError: false,
    })

    await ctx.llm.complete({ provider: 'seed', model: 'm', messages: [toolMessage] })

    const messages = body?.messages ?? []
    assert.equal(messages[0]?.role, 'tool')
    assert.equal(messages[0]?.content, 'Image: a.png')
    assert.equal(messages[1]?.role, 'user')
    const parts = messages[1]?.content as Array<Record<string, unknown>>
    assert.equal(parts[1]?.type, 'image_url')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    server.close()
  }
})

test('images from several tool results follow every tool message of the turn', async () => {
  let body: { messages?: Array<{ role: string; content: unknown }> } | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      body = JSON.parse(raw)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')

  const root = await mkdtemp(join(tmpdir(), 'crawler-tool-images-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(LocalAttachmentStore, { root })
    await ctx.plugin(seed, { apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}` })

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    )
    const [ref] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: png.toString('base64') },
    ])

    const { createAssistantMessage, createToolResultMessage } = await import('../src/core/llm/message.ts')
    const toolMessage = (callId: string, name: string) => createToolResultMessage({
      callId: callId as never,
      content: [
        { type: 'text', text: `Image: ${name}` },
        { type: 'image', attachment: ref as never },
      ],
      isError: false,
    })
    const assistant = createAssistantMessage({
      content: [
        { type: 'tool-call', id: 'call-1' as never, name: 'read_image', arguments: '{}' },
        { type: 'tool-call', id: 'call-2' as never, name: 'read_image', arguments: '{}' },
      ],
      source: { provider: 'seed', model: 'm' },
    })

    await ctx.llm.complete({
      provider: 'seed',
      model: 'm',
      messages: [assistant, toolMessage('call-1', 'a.png'), toolMessage('call-2', 'b.png')],
    })

    const roles = (body?.messages ?? []).map((message) => message.role)
    // Both tool results must answer the assistant turn before the image user message.
    assert.deepEqual(roles, ['assistant', 'tool', 'tool', 'user'])
    const parts = body?.messages?.[3]?.content as Array<Record<string, unknown>>
    assert.equal(parts.filter((part) => part.type === 'image_url').length, 2)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    server.close()
  }
})
