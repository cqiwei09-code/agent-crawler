import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createToolResultMessage, createUserMessage, LlmService } from '../src/core/llm/index.ts'
import { GeminiAdapter } from '../src/plugins/providers/gemini.ts'
import { OpenAIResponsesAdapter } from '../src/plugins/providers/openai-responses.ts'

/** Start a local server and return its base URL. */
async function listen(handler: (body: Record<string, unknown>) => unknown): Promise<{ baseURL: string; close: () => void; last: () => Record<string, unknown> | undefined }> {
  let last: Record<string, unknown> | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      last = raw === '' ? undefined : JSON.parse(raw) as Record<string, unknown>
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(handler(last ?? {})))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    baseURL: `http://127.0.0.1:${address.port}`,
    close: () => server.close(),
    last: () => last,
  }
}

test('Responses API sends input items and parses output_text', async () => {
  const server = await listen(() => ({
    status: 'completed',
    output: [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hello from responses' }],
    }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  }))

  try {
    const adapter = new OpenAIResponsesAdapter({
      provider: 'openai-responses',
      label: 'OpenAI Responses',
      apiKey: 'test-key',
      baseURL: server.baseURL,
    })

    const result = await adapter.complete({
      provider: 'openai-responses',
      model: 'gpt-test',
      messages: [
        createSystemMessage('be brief'),
        createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
      ],
    })

    const body = server.last()
    assert.equal(body?.['model'], 'gpt-test')
    const input = body?.['input'] as Array<Record<string, unknown>>
    assert.equal(input[0]?.['role'], 'system')
    assert.equal(input[1]?.['role'], 'user')
    assert.deepEqual(result.content, [{ type: 'text', text: 'hello from responses' }])
    assert.equal(result.usage?.inputTokens, 3)
  } finally {
    server.close()
  }
})

test('Responses API maps function_call output to a tool-call block', async () => {
  const server = await listen(() => ({
    status: 'completed',
    output: [{
      type: 'function_call',
      call_id: 'call_1',
      name: 'web_search',
      arguments: '{"query":"x"}',
    }],
  }))

  try {
    const adapter = new OpenAIResponsesAdapter({
      provider: 'openai-responses',
      label: 'OpenAI Responses',
      apiKey: 'k',
      baseURL: server.baseURL,
    })
    const result = await adapter.complete({
      provider: 'openai-responses',
      model: 'm',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'search' }], source: { kind: 'user' } })],
      tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object' } }],
    })

    assert.equal(result.content[0]?.type, 'tool-call')
    assert.equal(result.finishReason.kind, 'tool-calls')
    const tools = server.last()?.['tools'] as Array<Record<string, unknown>>
    assert.equal(tools[0]?.['type'], 'function')
    assert.equal(tools[0]?.['name'], 'web_search')
  } finally {
    server.close()
  }
})

test('Responses API sends tool results as function_call_output', async () => {
  const server = await listen(() => ({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
  }))

  try {
    const adapter = new OpenAIResponsesAdapter({
      provider: 'openai-responses',
      label: 'OpenAI Responses',
      apiKey: 'k',
      baseURL: server.baseURL,
    })
    const { createAssistantMessage } = await import('../src/core/llm/index.ts')
    await adapter.complete({
      provider: 'openai-responses',
      model: 'm',
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'tool-call', id: 'call_1' as never, name: 'web_search', arguments: '{}' }],
          source: { provider: 'p', model: 'm' },
        }),
        createToolResultMessage({ callId: 'call_1' as never, content: [{ type: 'text', text: 'result' }], isError: false }),
      ],
    })

    const input = server.last()?.['input'] as Array<Record<string, unknown>>
    const call = input.find((item) => item['type'] === 'function_call')
    const output = input.find((item) => item['type'] === 'function_call_output')
    assert.equal(call?.['call_id'], 'call_1')
    assert.equal(output?.['call_id'], 'call_1')
    assert.equal(output?.['output'], 'result')
  } finally {
    server.close()
  }
})

