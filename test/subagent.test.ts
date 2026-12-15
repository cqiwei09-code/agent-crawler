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
    assert.match(seenToolOutputs[1]!, /监控打断/)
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

    // Content-based progress: round 1 adds new summary tokens (progress);
    // rounds 2-3 add nothing -> stallStreak hits 2 at round 3.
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
    // 3 tool rounds + 1 synthesis call = 4 LLM calls (rounds 4-6 were pruned).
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

test('AgentLoop asks an isolated advisor on stall and injects its advice', async () => {
  const advisorPrompts: string[] = []
  const seenToolOutputs: string[] = []
  let llmCalls = 0

  const ctx = await createTestHost(async ({ messages }) => {
    llmCalls++
    const last = messages[messages.length - 1]
    // The advisor call is tool-free and starts with the advisor system prompt.
    const isAdvisor = messages.some((m) => m.role === 'system'
      && m.content.some((b) => b.type === 'text' && b.text.includes('研究监控代理')))
    if (isAdvisor) {
      advisorPrompts.push(last?.content.map((b) => (b.type === 'text' ? b.text : '')).join('') ?? '')
      return { content: [{ type: 'text', text: '试试站点的公开 JSON 接口' }] }
    }
    if (last?.role === 'tool') {
      seenToolOutputs.push(last.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    }
    if (llmCalls <= 2) {
      return {
        content: [{
          type: 'tool-call',
          id: ToolCallId(`c${llmCalls}`),
          name: 'web_fetch',
          arguments: JSON.stringify({ url: `https://blocked.example/${llmCalls}` }),
        }],
      }
    }
    return { content: [{ type: 'text', text: '已按建议完成核查' }] }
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
    assert.equal(answer, '已按建议完成核查')
    assert.equal(advisorPrompts.length, 1)
    assert.match(advisorPrompts[0]!, /已进行 \d+ 轮检索/)
    assert.match(seenToolOutputs[1]!, /监控建议：试试站点的公开 JSON 接口/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('AgentLoop asks the advisor periodically every 4 rounds even without a stall', async () => {
  const advisorPrompts: string[] = []
  const seenToolOutputs: string[] = []
  let llmCalls = 0

  const ctx = await createTestHost(async ({ messages }) => {
    const last = messages[messages.length - 1]
    const isAdvisor = messages.some((m) => m.role === 'system'
      && m.content.some((b) => b.type === 'text' && b.text.includes('研究监控代理')))
    if (isAdvisor) {
      advisorPrompts.push(last?.content.map((b) => (b.type === 'text' ? b.text : '')).join('') ?? '')
      return { content: [{ type: 'text', text: '尝试官方公开接口' }] }
    }
    if (last?.role === 'tool') {
      seenToolOutputs.push(last.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    }
    llmCalls++
    if (llmCalls <= 4) {
      const queries = ['alpha report', 'beta archive', 'gamma dataset', 'delta paper']
      return {
        content: [{
          type: 'tool-call',
          id: ToolCallId(`c${llmCalls}`),
          name: 'web_search',
          arguments: JSON.stringify({ query: queries[llmCalls - 1] }),
        }],
      }
    }
    return { content: [{ type: 'text', text: '完成' }] }
  })

  try {
    ctx.tools.register({
      name: 'web_search',
      description: 'mock search',
      parameters: { type: 'object' },
      async execute(raw) {
        const { query } = raw as { query: string }
        // Distinct summaries each round so the stall heuristic sees progress.
        const summaries: Record<string, string> = {
          'alpha report': 'annual report details for alpha project findings',
          'beta archive': 'historical archive notes about beta timeline records',
          'gamma dataset': 'statistical dataset tables from gamma survey results',
          'delta paper': 'peer reviewed paper conclusions on delta measurements',
        }
        return `1. Result ${query}\n   URL: https://example.org/${encodeURIComponent(query)}\n   Summary: ${summaries[query] ?? query}`
      },
    })

    const answer = await ctx.agent.run('查一个需要多轮检索的问题', { maxRounds: 6 })
    assert.equal(answer, '完成')
    assert.equal(advisorPrompts.length, 1)
    assert.match(advisorPrompts[0]!, /查一个需要多轮检索的问题/)
    assert.match(seenToolOutputs[3]!, /监控巡检（第 4 轮）/)
    assert.match(seenToolOutputs[3]!, /尝试官方公开接口/)
    assert.doesNotMatch(seenToolOutputs[2]!, /监控巡检/)
  } finally {
    await ctx.fiber.dispose()
  }
})
