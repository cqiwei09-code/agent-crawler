// 参考：deepseek-ai/deepseek-harness packages/core/agent-loop/src/agent.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只实现最小闭环：非流式请求、按顺序执行工具、把结果写回 session
// 并继续下一轮。会话可以跨多个问题复用同一 session。未复制 inbox、
// turn queue、重试、流式事件和 scope。

import { AsyncLocalStorage } from 'node:async_hooks'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../llm/index.ts'
import type {
  AssistantMessage,
  ContentBlock,
  ImageAttachmentRef,
  Message,
  TokenUsage,
  ToolCallBlock,
  ToolSchema,
} from '../llm/index.ts'

import type { Session } from '../session/index.ts'
import type {} from '../session/index.ts'
import type {} from '../system-prompt/index.ts'
import type {} from '../tools/registry.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}

/** Per-ask options: progress hooks plus optional images attached to the prompt. */
export interface AskOptions extends RunOptions {
  /** Image references to attach to this user message, in order. */
  images?: readonly ImageAttachmentRef[]
}

/** Per-run hooks; used by the CLI and bench runner to show or trace progress. */
export interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string, callId: string) => void
  onToolResult?: (name: string, result: string, callId: string) => void
  /** Called after each LLM completion that reports token usage. */
  onUsage?: (usage: TokenUsage) => void
  /** Override the per-turn round cap; the loop default applies when omitted. */
  maxRounds?: number
  /** Soft Unix-ms deadline after which no further tool rounds are started. */
  deadlineMs?: number
  /** When true, request one final tool-free synthesis answer upon hitting maxRounds or deadlineMs. */
  synthesizeOnLimit?: boolean
  /** When true, fold stale tool outputs (>1 round old) and drop initial images from round 3+ in the LLM request view. */
  compactHistory?: boolean
  /** Optional specialized system prompt (used by isolated research subagents). */
  systemPromptOverride?: string
  /** Tool names excluded from this turn's schema (prevents subagent recursion). */
  excludeTools?: readonly string[]
  /** Marks this turn as a supervised child subagent so usage & tool hooks bubble to the root turn. */
  isSubagent?: boolean
  /** Display label for child subagent telemetry. */
  subagentLabel?: string
  /** When true ("没用的就掐掉"), hitting 2 consecutive unproductive rounds exits the tool loop early. */
  abortOnStall?: boolean
  /** Notified when `abortOnStall` prunes a stalled child turn early. */
  onStallAbort?: (round: number, reason: string) => void
  /** Observer hooks fired when child subagents execute tools inside this root turn. */
  onSubagentTool?: {
    onCall?: (subtask: string, name: string, argumentsJson: string, callId: string) => void
    onResult?: (subtask: string, name: string, result: string, callId: string) => void
  }
}

interface ParentTurnContext {
  onUsage?: (usage: TokenUsage) => void
  onSubagentTool?: RunOptions['onSubagentTool']
}

const parentTurnStorage = new AsyncLocalStorage<ParentTurnContext>()

/** Selected provider/model route for a session. */
export interface AgentRoute {
  provider: string
  model: string
}

/** A live session that answers one or more questions with shared history. */
export interface AgentConversation {
  /** Ask one question; earlier questions and answers stay model-visible. */
  ask(question: string, options?: AskOptions): Promise<string>
  /** Detach the session. Later `ask` calls reject. */
  close(): void
}

/** Maximum assistant turns before the loop gives up. */
const MAX_ROUNDS = 24

/** Number of recent assistant/tool rounds whose full tool results remain uncompressed. */
const FULL_TOOL_ROUNDS = 1

/** Tool results older than FULL_TOOL_ROUNDS and longer than this are folded in the request projection. */
const STALE_TOOL_THRESHOLD = 420
const STALE_TOOL_HEAD = 260
const STALE_TOOL_TAIL = 100

/** Read-only tools whose exact duplicate calls within one turn can be short-circuited. */
const IDEMPOTENT_TOOLS = new Set(['web_search', 'web_fetch', 'web_fetch_many', 'read_file'])

