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

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentService } from '../core/agent/index.ts'
import { AgentLoop } from '../core/agent-loop/index.ts'
import { LlmService } from '../core/llm/index.ts'
import { PresetRegistry } from '../core/preset/index.ts'
import { SessionStore } from '../core/session/index.ts'
import { SystemPrompt } from '../core/system-prompt/index.ts'
import { ToolRegistry } from '../core/tools/registry.ts'
import * as deepseek from '../plugins/providers/deepseek/index.ts'
import type { AttachmentStore } from '../plugins/attachment/index.ts'
import type { BenchOptions } from './cli.ts'
import { preparePrompt } from './bench-attachments.ts'
import { BENCH_PRESET_FILE, loadPresetFile } from './preset-loader.ts'
import { resolvePresetPlugin } from './preset-resolver.ts'

/** One line of the trace file. */
interface TraceLine {
  seq: number
  turn: number
  time: number
  role: 'system' | 'user' | 'context' | 'assistant' | 'tool'
  content?: string
  name?: string
  arguments?: Record<string, unknown>
  result?: string
}

/** Arguments accepted by the agent run: progress hooks plus attached images. */
interface BenchRunOptions {
  images?: readonly import('../core/llm/index.ts').ImageAttachmentRef[]
  maxRounds?: number
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, result: string) => void
}

/** Parse one tool-call argument string into an object for the trace. */
function argsOf(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return { raw }
  }
}

/**
 * Run one bench task.
 *
 * @param agent - the agent service, already routed to the bench model.
 * @param options - model URL, key, and the task prompt.
 * @param workdir - directory the runner started us in; outputs and trace go here.
 * @returns the process exit code (0 on success).
 */
export async function runBench(
  agent: AgentService,
  options: BenchOptions,
  workdir: string,
  attachments: AttachmentStore,
): Promise<number> {
  const started = Date.now()
  const trace: TraceLine[] = []
  let seq = 0

  const push = (line: Omit<TraceLine, 'seq' | 'time'>): void => {
    trace.push({ seq: seq++, time: Date.now(), ...line })
  }

  // Download images and files the prompt links, so the model sees the images
  // and the files are readable from the workdir.
  const prepared = await preparePrompt(options.prompt, attachments, workdir)
  if (prepared.images.length > 0 || prepared.files.length > 0) {
    process.stderr.write(`attachments: ${prepared.images.length} image(s), ${prepared.files.length} file(s)\n`)
  }

  // Turn 0 is reserved for a pre-turn system prompt, which this agent does not
  // record; the first user message is turn 1, matching the bench example.
  push({ turn: 1, role: 'user', content: prepared.prompt })

  let turn = 1
  let answer: string
  let toolCalls = 0
  try {
    answer = await agent.run(prepared.prompt, {
      images: prepared.images,
      // Bench tasks need multi-step search and reading; 60 rounds keeps a
      // deep task from failing on the loop default while staying under the
      // per-task time limit.
      maxRounds: 60,
      onToolCall: (name, args) => {
        toolCalls++
        push({ turn, role: 'assistant', content: '' })
        push({ turn, role: 'tool', name, arguments: argsOf(args) })
      },
      onToolResult: (_name, result) => {
        const last = trace[trace.length - 1]
        // Keep the trace well under the 4 MiB submission limit: a long page
        // result is not worth a rejected task.
        if (last?.role === 'tool') last.result = result.slice(0, 800)
      },
    } satisfies BenchRunOptions)
    push({ turn, role: 'assistant', content: answer })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`agent error: ${message}\n`)
    push({ turn, role: 'assistant', content: `ERROR: ${message}` })
    answer = `ERROR: ${message}`
  }

  // Per-task timing, written beside the trace so a run can be profiled even
  // though the runner swallows stderr.
  const elapsedMs = Date.now() - started
  await writeFile(join(workdir, 'timing.json'), JSON.stringify({
    prompt: options.prompt.slice(0, 120),
    elapsedMs,
    toolCalls,
    rounds: turn,
    images: prepared.images.length,
    files: prepared.files.length,
    answer: answer.slice(0, 200),
  }) + '\n', 'utf8')

  const tracePath = join(workdir, 'trace.jsonl')
  await writeFile(tracePath, trace.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')

  const result = {
    answer,
    outputs: [] as Array<{ path: string; content: string }>,
    trace: tracePath,
  }
  process.stdout.write(`\n<hb_result>${JSON.stringify(result)}</hb_result>\n`)
  process.stderr.write(`bench task finished in ${Date.now() - started}ms\n`)
  return 0
}


/**
 * Build a minimal host for one bench task and run it.
 *
 * The runner supplies the model URL and key, so this mounts only that route
 * plus the bench preset, runs the task, and releases the context. Keeping the
 * assembly here lets `main.ts` stay a thin dispatcher.
 */
export async function runBenchMain(bench: BenchOptions): Promise<number> {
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
      // The bench model id is platform-specific. Override it with
      // BENCH_MODEL when the runner's model is not the default route.
      model: process.env['BENCH_MODEL']?.trim() || 'deepseek-flash',
    })
    await ctx.plugin(PresetRegistry)
    const preset = await loadPresetFile(BENCH_PRESET_FILE)
    await ctx.presets.mount(preset, resolvePresetPlugin)

    return await runBench(ctx.agent, bench, process.cwd(), ctx.attachments)
  } finally {
    await ctx.fiber.dispose()
  }
}
