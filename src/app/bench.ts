/**
 * Harness Bench mode.
 *
 * The runner starts this program once per task with:
 *   crawler --baseurl <model-url> --key <temp-key> prompt "<task text>"
 *
 * This module runs the agent on that prompt and prints one result block:
 *
 *   <hb_result>{"answer":"...","outputs":[],"trace":"/abs/path.jsonl"}</hb_result>
 *
 * It also writes a `.jsonl` trace: one object per line, each a message or tool
 * call, as the bench spec requires.
 */

import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../core/agent/index.ts'
import { AgentLoop } from '../core/agent-loop/index.ts'
import { LlmService, type TokenUsage } from '../core/llm/index.ts'
import { PresetRegistry } from '../core/preset/index.ts'
import type { PluginRef, PresetDefinition } from '../core/preset/index.ts'
import { SessionStore } from '../core/session/index.ts'
import { SystemPrompt } from '../core/system-prompt/index.ts'
import { ToolRegistry } from '../core/tools/registry.ts'
import * as deepseek from '../plugins/providers/deepseek/index.ts'
import type { AttachmentStore } from '../plugins/attachment/index.ts'
import type { BenchOptions } from './cli.ts'
import { preparePrompt, scrubSignedUrls } from './bench-attachments.ts'
import { registerAttachedImages } from '../tools/read-image.ts'
import { BENCH_PRESET_FILE, loadPresetFile } from './preset-loader.ts'
import { resolvePresetPlugin } from './preset-resolver.ts'

/** Soft deadline (115s from task start) giving hard tasks +25s while guaranteeing >=55s for synthesis before 170s/180s. */
const SOFT_DEADLINE_MS = 115_000

/** Hard outer abort timeout (170s from task start including attachment download) so runner SIGKILL at 180s never drops <hb_result>. */
const HARD_DEADLINE_MS = 170_000

/** Maximum tool-call rounds per bench task before final synthesis. */
const BENCH_MAX_ROUNDS = 14

/** Per-tool result preview cap in `trace.jsonl` (well below the 4 MiB trace limit). */
const TRACE_RESULT_MAX_CHARS = 1_200

/** Persistent diagnostic log under the repo's gitignored `.agent-crawler/` directory. */
const BENCH_HISTORY_FILE = fileURLToPath(new URL('../../.agent-crawler/bench-history.jsonl', import.meta.url))

/** One line of the trace file. */
export interface TraceLine {
  seq: number
  turn: number
  time: number
  end_time?: number
  role: 'system' | 'user' | 'context' | 'assistant' | 'tool'
  content?: string
  name?: string
  arguments?: Record<string, unknown>
  result?: string
}

/** Accumulated token usage across all LLM calls of one bench task. */
interface UsageTotals {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}

/** Arguments accepted by the agent run: progress hooks plus attached images. */
interface BenchRunOptions {
  signal?: AbortSignal
  images?: readonly import('../core/llm/index.ts').ImageAttachmentRef[]
  maxRounds?: number
  toolConcurrency?: number
  advisorInterval?: number
  deadlineMs?: number
  synthesizeOnLimit?: boolean
  preserveCacheOnSynthesis?: boolean
  compactHistory?: boolean
  historyCompaction?: 'none' | 'sliding' | 'checkpoint'
  excludeTools?: readonly string[]
  onToolCall?: (name: string, argumentsJson: string, callId: string) => void
  onToolResult?: (name: string, result: string, callId: string) => void
  onUsage?: (usage: TokenUsage) => void
}

/** Slice text without leaving an unpaired UTF-16 high surrogate at the boundary. */
function safeSlice(text: string, end: number): string {
  if (end <= 0) return ''
  if (end >= text.length) return text
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/** Parse one tool-call argument string into an object for the trace. */
function argsOf(raw: string, scrub: (text: string) => string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(scrub(raw))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return { raw: scrub(raw) }
  }
}

/**
 * Build a scrubber for bench output, logs and trace.
 *
 * The runner rejects output that leaks the temporary model key or its MITM
 * proxy credentials (`runner:<token>@127.0.0.1:<port>`). Signed attachment
 * URLs are scrubbed too, as the bench spec requires.
 */
export function makeScrubber(key: string, env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets = new Set<string>()
  const trimmedKey = key.trim()
  if (trimmedKey !== '') secrets.add(trimmedKey)
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    const value = env[name]?.trim()
    if (!value) continue
    try {
      const proxy = new URL(value)
      if (proxy.username !== '' || proxy.password !== '') {
        const user = decodeURIComponent(proxy.username)
        const pass = decodeURIComponent(proxy.password)
        secrets.add(`${proxy.username}:${proxy.password}`)
        secrets.add(`${user}:${pass}`)
        if (proxy.password !== '') secrets.add(proxy.password)
        if (pass !== '') secrets.add(pass)
      }
    } catch {
      // Ignore malformed proxy env values; they cannot be used as secrets.
    }
  }
  const list = [...secrets].sort((a, b) => b.length - a.length)
  return (text) => {
    let out = scrubSignedUrls(text)
    for (const secret of list) out = out.split(secret).join('[redacted]')
    return out
  }
}