/** Error patterns indicating a host is blocking automated fetches (login wall / anti-bot / 403). */
const BLOCKED_FETCH_PATTERN = /HTTP 40[13]\b|anti-bot|captcha|access denied|安全验证|登录/i

/** Number of blocked fetches to the same host before tripping the per-turn circuit breaker. */
const HOST_BLOCK_LIMIT = 2

/** Consecutive unproductive rounds before injecting a pivot interrupt or pruning a subagent. */
const STALL_ROUND_LIMIT = 2

/** Extract snippet URLs (`URL: https://...`) from `web_search` tool output. */
export function extractSearchUrls(text: string): string[] {
  const urls: string[] = []
  const pattern = /^\s*URL:\s*(https?:\/\/\S+)/gm
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) urls.push(match[1])
  }
  return urls
}

/** Visible text of one assistant message. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** Keep only the tool calls the model requested. */
function toolCallsOf(message: AssistantMessage): ToolCallBlock[] {
  return message.content.filter((block): block is ToolCallBlock => block.type === 'tool-call')
}

/** Slice text without splitting a UTF-16 surrogate pair at `end`. */
function safeSliceStart(text: string, end: number): string {
  if (end <= 0) return ''
  if (end >= text.length) return text
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/** Slice the last `count` chars without splitting a UTF-16 surrogate pair at the start. */
function safeSliceTail(text: string, count: number): string {
  if (count <= 0) return ''
  if (count >= text.length) return text
  const start = text.length - count
  const first = text.charCodeAt(start)
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start)
}

/** Canonicalize tool arguments JSON so identical calls with different key ordering deduplicate. */
function callSignature(name: string, rawArgs: string): string {
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const sorted = Object.keys(parsed as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (parsed as Record<string, unknown>)[key]
          return acc
        }, {})
      return `${name}:${JSON.stringify(sorted)}`
    }
  } catch {
    // Fall back to raw arguments string.
  }
  return `${name}:${rawArgs.trim()}`
}

/** Extract hostname from `web_fetch` arguments, if valid. */
function fetchHostOf(rawArgs: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as { url?: unknown }
    if (typeof parsed.url !== 'string') return undefined
    return new URL(parsed.url).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Project derived session messages into a compact request view for the LLM.
 *
 * The immutable Session log is never mutated. Instead:
 * 1. Tool results from older than the latest 2 assistant rounds are folded
 *    down to head + tail when longer than 600 chars, preventing O(N^2) growth.
 * 2. User image blocks are sent in full on rounds 1–2 and omitted from round
 *    3 onward so the same base64 image is not re-billed on every later turn.
 */
export function projectMessagesForLlm(
  messages: readonly Message[],
  round: number,
): Message[] {
  const assistantIndices: number[] = []
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]?.role === 'assistant') assistantIndices.push(index)
  }
  const keepFullFrom = assistantIndices.length > FULL_TOOL_ROUNDS
    ? (assistantIndices[assistantIndices.length - FULL_TOOL_ROUNDS] ?? 0)
    : 0
  const dropImages = round >= 3

  return messages.map((message, index) => {
    if (dropImages && message.role === 'user' && message.content.some((block) => block.type === 'image')) {
      const kept = message.content.filter((block) => block.type !== 'image')
      return {
        ...message,
        content: [
          ...kept,
          { type: 'text', text: '\n[前序轮次已查看附带图片]' },
        ],
      }
    }

    if (message.role === 'tool' && index < keepFullFrom) {
      let changed = false
      const compacted: ContentBlock[] = []
      for (const block of message.content) {
        if (block.type === 'image') {
          if (dropImages) {
            changed = true
            continue
          }
          compacted.push(block)
          continue
        }
        if (block.type === 'text' && block.text.length > STALE_TOOL_THRESHOLD) {
          changed = true
          const omitted = block.text.length - STALE_TOOL_HEAD - STALE_TOOL_TAIL
          compacted.push({
            type: 'text',
            text: `${safeSliceStart(block.text, STALE_TOOL_HEAD)}\n...[历史工具输出已折叠 ${omitted} 字符]...\n${safeSliceTail(block.text, STALE_TOOL_TAIL)}`,
          })
          continue
        }
        compacted.push(block)
      }
      if (!changed) return message
      return {
        ...message,
        content: compacted.length > 0 ? compacted : [{ type: 'text', text: '[历史工具输出已折叠]' }],
      }
    }

    return message
  })
}

