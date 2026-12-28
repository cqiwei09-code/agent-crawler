/**
 * Supervised parallel research subagent tool (`tool-subagent`).
 *
 * Implements the three research-agent supervision principles:
 * 1. Fresh isolated context ("注入新的上下文"): each subtask runs in its own
 *    Cordis session; raw scraped pages are discarded on exit and only a
 *    compact distilled evidence summary + URLs return to the parent agent.
 * 2. Active monitoring & pruning ("监控，没用的就掐掉"): each subtask gets a
 *    strict round cap (4 rounds), hard timeout, and `abortOnStall: true` so
 *    dead-end branches are cut off after 2 unproductive rounds without
 *    dragging down sibling tasks or the parent loop.
 * 3. Zero recursion: subagents automatically exclude `research_subtasks` from
 *    their tool schema.
 */

import type { Context } from '@deepseek-ai/cordis'
import { getParentTurnContext } from '../../core/agent-loop/index.ts'
import type {} from '../../core/agent/index.ts'
import type {} from '../../core/tools/registry.ts'

/** Cordis plugin name. */
export const name = 'tool-subagent'

/** Requires the tool registry and the agent service. */
export const inject = ['tools', 'agent']

/** Maximum subtasks accepted in one parallel batch. */
const MAX_SUBTASKS = 4

/** Maximum concurrent subtasks running at once. */
const SUBTASK_CONCURRENCY = 3

/** Default per-subtask tool-round cap ("短预算"). */
const DEFAULT_MAX_ROUNDS = 3

/** Default soft deadline (ms) before final synthesis is requested. */
const DEFAULT_SOFT_DEADLINE_MS = 38_000

/** Default hard timeout (ms) after which a hung subtask is aborted. */
const DEFAULT_HARD_TIMEOUT_MS = 48_000

/** Maximum characters retained from each subtask's distilled report. */
const DISTILLED_MAX_CHARS = 3_600

/** Focused researcher system prompt used inside isolated child sessions. */
export const SUBAGENT_SYSTEM_PROMPT = `你是受主代理调度的专项研究子代理，只负责独立查清分配给你的单一子任务。

执行准则：
1. 直奔一手权威来源（官网公告、原始论文/决议、主流媒体报道、权威归档），通常 1～4 轮完成。
2. 抓长网页优先带 focus 或 offset 续读参数；遇到 403/反爬/登录墙绝不重复硬抓，立即换角度改搜媒体专访、转载全文、开源归档或用 site: 查索引摘要。
3. 输出提纯后的高密度证据：单事实查证保持 300 字以内；若子任务要求汇总多条列表/表格记录，完整保留每条记录的关键字段，不省略。需包含：
   - 明确结论（精确日期、数字、单位、原文字段、姓名/学历等）；
   - 关键原文短引（如需逐字核对）；
   - 一手来源标题与完整 URL；
   - 若某项信息经核查确未公开或来源受阻，如实写明证据边界，严禁猜测。`

/** Plugin configuration (allows tests to tighten timeouts/rounds). */
export interface SubagentPluginConfig {
  maxRounds?: number
  softDeadlineMs?: number
  hardTimeoutMs?: number
  concurrency?: number
  toolConcurrency?: number
}

interface SubtaskSpec {
  title: string
  question: string
  hint?: string
}

/** Surrogate-safe prefix slice. */
function safeSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const last = text.charCodeAt(maxChars - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars
  return `${text.slice(0, end)}...[已截断]`
}

/** Validate and normalize raw `tasks` arguments from the LLM. */
function parseSubtasks(rawArgs: unknown): SubtaskSpec[] {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    throw new Error('arguments must be an object')
  }
  const rawTasks = (rawArgs as Record<string, unknown>)['tasks']
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new Error('tasks must be a non-empty array')
  }
  if (rawTasks.length > MAX_SUBTASKS) {
    throw new Error(`tasks must contain at most ${MAX_SUBTASKS} entries`)
  }
  return rawTasks.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`tasks[${index}] must be an object`)
    }
    const obj = entry as Record<string, unknown>
    const title = typeof obj['title'] === 'string' ? obj['title'].trim() : ''
    const question = typeof obj['question'] === 'string' ? obj['question'].trim() : ''
    const hint = typeof obj['hint'] === 'string' && obj['hint'].trim() !== ''
      ? obj['hint'].trim()
      : undefined
    if (!title) throw new Error(`tasks[${index}].title is required`)
    if (!question) throw new Error(`tasks[${index}].question is required`)
    return { title, question, ...(hint === undefined ? {} : { hint }) }
  })
}