test('Gemini sends contents with parts and parses text', async () => {
  const server = await listen(() => ({
    candidates: [{ content: { parts: [{ text: 'hello from gemini' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
  }))

  try {
    const adapter = new GeminiAdapter({
      provider: 'gemini',
      label: 'Gemini',
      apiKey: 'g-key',
      baseURL: server.baseURL,
    })
    const result = await adapter.complete({
      provider: 'gemini',
      model: 'gemini-test',
      messages: [
        createSystemMessage('be brief'),
        createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
      ],
    })

    const body = server.last()
    const contents = body?.['contents'] as Array<Record<string, unknown>>
    assert.equal(contents[0]?.['role'], 'user')
    const parts = contents[0]?.['parts'] as Array<Record<string, unknown>>
    assert.equal(parts[0]?.['text'], 'hi')
    assert.deepEqual(body?.['systemInstruction'], { parts: [{ text: 'be brief' }] })
    assert.deepEqual(result.content, [{ type: 'text', text: 'hello from gemini' }])
    assert.equal(result.usage?.inputTokens, 4)
  } finally {
    server.close()
  }
})

test('Gemini maps functionCall to a tool-call and uses functionDeclarations', async () => {
  const server = await listen(() => ({
    candidates: [{
      content: { parts: [{ functionCall: { name: 'web_search', args: { query: 'x' } } }] },
      finishReason: 'STOP',
    }],
  }))

  try {
    const adapter = new GeminiAdapter({
      provider: 'gemini',
      label: 'Gemini',
      apiKey: 'k',
      baseURL: server.baseURL,
    })
    const result = await adapter.complete({
      provider: 'gemini',
      model: 'm',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'search' }], source: { kind: 'user' } })],
      tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object' } }],
    })

    const block = result.content[0]
    assert.equal(block?.type, 'tool-call')
    assert.equal(block?.type === 'tool-call' ? block.name : '', 'web_search')
    assert.equal(block?.type === 'tool-call' ? block.arguments : '', '{"query":"x"}')
    assert.equal(result.finishReason.kind, 'tool-calls')

    const tools = server.last()?.['tools'] as Array<Record<string, unknown>>
    const declarations = tools[0]?.['functionDeclarations'] as Array<Record<string, unknown>>
    assert.equal(declarations[0]?.['name'], 'web_search')
  } finally {
    server.close()
  }
})

test('Gemini pairs a functionResponse with the call name', async () => {
  const server = await listen(() => ({
    candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
  }))

  try {
    const adapter = new GeminiAdapter({
      provider: 'gemini',
      label: 'Gemini',
      apiKey: 'k',
      baseURL: server.baseURL,
    })
    const { createAssistantMessage } = await import('../src/core/llm/index.ts')
    await adapter.complete({
      provider: 'gemini',
      model: 'm',
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'tool-call', id: 'call_1' as never, name: 'web_search', arguments: '{}' }],
          source: { provider: 'p', model: 'm' },
        }),
        createToolResultMessage({ callId: 'call_1' as never, content: [{ type: 'text', text: 'result' }], isError: false }),
      ],
    })

    const contents = server.last()?.['contents'] as Array<Record<string, unknown>>
    const responseTurn = contents.find((c) => {
      const parts = c['parts'] as Array<Record<string, unknown>>
      return parts.some((p) => 'functionResponse' in p)
    })
    const parts = responseTurn?.['parts'] as Array<Record<string, unknown>>
    const fn = parts.find((p) => 'functionResponse' in p)?.['functionResponse'] as Record<string, unknown>
    assert.equal(fn['name'], 'web_search')
  } finally {
    server.close()
  }
})

test('the Responses and Gemini adapters register on ctx.llm', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    const responses = await import('../src/plugins/providers/openai-responses-provider/index.ts')
    const gemini = await import('../src/plugins/providers/gemini-provider/index.ts')
    await ctx.plugin(responses, { apiKey: 'k' })
    await ctx.plugin(gemini, { apiKey: 'k' })
    assert.ok(ctx.llm !== undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})