/**
 * Minimal event-sourced turn loop (`ctx.agentLoop`).
 *
 * A conversation owns one session and records the prompt/user input, then
 * appends one assistant message per request and one tool result per executed
 * call. Message history is always derived from that log, never held separately.
 */
export class AgentLoop extends Service {
  static readonly inject = ['llm', 'tools', 'systemPrompt', 'sessions']

  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
  }

  /**
   * Open a conversation backed by one live session.
   *
   * @param route - provider/model used by every question in the conversation.
   * @returns a conversation; callers must `close()` it when done.
   */
  open(
    route: AgentRoute,
    openOptions: { systemPromptOverride?: string; excludeTools?: readonly string[] } = {},
  ): AgentConversation {
    const systemPrompt = openOptions.systemPromptOverride ?? this.ctx.systemPrompt.render()
    const excluded = openOptions.excludeTools?.length ? new Set(openOptions.excludeTools) : undefined
    const tools = excluded === undefined
      ? this.ctx.tools.schemas()
      : this.ctx.tools.schemas().filter((schema) => !excluded.has(schema.name))
    const session = this.ctx.sessions.prepare()
    const detach = this.ctx.sessions.enter(session)

    try {
      this.ctx.sessions.announce(session)

      session.append('system/message', {
        turn: 1,
        step: 0,
        message: createSystemMessage(systemPrompt),
      }, { surfaceOp: 'append' })
    } catch (error) {
      detach()
      throw error
    }

    let turn = 0
    let closed = false
    return {
      ask: async (question, options = {}) => {
        if (closed) throw new Error('conversation is closed')
        const input = question.trim()
        if (!input) throw new Error('question is required')
        // shortcut: 工具集在会话开始时固定，后续问题复用同一组 schema。
        return this.runTurn(session, ++turn, input, route, options, tools)
      },
      close: () => {
        if (closed) return
        closed = true
        detach()
      },
    }
  }

  /**
   * Research one question in a fresh session, then release it.
   *
   * @param question - trimmed user input.
   * @param options - provider/model route, cancellation, and progress hooks.
   * @returns the final assistant text.
   */
  async run(question: string, options: AskOptions & AgentRoute): Promise<string> {
    const conversation = this.open(options, {
      ...(options.systemPromptOverride === undefined ? {} : { systemPromptOverride: options.systemPromptOverride }),
      ...(options.excludeTools === undefined ? {} : { excludeTools: options.excludeTools }),
    })
    try {
      return await conversation.ask(question, options)
    } finally {
      conversation.close()
    }
  }

  /** Run one user turn through model/tool rounds inside a session. */
  private async runTurn(
    session: Session,
    turn: number,
    question: string,
    route: AgentRoute,
    options: AskOptions,
    tools: readonly ToolSchema[],
  ): Promise<string> {
    if (options.isSubagent !== true) {
      return parentTurnStorage.run(
        {
          ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
          ...(options.onSubagentTool === undefined ? {} : { onSubagentTool: options.onSubagentTool }),
        },
        () => this.executeTurn(session, turn, question, route, options, tools),
      )
    }
    return this.executeTurn(session, turn, question, route, options, tools)
  }

  /** Inner turn runner; separated so root turns establish AsyncLocalStorage telemetry context. */
  private async executeTurn(
    session: Session,
    turn: number,
    question: string,
    route: AgentRoute,
    options: AskOptions,
    tools: readonly ToolSchema[],
  ): Promise<string> {
    const parentCtx = options.isSubagent === true ? parentTurnStorage.getStore() : undefined
    const reportUsage = (usage: TokenUsage): void => {
      options.onUsage?.(usage)
      parentCtx?.onUsage?.(usage)
    }
    const images = options.images ?? []
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: question },
        ...images.map((attachment) => ({ type: 'image' as const, attachment })),
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const seenCalls = new Set<string>()
    const blockedHosts = new Map<string, number>()
    const seenSearchUrls = new Set<string>()
    let stallStreak = 0
    const maxRounds = options.maxRounds ?? MAX_ROUNDS
    for (let round = 1; round <= maxRounds; round++) {
      options.signal?.throwIfAborted()
      if (round > 1 && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        break
      }

      const derived = session.deriveMessages()
      const messages = options.compactHistory === true
        ? projectMessagesForLlm(derived, round)
        : derived

      const result = await this.ctx.llm.complete({
        provider: route.provider,
        model: route.model,
        messages,
        ...(tools.length === 0 ? {} : { tools }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (result.usage !== undefined) reportUsage(result.usage)

      session.append('assistant/message', {
        turn,
        step: round,
        message: result.message,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      }, { surfaceOp: 'append' })

      const calls = toolCallsOf(result.message)
      if (calls.length === 0) return textOf(result.message.content).trim()

      // Run the calls of one assistant turn concurrently. Independent tool
      // calls (for example several read_image or web_fetch calls) would
      // otherwise serialize, and the model already asked for all of them.
      // Logs are still appended in call order, so replay stays deterministic.
      const outcomes = await Promise.all(calls.map(async (call) => {
        options.onToolCall?.(call.name, call.arguments, call.id)
        parentCtx?.onSubagentTool?.onCall?.(options.subagentLabel ?? "subagent", call.name, call.arguments, call.id)
        const signature = IDEMPOTENT_TOOLS.has(call.name)
          ? callSignature(call.name, call.arguments)
          : undefined
        if (signature !== undefined && seenCalls.has(signature)) {
          const preview = `[已在本轮执行过相同的 ${call.name} 调用，请直接参考已有结果或更换关键词/URL]`
          return {
            call,
            content: [{ type: 'text' as const, text: preview }],
            isError: false,
            preview,
          }
        }

        const host = call.name === 'web_fetch' ? fetchHostOf(call.arguments) : undefined
        if (host !== undefined && (blockedHosts.get(host) ?? 0) >= HOST_BLOCK_LIMIT) {
          const preview = `Tool error: host ${host} repeatedly blocked fetching (403/login/anti-bot); record it as an inaccessible source or use web_search with site:${host}`
          return {
            call,
            content: [{ type: 'text' as const, text: preview }],
            isError: true,
            preview,
          }
        }

        let content: readonly ContentBlock[]
        let isError = false
        let preview = ''
        try {
          const output = await this.ctx.tools.execute(call.name, call.arguments, options.signal)
          if (signature !== undefined) seenCalls.add(signature)
          if (typeof output === 'string') {
            content = [{ type: 'text', text: output }]
            preview = output
            if (host !== undefined && output.length < 1_500 && BLOCKED_FETCH_PATTERN.test(output)) {
              blockedHosts.set(host, (blockedHosts.get(host) ?? 0) + 1)
            }
          } else {
            // Non-text output (for example an image) reaches the model as blocks.
            content = output
            preview = `[${output.map((block) => block.type).join(', ')}]`
          }
        } catch (error) {
          isError = true
          preview = `Tool error: ${error instanceof Error ? error.message : String(error)}`
          content = [{ type: 'text', text: preview }]
          if (host !== undefined && BLOCKED_FETCH_PATTERN.test(preview)) {
            blockedHosts.set(host, (blockedHosts.get(host) ?? 0) + 1)
          }
        }
        return { call, content, isError, preview }
      }))

      // Evaluate search/fetch progress for stall detection ("打断，换角度思考" / "子代理没用的就掐掉").
      let madeProgress = false
      for (const outcome of outcomes) {
        const dup = outcome.preview.startsWith('[已在本轮执行过')
        const blocked = outcome.call.name === 'web_fetch' && BLOCKED_FETCH_PATTERN.test(outcome.preview)
        if (outcome.isError || dup || blocked) continue
        if (outcome.call.name === 'web_search') {
          const urls = extractSearchUrls(outcome.preview)
          let fresh = 0
          for (const u of urls) {
            if (!seenSearchUrls.has(u)) {
              seenSearchUrls.add(u)
              fresh++
            }
          }
          if (urls.length > 0 && (fresh >= 2 || fresh / urls.length >= 0.3 || (seenSearchUrls.size === fresh && fresh >= 1))) {
            madeProgress = true
          }
        } else if (outcome.preview.trim().length >= 80) {
          madeProgress = true
        }
      }
      stallStreak = madeProgress ? 0 : stallStreak + 1
      const hitStall = stallStreak >= STALL_ROUND_LIMIT
      const shouldPruneSubagent = hitStall && options.abortOnStall === true
      const shouldInjectPivot = hitStall && options.abortOnStall !== true && round < maxRounds
      if (shouldInjectPivot) stallStreak = 0

      const nearLimit = options.maxRounds !== undefined && round >= Math.max(5, maxRounds - 2) && round < maxRounds
      for (let i = 0; i < outcomes.length; i++) {
        const { call, isError, preview } = outcomes[i]!
        const rawContent = outcomes[i]!.content
        const notices: string[] = []
        if (i === outcomes.length - 1) {
          if (shouldInjectPivot) {
            notices.push('\n[监控打断：连续 2 轮检索未获得新的一手证据或被目标站拦截。请立即停止在原方向重复检索，换角度思考：1) 改搜权威媒体报道、行业/学术转载、GitHub 开源归档或百科词条；2) 换用英文/别名/机构全称检索；3) 若核心数据已由多条独立索引摘要交叉确认，请直接整理作答并如实说明无法直连的页面。]')
          } else if (nearLimit) {
            notices.push(`\n[提示：当前第 ${round}/${maxRounds} 轮，如已拿到核心证据请下一轮直接给出最终答案]`)
          }
        }
        const content = notices.length > 0
          ? [...rawContent, { type: 'text' as const, text: notices.join('') }]
          : rawContent
        session.append('tool/call', {
          turn,
          step: round,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
        })
        session.append('tool/result', {
          turn,
          step: round,
          message: createToolResultMessage({
            callId: call.id,
            content,
            isError,
          }),
        }, { surfaceOp: 'append' })
        options.onToolResult?.(call.name, preview, call.id)
        parentCtx?.onSubagentTool?.onResult?.(options.subagentLabel ?? 'subagent', call.name, preview, call.id)
      }

      if (shouldPruneSubagent) {
        options.onStallAbort?.(round, '连续 2 轮无新证据或目标受阻')
        break
      }
    }

    if (options.synthesizeOnLimit === true) {
      options.signal?.throwIfAborted()
      session.append('user/message', createUserMessage({
        content: [{
          type: 'text',
          text: '已达到检索轮数或时间预算上限，请立即停止调用工具，直接基于已获取的证据给出准确、简短的最终答案；若关键信息未公开或证据不足，请如实说明。',
        }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const derived = session.deriveMessages()
      const messages = options.compactHistory === true
        ? projectMessagesForLlm(derived, maxRounds + 1)
        : derived
      const synthesis = await this.ctx.llm.complete({
        provider: route.provider,
        model: route.model,
        messages,
        ...(tools.length === 0 ? {} : { tools, toolChoice: 'none' as const }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (synthesis.usage !== undefined) reportUsage(synthesis.usage)
      session.append('assistant/message', {
        turn,
        step: maxRounds + 1,
        message: synthesis.message,
        ...(synthesis.usage === undefined ? {} : { usage: synthesis.usage }),
      }, { surfaceOp: 'append' })
      const finalText = textOf(synthesis.message.content).trim()
      if (finalText.length > 0) return finalText
    }

    throw new Error(`agent reached ${maxRounds} rounds without a final answer`)
  }
}
