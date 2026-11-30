#!/usr/bin/env node
/**
 * 一次性取证运行器（不属于项目实现）：真实启动 agent-crawler 的 Cordis 宿主，
 * 用 `ctx.events.on('session/event', ...)` 记录真实事件流，并按 agent-loop
 * 的 onToolCall/onToolResult 钩子打印工具进度。输出全部来自真实执行。
 */
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../../../src/core/agent/index.ts'
import { AgentLoop } from '../../../src/core/agent-loop/index.ts'
import { LlmService } from '../../../src/core/llm/index.ts'
import { PresetRegistry } from '../../../src/core/preset/index.ts'
import * as deepseek from '../../../src/plugins/providers/deepseek/index.ts'
import * as seed from '../../../src/plugins/providers/seed/index.ts'
import { SessionStore } from '../../../src/core/session/index.ts'
import { SystemPrompt } from '../../../src/core/system-prompt/index.ts'
import { ToolRegistry } from '../../../src/core/tools/registry.ts'
import { loadPresetFile } from '../../../src/app/preset-loader.ts'
import { resolvePresetPlugin } from '../../../src/app/preset-resolver.ts'
import { writeFile } from 'node:fs/promises'

try { process.loadEnvFile() } catch (error) {
  if (error.code !== 'ENOENT') throw error
}

const topic = process.argv[2]
if (!topic) {
  console.error('usage: node capture/run.mts "<topic>"')
  process.exit(2)
}

const t0 = performance.now()
const stamp = (ms) => `[+ ${(ms / 1000).toFixed(3)}s]`
const lines = []
const line = (text) => {
  lines.push(text)
  process.stderr.write(`${text}\n`)
}

const ctx = new Context()
ctx.events.on('session/event', (session, event) => {
  const ms = performance.now() - t0
  if (event.type === 'tool/call') {
    line(`${stamp(ms)} tool.execute.start ${event.data.name} ${event.data.arguments}`)
  } else if (event.type === 'tool/result') {
    const blocks = event.data.message?.content ?? []
    const chars = blocks.reduce((sum, b) => sum + (typeof b.text === 'string' ? b.text.length : 0), 0)
    line(`${stamp(ms)} tool.execute.done | ${chars} chars`)
  }
})

// HTTP 真实调用观测：包装全局 fetch，记录真实出站请求（仅取证打印）。
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url
  const method = init?.method ?? 'GET'
  const ms = performance.now() - t0
  line(`${stamp(ms)} POST ${url}`)
  const started = performance.now()
  const response = await originalFetch(input, init)
  line(`${stamp(performance.now() - t0)} HTTP ${response.status} | ${Math.round(performance.now() - started)}ms | ${url}`)
  return response
}

try {
  await ctx.plugin(LlmService)
  await ctx.plugin(deepseek, {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: process.env.DEEPSEEK_BASE_URL,
  })
  await ctx.plugin(seed, {
    apiKey: process.env.SEED_API_KEY,
    baseURL: process.env.SEED_BASE_URL,
  })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionStore)
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(AgentService, {
    provider: process.env.LLM_PROVIDER ?? 'deepseek',
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-flash',
  })
  await ctx.plugin(PresetRegistry)
  const preset = await loadPresetFile()
  await ctx.presets.mount(preset, resolvePresetPlugin)

  const toolNames = ctx.tools.schemas().map((tool) => tool.name)
  line(`${stamp(performance.now() - t0)} tools registered: ${toolNames.join(', ')}`)

  const agent = ctx.agent
  const answer = await agent.run(topic, {
    onToolCall: (name, args) => {
      line(`${stamp(performance.now() - t0)} agentLoop.onToolCall ${name} ${args.slice(0, 160)}`)
    },
    onToolResult: (name, result) => {
      line(`${stamp(performance.now() - t0)} agentLoop.onToolResult ${name} | ${result.length} chars`)
    },
  })

  await writeFile('data/screenshots/capture/answer.md', answer, 'utf8')
  line(`${stamp(performance.now() - t0)} final answer written to data/screenshots/capture/answer.md (${answer.length} chars)`)
} catch (error) {
  line(`ERROR: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await ctx.fiber.dispose()
  await writeFile('data/screenshots/capture/trace.txt', `${lines.join('\n')}\n`, 'utf8')
}
