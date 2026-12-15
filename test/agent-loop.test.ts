import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentLoop } from '../src/core/agent-loop/index.ts'
import { AgentService } from '../src/core/agent/index.ts'
import { LlmService, ToolCallId } from '../src/core/llm/index.ts'
import type { ContentBlock, Message } from '../src/core/llm/index.ts'
import { SessionStore } from '../src/core/session/index.ts'
import { SystemPrompt } from '../src/core/system-prompt/index.ts'
import { ToolRegistry } from '../src/core/tools/registry.ts'

/** Visible text of one message, ignoring tool-call blocks. */
function textOf(message: Message): string {
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

test('agent loop sends the tool result back to the model', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-model' })

    let requests = 0
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(request) {
        requests++
        if (requests === 1) {
          assert.ok(request.tools?.some((tool) => tool.name === 'echo'))
          return {
            content: [{
              type: 'tool-call',
              id: ToolCallId('call-1'),
              name: 'echo',
              arguments: '{"text":"hello"}',
            }],
            finishReason: { kind: 'tool-calls' },
          }
        }

        const toolResult = request.messages.findLast((message) => message.role === 'tool')
        assert.equal(toolResult?.role, 'tool')
        if (toolResult?.role !== 'tool') throw new Error('tool result was not sent back')
        assert.deepEqual(toolResult.content, [{ type: 'text', text: 'echo:hello' }])
        return {
          content: [{ type: 'text', text: 'final answer' }],
          finishReason: { kind: 'stop' },
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        }
      },
    })

    ctx.tools.register({
      name: 'echo',
      description: 'Echo text.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      async execute(args) {
        return `echo:${(args as { text: string }).text}`
      },
    })

    const progress: string[] = []
    const answer = await ctx.agent.run('test topic', {
      onToolCall: (name) => progress.push(`call:${name}`),
      onToolResult: (_name, result) => progress.push(`result:${result}`),
    })

    assert.equal(answer, 'final answer')
    assert.equal(requests, 2)
    assert.deepEqual(progress, ['call:echo', 'result:echo:hello'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('agent loop injects the current date into the system prompt', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-model' })

    let systemText = ''
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(request) {
        const system = request.messages.find((message) => message.role === 'system')
        systemText = system ? textOf(system) : ''
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { kind: 'stop' },
        }
      },
    })

    await ctx.agent.run('今天几号', {})
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    assert.match(systemText, new RegExp(`当前日期：${today}`))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('agent conversation keeps history across questions', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-model' })

    const transcripts: string[][] = []
    ctx.llm.registerAdapter({
      provider: 'mock',
      async complete(request) {
        transcripts.push(request.messages.map((message) => `${message.role}:${textOf(message)}`))
        return {
          content: [{ type: 'text', text: `answer ${transcripts.length}` }],
          finishReason: { kind: 'stop' },
        }
      },
    })

    const conversation = ctx.agent.open()
    assert.equal(ctx.sessions.list().length, 1)

    assert.equal(await conversation.ask('first'), 'answer 1')
    assert.equal(await conversation.ask('second'), 'answer 2')

    // The second request sees the first exchange in derived history.
    assert.deepEqual(transcripts[1]?.slice(1), [
      'user:first',
      'assistant:answer 1',
      'user:second',
    ])

    conversation.close()
    assert.equal(ctx.sessions.list().length, 0)
    await assert.rejects(conversation.ask('third'), /closed/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('ask attaches queued images to the user message', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { AgentLoop } = await import('../src/core/agent-loop/index.ts')
  const { LlmService } = await import('../src/core/llm/index.ts')
  const { SessionStore } = await import('../src/core/session/index.ts')
  const { SystemPrompt } = await import('../src/core/system-prompt/index.ts')
  const { ToolRegistry } = await import('../src/core/tools/registry.ts')

  let seen: Array<{ role: string; content: unknown }> = []
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)

    // Capture the request the loop sends.
    const original = ctx.llm.complete.bind(ctx.llm)
    ;(ctx.llm as unknown as { complete: typeof original }).complete = async (request) => {
      seen = request.messages.map((m) => ({ role: m.role, content: m.content }))
      return original(request)
    }
    ctx.llm.registerAdapter({
      provider: 'fake',
      async complete() {
        return { content: [{ type: 'text', text: 'ok' }], finishReason: { kind: 'stop' } }
      },
    })

    const conversation = ctx.agentLoop.open({ provider: 'fake', model: 'm' })
    try {
      await conversation.ask('what is this', {
        images: [{
          attachmentId: 'sha256:' + 'a'.repeat(64) as never,
          mediaType: 'image/png',
          bytes: 4,
          width: 1,
          height: 1,
        }],
      })
    } finally {
      conversation.close()
    }

    const user = seen.find((m) => m.role === 'user')
    const blocks = user?.content as Array<Record<string, unknown>>
    assert.equal(blocks[0]?.type, 'text')
    assert.equal(blocks[1]?.type, 'image')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('independent tool calls in one turn run concurrently', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)

    let round = 0
    ctx.llm.registerAdapter({
      provider: 'fake',
      async complete() {
        round++
        if (round === 1) {
          return {
            content: [
              { type: 'tool-call', id: ToolCallId('a'), name: 'slow', arguments: '{}' },
              { type: 'tool-call', id: ToolCallId('b'), name: 'slow', arguments: '{}' },
            ],
            finishReason: { kind: 'tool-calls' as const },
          }
        }
        return { content: [{ type: 'text', text: 'done' }], finishReason: { kind: 'stop' as const } }
      },
    })

    let running = 0
    let peak = 0
    ctx.tools.register({
      name: 'slow',
      description: 'sleeps briefly',
      parameters: { type: 'object' },
      async execute() {
        running++
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 30))
        running--
        return 'ok'
      },
    })

    const answer = await ctx.agentLoop.run('go', { provider: 'fake', model: 'm' })
    assert.equal(answer, 'done')
    // Serial execution would never exceed 1 concurrent tool.
    assert.equal(peak, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})
