#!/usr/bin/env node
/**
 * CLI entry: create the Cordis context and compose the crawler's plugins.
 *
 * Plugins are registered in code for now. A loader/config layer is added only
 * when composition needs to vary by profile.
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '@agent-crawler/agent'
import { ToolRegistry } from '@agent-crawler/tools/registry'
import * as readFile from '@agent-crawler/tools/read-file'
import * as webFetch from '@agent-crawler/tools/web-fetch'
import * as webSearch from '@agent-crawler/tools/web-search'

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

const topic = process.argv.slice(2).join(' ').trim()
const ctx = new Context()

try {
  await ctx.plugin(ToolRegistry)
  const tavilyKey = env('TAVILY_API_KEY')
  await ctx.plugin(webSearch, { ...(tavilyKey ? { apiKey: tavilyKey } : {}) })
  await ctx.plugin(webFetch)
  await ctx.plugin(readFile, { root: process.cwd() })
  const apiKey = env('DEEPSEEK_API_KEY')
  await ctx.plugin(AgentService, {
    model: env('DEEPSEEK_MODEL') ?? 'deepseek-flash',
    baseURL: env('DEEPSEEK_BASE_URL') ?? 'https://api.deepseek.com',
    ...(apiKey ? { apiKey } : {}),
  })

  const agent = ctx.agent
  process.stdout.write(`agent-crawler: agent loaded (${agent.status()})\n`)

  if (!topic) {
    process.stdout.write('usage: agent-crawler <topic>\n')
  } else {
    const answer = await agent.run(topic, {
      onToolCall: (name, args) => {
        process.stderr.write(`[tool] ${name} ${args.slice(0, 200)}\n`)
      },
      onToolResult: (_name, result) => {
        process.stderr.write(`[tool] got ${result.length} chars\n`)
      },
    })
    process.stdout.write(`${answer}\n`)
  }
} catch (error) {
  process.stderr.write(`agent-crawler: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx.fiber.dispose()
}
