#!/usr/bin/env node
/**
 * CLI entry: create the Cordis context, load host services, then mount the
 * capability plugins declared by the preset YAML.
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentService } from './core/agent/index.ts'
import { AgentLoop } from './core/agent-loop/index.ts'
import { LlmService } from './core/llm/index.ts'
import { PresetRegistry } from './core/preset/index.ts'
import * as deepseek from './plugins/providers/deepseek/index.ts'
import * as seed from './plugins/providers/seed/index.ts'
import { SessionStore } from './core/session/index.ts'
import { SystemPrompt } from './core/system-prompt/index.ts'
import { ToolRegistry } from './core/tools/registry.ts'
import { parseCli, usage } from './app/cli.ts'
import { loadPresetFile } from './app/preset-loader.ts'
import { resolvePresetPlugin } from './app/preset-resolver.ts'
import { runTopic } from './app/run.ts'
import { runTui } from './app/tui.ts'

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

/** Print a CLI validation error and mark the process as a usage failure. */
function usageError(message: string): void {
  process.stderr.write(`agent-crawler: ${message}\n\n${usage()}`)
  process.exitCode = 2
}

/** Print a configuration error. */
function configError(message: string): void {
  process.stderr.write(`agent-crawler: ${message}\n`)
  process.exitCode = 1
}

async function main(): Promise<void> {
  loadDotEnv()

  let options: ReturnType<typeof parseCli>
  try {
    options = parseCli(process.argv.slice(2))
  } catch (error) {
    usageError(error instanceof Error ? error.message : String(error))
    return
  }

  if (options.help) {
    process.stdout.write(usage())
    return
  }
  if (options.topic !== undefined && options.tui) {
    usageError('a topic cannot be combined with --tui')
    return
  }
  if (options.topic === undefined && (options.out !== undefined || options.json)) {
    usageError('--out/--json require a topic')
    return
  }
  if (options.topic === undefined && options.noTui) {
    usageError('--no-tui requires a topic')
    return
  }
  if (options.topic === undefined && !options.tui && !process.stdin.isTTY) {
    usageError('a topic is required when stdin is not a TTY')
    return
  }

  const provider = env('LLM_PROVIDER') ?? 'deepseek'
  if (provider !== 'deepseek' && provider !== 'seed') {
    configError(`LLM_PROVIDER must be "deepseek" or "seed", got "${provider}"`)
    return
  }
  const model = provider === 'seed'
    ? env('SEED_MODEL')
    : env('DEEPSEEK_MODEL') ?? 'deepseek-flash'
  if (model === undefined) {
    configError('SEED_MODEL is required when LLM_PROVIDER=seed')
    return
  }
  if (provider === 'deepseek' && env('DEEPSEEK_API_KEY') === undefined) {
    configError('DEEPSEEK_API_KEY is not set')
    return
  }
  if (provider === 'seed' && env('SEED_API_KEY') === undefined) {
    configError('SEED_API_KEY is not set')
    return
  }

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    const deepseekKey = env('DEEPSEEK_API_KEY')
    const deepseekBaseURL = env('DEEPSEEK_BASE_URL')
    await ctx.plugin(deepseek, {
      ...(deepseekKey ? { apiKey: deepseekKey } : {}),
      ...(deepseekBaseURL ? { baseURL: deepseekBaseURL } : {}),
    })
    const seedKey = env('SEED_API_KEY')
    const seedBaseURL = env('SEED_BASE_URL')
    await ctx.plugin(seed, {
      ...(seedKey ? { apiKey: seedKey } : {}),
      ...(seedBaseURL ? { baseURL: seedBaseURL } : {}),
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, { provider, model })

    await ctx.plugin(PresetRegistry)
    const preset = await loadPresetFile()
    await ctx.presets.mount(preset, resolvePresetPlugin)

    const agent = ctx.agent
    if (options.topic !== undefined) {
      await runTopic(agent, options.topic, {
        ...(options.out === undefined ? {} : { out: options.out }),
        json: options.json,
      })
    } else {
      await runTui(agent, ctx.webSearch, ctx.attachments)
    }
  } catch (error) {
    process.stderr.write(`agent-crawler: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  } finally {
    await ctx.fiber.dispose()
  }
}

await main()