/**
 * Decode the target model id embedded in a Harness Bench temporary key.
 *
 * Runner keys have the form `<base64url("model:run:ws:uid:exp:modelId")>.<sig>`.
 * Returns `undefined` for plain API keys or unexpected token shapes.
 */
export function inferBenchModel(key: string): string | undefined {
  const payloadPart = key.split('.', 1)[0]
  if (!payloadPart) return undefined
  // Newer runners prefix the token with `pf_` (preflight / per-task keys);
  // strip it before base64url decoding.
  const encoded = payloadPart.startsWith('pf_') ? payloadPart.slice('pf_'.length) : payloadPart
  try {
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
    const parts = decoded.split(':')
    if (parts.length < 6) return undefined
    // Payload shape: <kind>:<run>:<task>:<uid>:<expiry>:<modelId>
    // (kind is `model` for tasks and `preflight` for the preflight check).
    const kind = parts[0] ?? ''
    if (!/^[a-z]+$/.test(kind)) return undefined
    if (!/^\d+$/.test(parts[parts.length - 2] ?? '')) return undefined
    const model = (parts[parts.length - 1] ?? '').trim()
    return model.length > 0 && /^[\w.-]+$/.test(model) ? model : undefined
  } catch {
    return undefined
  }
}

/** Map backend plugin names to their service provider ids. */
const SEARCH_BACKEND_BY_PLUGIN: Readonly<Record<string, string>> = {
  'web-search-tavily': 'tavily',
  'web-search-serper': 'serper',
  'web-search-deepseek': 'deepseek',
}

