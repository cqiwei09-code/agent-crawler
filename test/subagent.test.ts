import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../src/core/agent/index.ts'
import { AgentLoop, extractSearchUrls } from '../src/core/agent-loop/index.ts'
import { LlmService, ToolCallId } from '../src/core/llm/index.ts'
import type { ContentBlock, TokenUsage } from '../src/core/llm/index.ts'
import { SessionStore } from '../src/core/session/index.ts'
import { SystemPrompt } from '../src/core/system-prompt/index.ts'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import * as subagentPlugin from '../src/plugins/subagent/tool.ts'

async function createTestHost(
  responder: (req: { messages: readonly { role: string; content: readonly ContentBlock[] }[]; tools?: readonly { name: string }[]; toolChoice?: string }) => Promise<{ content: ContentBlock[]; usage?: TokenUsage }>,
) {
  const ctx = new Context()
  await ctx.plugin(LlmService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionStore)
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(AgentService, { provider: 'mock', model: 'mock-flash' })

  ctx.llm.registerAdapter({
    provider: 'mock',
    async complete(request) {
      const reply = await responder({
        messages: request.messages,
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      })
      return {
        content: reply.content,
        finishReason: { kind: reply.content.some((b) => b.type === 'tool-call') ? 'tool-calls' : 'stop' },
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      }
    },
  })

  return ctx
}

test('extractSearchUrls parses search snippet URLs and ignores unrelated text', () => {
  const sample = [
    '1. First Result',
    '   URL: https://example.org/a',
    '   Summary: hello',
    '2. Second Result',
    '   URL: https://example.com/b',
  ].join('\n')
  assert.deepEqual(extractSearchUrls(sample), ['https://example.org/a', 'https://example.com/b'])
})

