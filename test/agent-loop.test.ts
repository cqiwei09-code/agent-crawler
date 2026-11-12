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