const FETCH_BACKEND_BY_PLUGIN: Readonly<Record<string, string>> = {
  'web-fetch-tavily': 'tavily',
  'web-fetch-firecrawl': 'firecrawl',
  'web-fetch-deepseek': 'deepseek',
  'web-fetch-serper': 'serper',
  'web-fetch-http': 'http',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Enable only the search/fetch backends whose API keys exist in `env`.
 *
 * This lets `bench.yml` use the full Tavily + Serper + DeepSeek stack when
 * repo `.env` credentials are present, while degrading cleanly to direct HTTP
 * in zero-key environments without failing on missing-key checks.
 */
export function adaptBenchPreset(
  preset: PresetDefinition,
  env: NodeJS.ProcessEnv = process.env,
): PresetDefinition {
  const hasKey = (entry: PluginRef): boolean => {
    if (!isRecord(entry.config)) return true
    const keyEnv = entry.config['apiKeyEnv']
    if (typeof keyEnv !== 'string' || keyEnv.trim() === '') return true
    return Boolean(env[keyEnv.trim()]?.trim())
  }

  const activeSearch = new Set<string>()
  const activeFetch = new Set<string>()

  for (const entry of preset.plugins) {
    if (entry.disabled === true) continue
    const searchId = SEARCH_BACKEND_BY_PLUGIN[entry.name]
    if (searchId !== undefined && hasKey(entry)) activeSearch.add(searchId)
    const fetchId = FETCH_BACKEND_BY_PLUGIN[entry.name]
    if (fetchId !== undefined && hasKey(entry)) activeFetch.add(fetchId)
  }

  const fetchSvcEntry = preset.plugins.find((e) => e.name === 'web-fetch-service' && e.disabled !== true)
  const fetchSvcCfg = fetchSvcEntry && isRecord(fetchSvcEntry.config) ? fetchSvcEntry.config : {}
  const explicitSingleFetch = Array.isArray(fetchSvcCfg['fallbacks']) && fetchSvcCfg['fallbacks'].length === 0
  const primaryFetchId = explicitSingleFetch
    ? (typeof fetchSvcCfg['provider'] === 'string' && activeFetch.has(fetchSvcCfg['provider'])
        ? fetchSvcCfg['provider']
        : ([...activeFetch][0] ?? 'http'))
    : undefined

  const needHttpFallback = activeFetch.size === 0
  if (needHttpFallback) activeFetch.add('http')

  const plugins: PluginRef[] = preset.plugins.map((entry) => {
    if (entry.name === 'web-fetch-http' && needHttpFallback) {
      const { disabled: _unused, ...rest } = entry
      return rest
    }
    if (entry.disabled === true) return entry

    if (entry.name in SEARCH_BACKEND_BY_PLUGIN) {
      return hasKey(entry) ? entry : { ...entry, disabled: true }
    }

    if (entry.name in FETCH_BACKEND_BY_PLUGIN) {
      if (!hasKey(entry)) return { ...entry, disabled: true }
      if (primaryFetchId !== undefined && FETCH_BACKEND_BY_PLUGIN[entry.name] !== primaryFetchId) {
        return { ...entry, disabled: true }
      }
      return entry
    }

    if (entry.name === 'web-search-service') {
      if (activeSearch.size === 0) return { ...entry, disabled: true }
      const cfg = isRecord(entry.config) ? entry.config : {}
      const preferred = [cfg['provider'], cfg['fallback'], ...activeSearch]
        .filter((item): item is string => typeof item === 'string' && activeSearch.has(item))
      const unique = [...new Set(preferred)]
      return {
        ...entry,
        config: {
          ...cfg,
          provider: unique[0] ?? 'none',
          fallback: unique[1] ?? 'none',
        },
      }
    }

    if (entry.name === 'tool-web-search') {
      return activeSearch.size === 0 ? { ...entry, disabled: true } : entry
    }

    if (entry.name === 'web-fetch-service') {
      const cfg = isRecord(entry.config) ? entry.config : {}
      const explicitEmptyFallbacks = Array.isArray(cfg['fallbacks']) && cfg['fallbacks'].length === 0
      const rawFallbacks = Array.isArray(cfg['fallbacks']) ? cfg['fallbacks'] : []
      const preferred = [cfg['provider'], ...rawFallbacks, ...activeFetch]
        .filter((item): item is string => typeof item === 'string' && activeFetch.has(item))
      const unique = [...new Set(preferred)]
      return {
        ...entry,
        config: {
          ...cfg,
          provider: unique[0] ?? 'http',
          fallbacks: explicitEmptyFallbacks ? [] : unique.slice(1),
        },
      }
    }

    return entry
  })

  return { ...preset, plugins }
}

/** Ignore broken-pipe errors when the runner closes stdout/stderr early. */
function guardStdPipes(): void {
  const ignoreEpipe = (error: NodeJS.ErrnoException): void => {
    if (error.code === 'EPIPE') return
  }
  if (process.stderr.listenerCount('error') === 0) process.stderr.on('error', ignoreEpipe)
  if (process.stdout.listenerCount('error') === 0) process.stdout.on('error', ignoreEpipe)
}

/**
 * Run one bench task.
 *
 * @param agent - the agent service, already routed to the bench model.
 * @param options - model URL, key, and the task prompt.
 * @param workdir - directory the runner started us in; outputs and trace go here.
 * @param attachments - attachment store for prompt images.
 * @param historyFile - optional persistent JSONL path for per-task profiling.
 * @returns the process exit code (0 on success).
 */
export async function runBench(
  agent: AgentService,
  options: BenchOptions,
  workdir: string,
  attachments: AttachmentStore,
  historyFile?: string,
): Promise<number> {
  guardStdPipes()
  const scrub = makeScrubber(options.key, process.env)
  const started = Date.now()
  const trace: TraceLine[] = []
  let seq = 0

  const push = (line: Omit<TraceLine, 'seq' | 'time'>): TraceLine => {
    const entry: TraceLine = { seq: seq++, time: Date.now(), ...line }
    trace.push(entry)
    return entry
  }

  const hardDeadlineMs = started + HARD_DEADLINE_MS
  // Download images and files the prompt links, so the model sees the images
  // and the files are readable from the workdir.
  const prepared = await preparePrompt(options.prompt, attachments, workdir, scrub)
  const releaseAttached = registerAttachedImages(prepared.images)
  if (prepared.images.length > 0 || prepared.files.length > 0) {
    process.stderr.write(`attachments: ${prepared.images.length} image(s), ${prepared.files.length} file(s)\n`)
  }

  push({ turn: 1, role: 'user', content: scrub(prepared.prompt) })

  const turn = 1
  let answer: string
  let toolCalls = 0
  let rounds = 1
  const toolsUsed: string[] = []
  const pendingTools = new Map<string, TraceLine>()
  const usageTotals: UsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  }

  try {
    const remainingHardMs = Math.max(5_000, hardDeadlineMs - Date.now())
    answer = await agent.run(prepared.prompt, {
      signal: AbortSignal.timeout(remainingHardMs),
      images: prepared.images,
      maxRounds: BENCH_MAX_ROUNDS,
      toolConcurrency: 3,
      advisorInterval: 0,
      deadlineMs: started + SOFT_DEADLINE_MS,
      synthesizeOnLimit: true,
      preserveCacheOnSynthesis: true,
      historyCompaction: 'checkpoint',
      ...(prepared.files.length === 0 ? { excludeTools: ['read_file'] } : {}),
      onUsage: (usage) => {
        usageTotals.inputTokens += usage.inputTokens
        usageTotals.outputTokens += usage.outputTokens
        usageTotals.totalTokens += usage.totalTokens ?? (usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0))
        usageTotals.cacheReadTokens += usage.cacheReadTokens ?? 0
        usageTotals.reasoningTokens += usage.reasoningTokens ?? 0
      },
      onToolCall: (name, args, callId) => {
        if (pendingTools.size === 0) {
          rounds++
          push({ turn, role: 'assistant', content: '' })
        }
        toolCalls++
        toolsUsed.push(name)
        // Initialize `result: ''` immediately so every tool record stays
        // schema-valid (`result` is non-null) even under parallel calls or errors.
        const record = push({
          turn,
          role: 'tool',
          name,
          arguments: argsOf(args, scrub),
          result: '',
        })
        pendingTools.set(callId, record)
      },
      onToolResult: (_name, result, callId) => {
        const target = pendingTools.get(callId)
          ?? trace.find((item) => item.role === 'tool' && item.result === '')
        pendingTools.delete(callId)
        if (target !== undefined) {
          target.result = safeSlice(scrub(result), TRACE_RESULT_MAX_CHARS)
          target.end_time = Math.max(target.time, Date.now())
        }
      },
    } satisfies BenchRunOptions)
    answer = scrub(answer).trim() || '未能生成有效回答，请参考检索轨迹。'
    push({ turn, role: 'assistant', content: answer })
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error))
    process.stderr.write(`agent error: ${message}\n`)
    for (const pending of pendingTools.values()) {
      if (pending.result === '') pending.result = `ERROR: ${message}`
      pending.end_time = Math.max(pending.time, Date.now())
    }
    pendingTools.clear()
    push({ turn, role: 'assistant', content: `ERROR: ${message}` })
    answer = `ERROR: ${message}`
  } finally {
    releaseAttached()
  }

  const elapsedMs = Date.now() - started
  const summary = {
    time: new Date().toISOString(),
    prompt: scrub(prepared.prompt).slice(0, 600),
    elapsedMs,
    rounds,
    toolCalls,
    toolsUsed,
    usage: usageTotals,
    images: prepared.images.length,
    files: prepared.files.length,
    answerLength: answer.length,
    answer: answer.slice(0, 800),
  }
  await writeFile(join(workdir, 'timing.json'), JSON.stringify(summary) + '\n', 'utf8')
  if (historyFile !== undefined) {
    try {
      await mkdir(dirname(historyFile), { recursive: true })
      await appendFile(historyFile, JSON.stringify(summary) + '\n', 'utf8')
    } catch {
      // Diagnostic logging must never fail a bench submission.
    }
  }

  const tracePath = join(workdir, 'trace.jsonl')
  await writeFile(tracePath, trace.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')

  const safeAnswer = answer.trim() || '未能生成有效回答。'
  const result = {
    answer: safeAnswer,
    outputs: [] as Array<{ path: string; content: string }>,
    trace: tracePath,
  }
  // Escape '<' so a literal '</hb_result>' inside scraped content can never break tag framing.
  const serializedResult = JSON.stringify(result).replace(/</g, '\\u003c')
  process.stdout.write(`\n<hb_result>${serializedResult}</hb_result>\n`)
  process.stderr.write(
    `bench task finished in ${elapsedMs}ms (rounds=${rounds}, tools=${toolCalls}, tokens=${usageTotals.totalTokens})\n`,
  )
  return 0
}

/**
 * Build a minimal host for one bench task and run it.
 *
 * The runner supplies the model URL and key, so this mounts that LLM route
 * plus the adapted bench preset, runs the task, and releases the context.
 */
export async function runBenchMain(bench: BenchOptions): Promise<number> {
  const model = process.env['BENCH_MODEL']?.trim()
    || inferBenchModel(bench.key)
    || 'deepseek-flash'

  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    // The bench model speaks the OpenAI chat-completions protocol.
    await ctx.plugin(deepseek, { apiKey: bench.key, baseURL: bench.baseURL })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(AgentService, {
      provider: 'deepseek',
      model,
    })
    await ctx.plugin(PresetRegistry)
    // BENCH_PRESET_FILE is the default; BENCH_PRESET_PATH overrides it for testing.
    const rawPreset = await loadPresetFile(process.env['BENCH_PRESET_PATH']?.trim() || BENCH_PRESET_FILE)
    const preset = adaptBenchPreset(rawPreset)
    await ctx.presets.mount(preset, resolvePresetPlugin)

    return await runBench(ctx.agent, bench, process.cwd(), ctx.attachments, BENCH_HISTORY_FILE)
  } finally {
    await ctx.fiber.dispose()
  }
}