test('AgentLoop stall monitor injects a pivot interrupt after 2 consecutive unproductive rounds', async () => {
  let llmCalls = 0
  const seenToolOutputs: string[] = []

  const ctx = await createTestHost(async ({ messages }) => {
    llmCalls++
    const last = messages[messages.length - 1]
    if (last?.role === 'tool') {
      const txt = last.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      seenToolOutputs.push(txt)
    }

    if (llmCalls === 1) {
      return {
        content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://blocked.example/1' }) }],
      }
    }
    if (llmCalls === 2) {
      return {
        content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'web_fetch', arguments: JSON.stringify({ url: 'https://other.example/2' }) }],
      }
    }
    return {
      content: [{ type: 'text', text: '已切换角度完成核查' }],
    }
  })

  try {
    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock fetch',
      parameters: { type: 'object' },
      async execute() {
        throw new Error('HTTP 403 Forbidden')
      },
    })

    const answer = await ctx.agent.run('查一下被 403 拦截的信息', { maxRounds: 6 })
    assert.equal(answer, '已切换角度完成核查')
    assert.equal(seenToolOutputs.length, 2)
    assert.doesNotMatch(seenToolOutputs[0]!, /监控打断/)
    assert.match(seenToolOutputs[1]!, /监控打断/)
    assert.match(seenToolOutputs[1]!, /换角度思考/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop abortOnStall prunes unproductive subagent after 2 rounds without running rounds 3-4', async () => {
  let llmCalls = 0
  let stallAbortedAt: number | undefined

  const ctx = await createTestHost(async ({ toolChoice }) => {
    llmCalls++
    if (toolChoice === 'none') {
      return { content: [{ type: 'text', text: '止损收束摘要' }] }
    }
    return {
      content: [{
        type: 'tool-call',
        id: ToolCallId(`s${llmCalls}`),
        name: 'web_search',
        arguments: JSON.stringify({ query: `same-rut-${llmCalls}` }),
      }],
    }
  })

  try {
    ctx.tools.register({
      name: 'web_search',
      description: 'mock search returning identical URL every time',
      parameters: { type: 'object' },
      async execute() {
        return '1. Same Old Result\n   URL: https://same.example/page\n   Summary: nothing new'
      },
    })

    // Round 1 discovers 1 new URL (progress = true); Round 2 & Round 3 return 0 new URLs -> stallStreak hits 2 at Round 3!
    const answer = await ctx.agent.run('死胡同子任务', {
      maxRounds: 6,
      abortOnStall: true,
      synthesizeOnLimit: true,
      onStallAbort: (round) => {
        stallAbortedAt = round
      },
    })

    assert.equal(answer, '止损收束摘要')
    assert.equal(stallAbortedAt, 3)
    // Only 3 tool rounds + 1 synthesis call = 4 LLM calls (rounds 4, 5, 6 were pruned!).
    assert.equal(llmCalls, 4)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('research_subtasks runs isolated parallel subagents, blocks recursion, bubbles usage, and isolates raw dumps', async () => {
  const childSchemasSeen: string[][] = []
  let parentFinalPromptMessages = 0
  let totalBubbledTokens = 0
  const subagentToolsLogged: string[] = []

  const ctx = await createTestHost(async ({ messages, tools }) => {
    const sys = messages[0]?.content[0]
    const isSubagent = sys?.type === 'text' && sys.text.includes('专项研究子代理')

    if (!isSubagent) {
      const hasToolResult = messages.some((m) => m.role === 'tool')
      if (!hasToolResult) {
        return {
          content: [{
            type: 'tool-call',
            id: ToolCallId('p1'),
            name: 'research_subtasks',
            arguments: JSON.stringify({
              tasks: [
                { title: '方旭明报告', question: '查方旭明2017报告实际日期' },
                { title: '盛胜利报告', question: '查盛胜利2017报告实际日期' },
              ],
            }),
          }],
          usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
        }
      }
      parentFinalPromptMessages = messages.length
      const toolMsg = messages.find((m) => m.role === 'tool')
      const toolText = toolMsg?.content[0]?.type === 'text' ? toolMsg.content[0].text : ''
      // Raw 5,000-char page body from child must NOT leak into parent messages!
      assert.ok(!toolText.includes('RAW_HUGE_PAGE_NOISE_'))
      assert.match(toolText, /2017-05-24/)
      assert.match(toolText, /2017-06-30/)
      return {
        content: [{ type: 'text', text: '方旭明：2017-05-24；盛胜利：2017-06-30' }],
        usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
      }
    }

    // Inside subagent:
    childSchemasSeen.push((tools ?? []).map((t) => t.name))
    const userText = messages[1]?.content[0]?.type === 'text' ? messages[1].content[0].text : ''
    const hasChildTool = messages.some((m) => m.role === 'tool')
    if (!hasChildTool) {
      const url = userText.includes('方旭明') ? 'https://njupt.example/fang' : 'https://njupt.example/sheng'
      return {
        content: [{ type: 'tool-call', id: ToolCallId(`child-${url}`), name: 'web_fetch', arguments: JSON.stringify({ url }) }],
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      }
    }
    const conclusion = userText.includes('方旭明')
      ? '实际报告日期：2017-05-24（来源：https://njupt.example/fang）'
      : '实际报告日期：2017-06-30（来源：https://njupt.example/sheng）'
    return {
      content: [{ type: 'text', text: conclusion }],
      usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
    }
  })

  try {
    ctx.tools.register({
      name: 'web_fetch',
      description: 'mock fetch returning large noisy page',
      parameters: { type: 'object' },
      async execute(raw) {
        const { url } = raw as { url: string }
        return `URL: ${url}\nTitle: 南邮报告\n\n${'RAW_HUGE_PAGE_NOISE_'.repeat(250)}`
      },
    })
    await ctx.plugin(subagentPlugin)

    const answer = await ctx.agent.run('查南邮2017方旭明和盛胜利两场报告日期', {
      onUsage: (u) => {
        totalBubbledTokens += u.totalTokens ?? 0
      },
      onSubagentTool: {
        onCall: (label, name) => {
          subagentToolsLogged.push(`${label}:${name}`)
        },
      },
    })

    assert.equal(answer, '方旭明：2017-05-24；盛胜利：2017-06-30')
    // Parent only has [system, user, assistant(research_subtasks), tool(distilled)] = 4 messages before final answer!
    assert.equal(parentFinalPromptMessages, 4)
    // Subagents NEVER receive `research_subtasks` in their tool schemas (no nested recursion).
    assert.ok(childSchemasSeen.length >= 2)
    for (const names of childSchemasSeen) {
      assert.ok(!names.includes('research_subtasks'))
      assert.ok(names.includes('web_fetch'))
    }
    // Usage bubbled from parent (130 + 190 = 320) + 2 subagents (2 * (100 + 115) = 430) = 750 total tokens!
    assert.equal(totalBubbledTokens, 750)
    assert.equal(subagentToolsLogged.length, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})
