#!/usr/bin/env node
/**
 * CLI entry: create the Cordis context, load host services, then mount the
 * capability plugins declared by the preset YAML.
 */

import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from './core/agent/index.ts'
import { AgentLoop } from './core/agent-loop/index.ts'
import { LlmService } from './core/llm/index.ts'
import { PresetRegistry } from './core/preset/index.ts'
import * as deepseek from './plugins/providers/deepseek/index.ts'
import * as gemini from './plugins/providers/gemini-provider/index.ts'
import * as openaiResponses from './plugins/providers/openai-responses-provider/index.ts'
import * as seed from './plugins/providers/seed/index.ts'
import { SessionStore } from './core/session/index.ts'
import { SystemPrompt } from './core/system-prompt/index.ts'
import { ToolRegistry } from './core/tools/registry.ts'
import { parseCli, usage } from './app/cli.ts'
import { makeScrubber, runBenchMain } from './app/bench.ts'
import { loadPresetFile } from './app/preset-loader.ts'
import { resolvePresetPlugin } from './app/preset-resolver.ts'
import { runTopic } from './app/run.ts'
import { runTui } from './app/tui.ts'

/** Repo-root `.env`, fallback when invoked outside the repo (for example by a bench runner). */
const REPO_ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url))

/** LLM routes the CLI can select with LLM_PROVIDER. */
const LLM_PROVIDERS = ['deepseek', 'seed', 'openai-responses', 'gemini'] as const
type LlmProvider = (typeof LLM_PROVIDERS)[number]

/** Env var names each route reads for its key, base URL and model. */
const PROVIDER_ENV: Record<LlmProvider, { apiKeyEnv: string; baseURLEnv: string; modelEnv: string }> = {
  deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY', baseURLEnv: 'DEEPSEEK_BASE_URL', modelEnv: 'DEEPSEEK_MODEL' },
  seed: { apiKeyEnv: 'SEED_API_KEY', baseURLEnv: 'SEED_BASE_URL', modelEnv: 'SEED_MODEL' },
  'openai-responses': { apiKeyEnv: 'OPENAI_API_KEY', baseURLEnv: 'OPENAI_BASE_URL', modelEnv: 'OPENAI_MODEL' },
  gemini: { apiKeyEnv: 'GEMINI_API_KEY', baseURLEnv: 'GEMINI_BASE_URL', modelEnv: 'GEMINI_MODEL' },
}

/** Model id for one route, or undefined when its model env var is missing. */
function modelFor(provider: string): string | undefined {
  if (provider === 'deepseek') return env('DEEPSEEK_MODEL') ?? 'deepseek-flash'
  return env(PROVIDER_ENV[provider as LlmProvider].modelEnv)
}

/** Read a non-empty environment variable. */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/**
 * Load `.env` from the working directory first, then fill any remaining keys
 * from the repo root `.env` (`process.loadEnvFile` never overwrites existing keys).
 */
function loadDotEnv(): void {
  try {
    process.loadEnvFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    process.loadEnvFile(REPO_ENV_FILE)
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
  // Bench mode has no topic; it carries its prompt instead, so the topic
  // checks below must not run for it.
  if (options.bench !== undefined) {
    const scrub = makeScrubber(options.bench.key, process.env)
    try {
      process.exitCode = await runBenchMain(options.bench)
    } catch (error) {
      const msg = scrub(error instanceof Error ? error.message : String(error))
      process.stderr.write(`agent-crawler: ${msg}\n`)
      process.exitCode = 1
    }
    return
  }

  if (options.topic !== undefined && options.tui) {
    usageError('a topic cannot be combined with --tui')
    return
  }
  if (options.topic === undefined && (options.out !== undefined || options.json || options.from !== undefined || options.to !== undefined)) {
    usageError('--out/--json/--from/--to require a topic')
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
  if (!(LLM_PROVIDERS as readonly string[]).includes(provider)) {
    configError(`LLM_PROVIDER must be one of ${LLM_PROVIDERS.join(', ')}, got "${provider}"`)
    return
  }
  const model = modelFor(provider)
  if (model === undefined) {
    configError(`${PROVIDER_ENV[provider as LlmProvider].modelEnv} is required when LLM_PROVIDER=${provider}`)
    return
  }
  const requiredKey = PROVIDER_ENV[provider as LlmProvider].apiKeyEnv
  if (env(requiredKey) === undefined) {
    configError(`${requiredKey} is not set`)
    return
  }

  const deepseekKey = env('DEEPSEEK_API_KEY')
  const deepseekBaseURL = env('DEEPSEEK_BASE_URL')
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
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
    // Responses API and Gemini providers are optional: they load only when
    // their key is present, so the default setup does not require them.
    const responsesKey = env('OPENAI_API_KEY')
    if (responsesKey !== undefined) {
      await ctx.plugin(openaiResponses, {
        apiKey: responsesKey,
        ...(env('OPENAI_BASE_URL') ? { baseURL: env('OPENAI_BASE_URL') as string } : {}),
      })
    }
    const geminiKey = env('GEMINI_API_KEY')
    if (geminiKey !== undefined) {
      await ctx.plugin(gemini, {
        apiKey: geminiKey,
        ...(env('GEMINI_BASE_URL') ? { baseURL: env('GEMINI_BASE_URL') as string } : {}),
      })
    }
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
        ...(options.from === undefined ? {} : { from: options.from }),
        ...(options.to === undefined ? {} : { to: options.to }),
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
