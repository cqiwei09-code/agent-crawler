#!/usr/bin/env node
/**
 * CLI entry: create the Cordis context and compose the crawler's plugins.
 *
 * Plugins are registered in code for now. A loader/config layer is added only
 * when composition needs to vary by profile.
 */

import { Context } from '@deepseek-ai/cordis'
import { createInterface } from 'node:readline/promises'
import { AgentService } from './core/agent/index.ts'
import type { RunOptions } from './core/agent/index.ts'
import { AgentLoop } from './core/agent-loop/index.ts'
import { LlmService } from './core/llm/index.ts'
import * as deepseek from './core/llm/deepseek.ts'
import { SessionStore } from './core/session/index.ts'
import { SystemPrompt } from './core/system-prompt/index.ts'
import { ToolRegistry } from './core/tools/registry.ts'
import * as readFile from './tools/read-file.ts'
import * as webFetch from './tools/web-fetch.ts'
import * as webSearch from './tools/web-search.ts'

/** Read a non-empty environment variable. */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Load `.env` from the working directory when it exists. */
function loadDotEnv(): void {
  try {
    process.loadEnvFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

loadDotEnv()

/** Tool progress written to stderr, keeping stdout for answers. */
function progress(): RunOptions {
  return {
    onToolCall: (name, args) => {
      process.stderr.write(`[tool] ${name} ${args.slice(0, 200)}\n`)
    },
    onToolResult: (_name, result) => {
      process.stderr.write(`[tool] got ${result.length} chars\n`)
    },
  }
}

/** Interactive conversation over one session; exit or Ctrl+D ends it. */
async function converse(agent: AgentService): Promise<void> {
  const conversation = agent.open()
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  process.stdout.write('输入问题开始对话，输入 exit 结束。\n')

  try {
    while (true) {
      let line: string
      try {
        line = (await rl.question('you> ')).trim()
      } catch {
        break // Ctrl+D closes the input stream.
      }
      if (!line) continue
      if (line === 'exit' || line === 'quit') break

      try {
        const answer = await conversation.ask(line, progress())
        process.stdout.write(`\n${answer}\n\n`)
      } catch (error) {
        process.stderr.write(`agent-crawler: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
  } finally {
    rl.close()
    conversation.close()
  }
}

const topic = process.argv.slice(2).join(' ').trim()
const ctx = new Context()

try {
  await ctx.plugin(LlmService)
  const apiKey = env('DEEPSEEK_API_KEY')
  const baseURL = env('DEEPSEEK_BASE_URL')
  await ctx.plugin(deepseek, {
    ...(apiKey ? { apiKey } : {}),
    ...(baseURL ? { baseURL } : {}),
  })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionStore)
  await ctx.plugin(ToolRegistry)
  const tavilyKey = env('TAVILY_API_KEY')
  await ctx.plugin(webSearch, { ...(tavilyKey ? { apiKey: tavilyKey } : {}) })
  await ctx.plugin(webFetch)
  await ctx.plugin(readFile, { root: process.cwd() })
  await ctx.plugin(AgentLoop)
  const model = env('DEEPSEEK_MODEL')
  await ctx.plugin(AgentService, { ...(model ? { model } : {}) })

  const agent = ctx.agent
  process.stdout.write(`agent-crawler: agent loaded (${agent.status()})\n`)

  if (topic) {
    const answer = await agent.run(topic, progress())
    process.stdout.write(`${answer}\n`)
  } else if (process.stdin.isTTY) {
    await converse(agent)
  } else {
    process.stdout.write('usage: agent-crawler [topic]\n')
  }
} catch (error) {
  process.stderr.write(`agent-crawler: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx.fiber.dispose()
}