/** Bounded-concurrency mapper preserving input order. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index]!, index)
    }
  })
  await Promise.all(runners)
  return results
}

/** Register the `research_subtasks` tool on `ctx.tools`. */
export function apply(ctx: Context, config: SubagentPluginConfig = {}): void {
  const maxRounds = config.maxRounds ?? DEFAULT_MAX_ROUNDS
  const softDeadlineMs = config.softDeadlineMs ?? DEFAULT_SOFT_DEADLINE_MS
  const hardTimeoutMs = config.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
  const concurrency = config.concurrency ?? SUBTASK_CONCURRENCY
  const toolConcurrency = config.toolConcurrency

  ctx.effect(() => ctx.tools.register({
    name: 'research_subtasks',
    description:
      'Spawn 2–4 supervised parallel research subagents ONLY when a task requires looking up >=3 independent entities/sub-questions or batch-collecting multi-row table data across many pages. Each subagent runs in an isolated cold session; for 1–2 targets or single-product/single-chain lookups, use direct web_search/web_fetch in the main loop instead to preserve prompt cache and save tokens.',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SUBTASKS,
          description: 'Independent research subtasks to execute concurrently.',
          items: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'Short label for this subtask (e.g. "方旭明2017南邮报告日期").',
              },
              question: {
                type: 'string',
                description: 'Self-contained research question with all required constraints (entity names, dates, exact fields needed).',
              },
              hint: {
                type: 'string',
                description: 'Optional search angle or target domain hint.',
              },
            },
            required: ['title', 'question'],
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
    async execute(rawArgs, parentSignal) {
      const tasks = parseSubtasks(rawArgs)
      const parentCtx = getParentTurnContext()
      if (parentCtx?.deadlineMs !== undefined) {
        const parentRemaining = parentCtx.deadlineMs - Date.now()
        if (parentRemaining < 18_000) {
          return '[主任务剩余时间不足 18 秒，不再启动子代理批次，请直接用 web_search/web_fetch 快速补证或基于已有证据收口作答]'
        }
      }
      const inheritedExcludes = [...new Set(['research_subtasks', ...(parentCtx?.excludeTools ?? [])])]

      const sections = await mapConcurrent(tasks, concurrency, async (task, index) => {
        if (parentSignal?.aborted) {
          return `### 子任务 ${index + 1}/${tasks.length}：${task.title} [因主任务时间预算耗尽已跳过]`
        }
        const started = Date.now()
        const label = `${index + 1}/${tasks.length}:${task.title}`
        let rounds = 0
        let toolCalls = 0
        let prunedReason: string | undefined

        const parentRemaining = parentCtx?.deadlineMs !== undefined
          ? Math.max(8_000, parentCtx.deadlineMs + 3_000 - started)
          : hardTimeoutMs
        const effHardMs = Math.min(hardTimeoutMs, parentRemaining)
        const effSoftMs = Math.min(softDeadlineMs, Math.max(8_000, effHardMs - 12_000))

        const timeoutSignal = AbortSignal.timeout(effHardMs)
        const signal = parentSignal
          ? AbortSignal.any([parentSignal, timeoutSignal])
          : timeoutSignal

        const prompt = task.hint === undefined
          ? task.question
          : `${task.question}\n检索提示：${task.hint}`

        try {
          const distilled = await ctx.agent.run(prompt, {
            signal,
            isSubagent: true,
            subagentLabel: label,
            systemPromptOverride: SUBAGENT_SYSTEM_PROMPT,
            excludeTools: inheritedExcludes,
            maxRounds,
            ...(toolConcurrency === undefined ? {} : { toolConcurrency }),
            deadlineMs: started + effSoftMs,
            synthesizeOnLimit: true,
            preserveCacheOnSynthesis: true,
            historyCompaction: 'subagent',
            abortOnStall: true,
            onToolCall: () => {
              toolCalls++
            },
            onUsage: () => {
              rounds++
            },
            onStallAbort: (_round, reason) => {
              prunedReason = reason
            },
          })

          const elapsed = ((Date.now() - started) / 1_000).toFixed(1)
          const status = prunedReason !== undefined
            ? `无进展已早停(${prunedReason})`
            : '完成'
          const clean = safeSlice(distilled.trim() || '(未产出有效结论)', DISTILLED_MAX_CHARS)
          return `### 子任务 ${index + 1}/${tasks.length}：${task.title} [${status} | ${rounds} 轮/${toolCalls} 次工具 | ${elapsed}s]\n${clean}`
        } catch (error) {
          const elapsed = ((Date.now() - started) / 1_000).toFixed(1)
          const reason = parentSignal?.aborted
            ? '主任务时间预算已到提前收敛'
            : timeoutSignal.aborted
              ? `超时已掐断 (${effHardMs}ms)`
              : (error instanceof Error ? error.message : String(error))
          return `### 子任务 ${index + 1}/${tasks.length}：${task.title} [监控止损: ${reason} | ${elapsed}s]\n该支线未能完成，请基于其余子任务证据或换角度补查。`
        }
      })

      return sections.join('\n\n')
    },
  }), 'tool:research_subtasks')
}
