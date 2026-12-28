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
import { BLOCKED_OR_ERROR_SHELL_PATTERN, isBlockedOrErrorShell } from '../support/web-shell.ts'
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
  /** Cap on concurrent tool executions within one assistant turn (unbounded when omitted). */
  toolConcurrency?: number
  /** Round interval for periodic advisor checks; 0 disables periodic checks (defaults to 4). */
  advisorInterval?: number
  /** Soft Unix-ms deadline after which no further tool rounds are started. */
  deadlineMs?: number
  /** When true, request one final tool-free synthesis answer upon hitting maxRounds or deadlineMs. */
  synthesizeOnLimit?: boolean
  /** When true, try final synthesis with toolChoice='auto' first to preserve KV prompt cache before falling back to 'none'. */
  preserveCacheOnSynthesis?: boolean
  /** When true, fold stale tool outputs (>1 round old) and drop initial images from round 3+ in the LLM request view. */
  compactHistory?: boolean
  /**
   * Context compaction mode:
   * - 'none': keep full history (default when compactHistory is false/omitted).
   * - 'sliding': legacy per-round folding (selected when compactHistory is true).
   * - 'checkpoint': KV-cache-friendly tiered compaction at discrete round checkpoints (R5 & R9):
   *   folds stale web_search signposts to compact 1-line digests, trims only oversized (>4500c)
   *   stale fetches while keeping normal primary pages untouched, and retains the latest 2 tool images.
   */
  historyCompaction?: 'none' | 'sliding' | 'checkpoint' | 'subagent'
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

export interface ParentTurnContext {
  onUsage?: (usage: TokenUsage) => void
  onSubagentTool?: RunOptions['onSubagentTool']
  deadlineMs?: number
  excludeTools?: readonly string[]
  blockedHosts?: Map<string, number>
}

const parentTurnStorage = new AsyncLocalStorage<ParentTurnContext>()

/** Read active root-turn supervision context (used by research_subtasks to inherit deadline, blockedHosts, and excludeTools). */
export function getParentTurnContext(): ParentTurnContext | undefined {
  return parentTurnStorage.getStore()
}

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
const IDEMPOTENT_TOOLS = new Set(['web_search', 'web_fetch', 'web_fetch_many', 'read_file', 'read_image'])

/** Error patterns indicating a host is blocking automated fetches (shared SSOT with web-fetch). */
const BLOCKED_FETCH_PATTERN = BLOCKED_OR_ERROR_SHELL_PATTERN

/** Number of blocked fetches to the same host before tripping the per-turn circuit breaker. */
const HOST_BLOCK_LIMIT = 2

/** Consecutive unproductive rounds before injecting a pivot interrupt or pruning a subagent. */
const STALL_ROUND_LIMIT = 2

/** Round interval for the periodic advisor check (independent of stall signals). */
const ADVISOR_INTERVAL = 4

/**
 * System prompt for the stall advisor.
 *
 * When the main loop is stuck, a small isolated LLM call reads the recent
 * state and suggests a concrete next step instead of injecting a fixed text.
 */
const STALL_ADVISOR_PROMPT = `你是研究监控代理，独立复核主代理当前的检索进展。
根据提供的「当前进展摘要」，给出 1～3 条具体的下一步建议（不超过 140 字）：
- 若目标站点已触发 401/403/登录墙或搜索摘要已有一致结论，直接建议立即收敛作答，不要再死磕反爬站；
- 若主代理停留在二级转载且一手公开来源可达，提醒其回溯最早的一手出处并区分原创者与传播者；
- 严禁建议重抓「已抓取 URL」列表里的页面。
只输出建议本身，不要解释。`

/**
 * Ask an isolated advisor for a concrete next step after a stall.
 *
 * Runs a one-shot, tool-free completion so it cannot recurse into the loop.
 * Returns undefined when the call fails; callers fall back to a generic notice.
 */
async function requestStallAdvice(
  llm: { complete: (request: any) => Promise<{ message: { content: readonly ContentBlock[] }; usage?: TokenUsage }> },
  route: { provider: string; model: string },
  summary: string,
  signal?: AbortSignal,
  onUsage?: (usage: TokenUsage) => void,
): Promise<string | undefined> {
  try {
    const result = await llm.complete({
      provider: route.provider,
      model: route.model,
      messages: [
        createSystemMessage(STALL_ADVISOR_PROMPT),
        createUserMessage({
          content: [{ type: 'text', text: summary }],
          source: { kind: 'user' },
        }),
      ],
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.usage !== undefined) onUsage?.(result.usage)
    const text = result.message.content
      .filter((block: ContentBlock): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block: Extract<ContentBlock, { type: 'text' }>) => block.text)
      .join('')
      .trim()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

/** Build a compact progress summary for the stall advisor. */
function stallSummary(
  round: number,
  maxRounds: number,
  question: string,
  recentQueries: readonly string[],
  fetchedUrls: ReadonlySet<string>,
  outcomes: readonly { call: { name: string }; preview: string }[],
): string {
  const lines: string[] = [`任务：${question}`, `已进行 ${round} 轮检索（上限 ${maxRounds} 轮）。`]
  if (recentQueries.length > 0) {
    lines.push(`最近的搜索词：${recentQueries.slice(-5).join(' | ')}`)
  }
  if (fetchedUrls.size > 0) {
    lines.push(`已抓取 URL（勿建议重抓）：${[...fetchedUrls].slice(-8).join(' | ')}`)
  }
  const recent = outcomes.slice(-3).map((outcome) => {
    const snippet = outcome.preview.replace(/\s+/g, ' ').slice(0, 120)
    return `- ${outcome.call.name}: ${snippet}`
  })
  if (recent.length > 0) lines.push(`最近结果：\n${recent.join('\n')}`)
  return lines.join('\n')
}

/** Run async work over `items` with an optional concurrency cap, preserving order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number | undefined,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (limit === undefined || limit <= 0 || items.length <= limit) {
    return Promise.all(items.map(worker))
  }
  const results: R[] = new Array(items.length)
  let next = 0
  const run = async (): Promise<void> => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/**
 * Split text into comparison tokens: Latin/number words plus Han bigrams.
 *
 * Chinese has no word boundaries, so a whole CJK sentence would otherwise be
 * one token and near-duplicate queries would never match.
 */
function tokenize(text: string): string[] {
  const tokens: string[] = []
  for (const match of text.toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9]+/gu)) {
    const chunk = match[0]
    if (/^\p{Script=Han}+$/u.test(chunk)) {
      if (chunk.length === 1) {
        tokens.push(chunk)
        continue
      }
      for (let i = 0; i < chunk.length - 1; i++) tokens.push(chunk.slice(i, i + 2))
    } else {
      tokens.push(chunk)
    }
  }
  return tokens
}

/**
 * Whether two search queries are near-duplicates.
 *
 * Compares term sets: a query that only reshuffles or lightly edits the same
 * words is the same search again, not a new angle.
 */
function queriesAreSimilar(left: string, right: string): boolean {
  const a = new Set(tokenize(left))
  const b = new Set(tokenize(right))
  if (a.size === 0 || b.size === 0) return false
  let shared = 0
  for (const term of a) if (b.has(term)) shared++
  return shared / (a.size + b.size - shared) >= 0.72
}

/** Read the `query` argument of one tool call. */
function queryOf(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const query = (parsed as Record<string, unknown>)['query']
    return typeof query === 'string' ? query : undefined
  } catch {
    return undefined
  }
}

/** Read the host of the `url` argument of one tool call. */
function hostOf(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const url = (parsed as Record<string, unknown>)['url']
    if (typeof url !== 'string') return undefined
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/**
 * Extract the Summary lines from `web_search` output.
 *
 * The summary text is what actually carries the evidence; two searches that
 * return different URLs but the same summaries have found nothing new.
 */
export function extractSearchSummaries(text: string): string[] {
  const summaries: string[] = []
  const pattern = /^\s*Summary:\s*(.+)$/gm
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const value = match[1]?.trim() ?? ''
    if (value.length > 0) summaries.push(value)
  }
  return summaries
}

/**
 * Whether a batch of search summaries overlaps heavily with what was seen.
 *
 * Splits each summary into word/CJK-run tokens and measures how many are new.
 * A batch that adds almost nothing new is the same content again, even if the
 * URLs differ.
 */
function summariesAddNothingNew(summaries: readonly string[], seen: Set<string>): boolean {
  if (summaries.length === 0) return true
  let total = 0
  let fresh = 0
  for (const summary of summaries) {
    for (const term of tokenize(summary)) {
      total++
      if (!seen.has(term)) fresh++
    }
  }
  if (total === 0) return true
  // Less than 15% new tokens means the result set is effectively a repeat.
  return fresh / total < 0.15
}

/** Record the summary tokens of one search result batch. */
function recordSummaryTokens(summaries: readonly string[], seen: Set<string>): void {
  for (const summary of summaries) {
    for (const term of tokenize(summary)) seen.add(term)
  }
}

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

/**
 * Compress one JSON value for stale-history folding.
 *
 * Long URLs/base64 strings are shortened and big arrays replaced by a count,
 * so scalar facts (answer_count, dates, ids) survive instead of being sliced
 * away by blind head/tail truncation.
 */
function compactJsonValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return `<data:${value.length} chars>`
    return value.length > 80 ? `${value.slice(0, 60)}...<${value.length} chars>` : value
  }
  if (Array.isArray(value)) {
    if (value.length <= 3 && value.every((item) => item === null || typeof item !== 'object')) return value
    return `<array:${value.length} items>`
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= 4) return '<object>'
    const compacted: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      compacted[key] = compactJsonValue(item, depth + 1)
    }
    return compacted
  }
  return value
}

/** Max characters of compressed JSON kept in a folded tool result. */
const FOLDED_JSON_LIMIT = 1_000

/**
 * JSON-aware folding for tool outputs that embed a JSON payload.
 *
 * Returns undefined when the text carries no parseable JSON object/array, so
 * the caller can fall back to plain head/tail folding.
 */
function foldJsonToolText(text: string): string | undefined {
  const candidates: { raw: string; start: number; end: number }[] = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fence !== null) {
    candidates.push({ raw: fence[1] ?? '', start: fence.index, end: fence.index + fence[0].length })
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    candidates.push({ raw: trimmed, start: text.indexOf(trimmed), end: text.length })
  }
  for (const candidate of candidates) {
    const raw = candidate.raw.trim()
    if (raw === '') continue
    // Never destroy a long Markdown article just because it embeds a small ```json snippet.
    if (raw.length < text.length * 0.5) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const header = text.slice(0, candidate.start).trim()
    const headerLine = header === '' ? '' : `${header.replace(/\s+/g, ' ').slice(0, 200)}\n`
    const body = JSON.stringify(compactJsonValue(parsed))
    const clipped = body.length > FOLDED_JSON_LIMIT ? `${body.slice(0, FOLDED_JSON_LIMIT)}...<${body.length} chars>` : body
    const omitted = text.length - clipped.length
    return `${headerLine}${clipped}\n...[历史工具输出已折叠 ${omitted} 字符（保留 JSON 结构化字段）]...`
  }
  return undefined
}

/** Multi-part public suffixes where the registrable domain has 3 labels. */
const MULTI_PART_TLDS = new Set(['com.cn', 'edu.cn', 'gov.cn', 'org.cn', 'net.cn', 'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'com.tw', 'edu.tw', 'com.hk'])

/** Normalize a hostname to its registrable domain so subdomain hopping cannot bypass the breaker. */
function registrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean)
  if (parts.length <= 2) return parts.join('.')
  const lastTwo = parts.slice(-2).join('.')
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return lastTwo
}

/** Extract normalized domain from `web_fetch` arguments, if valid. */
function fetchHostOf(rawArgs: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as { url?: unknown }
    if (typeof parsed.url !== 'string') return undefined
    return registrableDomain(new URL(parsed.url).hostname)
  } catch {
    return undefined
  }
}

/** Extract raw URL string from `web_fetch` arguments, if valid. */
function fetchUrlOf(rawArgs: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as { url?: unknown }
    return typeof parsed.url === 'string' ? parsed.url.trim() : undefined
  } catch {
    return undefined
  }
}

/** Extract non-empty `focus` string from `web_fetch` arguments, if present. */
function fetchFocusOf(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as { focus?: unknown }
    return typeof parsed.focus === 'string' ? parsed.focus.trim() : ''
  } catch {
    return ''
  }
}

/** Extract explicit non-'auto' `provider` string from `web_fetch` arguments, if present. */
function fetchProviderOf(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as { provider?: unknown }
    if (typeof parsed.provider !== 'string') return ''
    const trimmed = parsed.provider.trim()
    return trimmed === 'auto' ? '' : trimmed
  } catch {
    return ''
  }
}

/** Extract positive character `offset` from `web_fetch` arguments, or 0. */
function fetchOffsetOf(rawArgs: string): number {
  try {
    const parsed = JSON.parse(rawArgs) as { offset?: unknown }
    return typeof parsed.offset === 'number' && Number.isFinite(parsed.offset) && parsed.offset > 0
      ? Math.floor(parsed.offset)
      : 0
  } catch {
    return 0
  }
}

/** Extract normalized registrable domains from `web_fetch_many` `urls` array. */
function fetchManyHostsOf(rawArgs: string): string[] {
  try {
    const parsed = JSON.parse(rawArgs) as { urls?: unknown }
    if (!Array.isArray(parsed.urls)) return []
    const hosts: string[] = []
    for (const entry of parsed.urls) {
      if (typeof entry !== 'string') continue
      try {
        hosts.push(registrableDomain(new URL(entry).hostname))
      } catch {
        // Ignore malformed URL entries.
      }
    }
    return hosts
  } catch {
    return []
  }
}

/** Checkpoint thresholds for KV-cache-friendly tiered compaction. */
const CHECKPOINT_FETCH_THRESHOLD = 4_500
const CHECKPOINT_FETCH_HEAD = 2_200
const CHECKPOINT_FETCH_TAIL = 1_000
const CHECKPOINT_TABLE_THRESHOLD = 10_000
const CHECKPOINT_TABLE_HEAD = 6_000
const CHECKPOINT_TABLE_TAIL = 2_000
const CHECKPOINT_MAX_KEPT_TABLES = 2
const CHECKPOINT_SEARCH_SUMMARY_CHARS = 65

/** Detect structured Markdown tables or dense lists whose middle rows must not be shredded at checkpoints. */
function isStructuredTableOrList(text: string): boolean {
  let tableRows = 0
  let listRows = 0
  for (const line of text.split('\n')) {
    if (/^\s*\|[^|]+\|[^|]+\|/.test(line)) {
      tableRows++
      if (tableRows >= 8) return true
    } else if (/^\s*(?:\d+[.)、]|[-*•])\s+\S/.test(line)) {
      listRows++
      if (listRows >= 20) return true
    }
  }
  return false
}

/** Compress one `web_search` tool output into compact 1-line digests preserving title, short fact, and URL. */
function compactSearchToolText(text: string): string {
  const entries = text.split(/\n\n(?=\d+\.\s)/)
  const lines: string[] = []
  for (const entry of entries) {
    const firstLine = entry.split('\n')[0]?.trim() ?? ''
    if (!/^\d+\.\s/.test(firstLine)) continue
    const urlMatch = /^\s*URL:\s*(\S+)/m.exec(entry)
    const sumMatch = /^\s*Summary:\s*(.+)/m.exec(entry)
    const rawSummary = sumMatch?.[1]?.replace(/\s*\[summary truncated\]$/, '').trim() ?? ''
    const summary = rawSummary.length > CHECKPOINT_SEARCH_SUMMARY_CHARS
      ? `${safeSliceStart(rawSummary, CHECKPOINT_SEARCH_SUMMARY_CHARS)}…`
      : rawSummary
    const url = urlMatch?.[1] ?? ''
    lines.push(`${firstLine}${summary ? ` — ${summary}` : ''}${url ? ` [${url}]` : ''}`)
  }
  if (lines.length === 0) return text
  return `[历史搜索索引已压缩]\n${lines.join('\n')}`
}

/**
 * KV-cache-friendly tiered context projection at discrete checkpoints.
 *
 * Unlike per-round sliding compaction (which mutates the prompt prefix every turn
 * and destroys KV caching), this projection freezes the compaction boundary at
 * two discrete checkpoints:
 * - Rounds 1–4: zero compaction (100% prefix stability).
 * - Rounds 5–8: compact tool outputs from rounds 1–3 only (prefix stays frozen across R5–R8).
 * - Rounds 9+: compact tool outputs from rounds 1–7 only (prefix stays frozen across R9+ & synthesis).
 *
 * Tiered retention preserves primary evidence:
 * - `web_search` signposts fold to compact 1-line title + summary-head + URL indexes.
 * - Normal primary pages (`web_fetch` / `web_fetch_many` <= 4500 chars) stay 100% intact;
 *   only oversized (> 4500 chars) dumps trim to head (2200) + tail (1000) or compact JSON.
 * - The latest 2 tool-returned images (`read_image`) stay visible; older extra images drop.
 */
/** Lightweight round-3 compaction for short-lived subagents (3-4 rounds) so raw 20k pages do not compound quadratically. */
function projectMessagesForSubagent(
  messages: readonly Message[],
  round: number,
): Message[] {
  if (round < 3) return [...messages]
  const assistantIndices: number[] = []
  const toolNameByCallId = new Map<string, string>()
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index]
    if (msg?.role === 'assistant') {
      assistantIndices.push(index)
      for (const block of msg.content) {
        if (block.type === 'tool-call') toolNameByCallId.set(String(block.id), block.name)
      }
    }
  }
  const compactUpTo = round >= 4 ? 2 : 1
  if (assistantIndices.length <= compactUpTo) return [...messages]
  const cutoffIndex = assistantIndices[compactUpTo] ?? 0
  return messages.map((message, index) => {
    if (message.role !== 'tool' || index >= cutoffIndex) return message
    const toolName = toolNameByCallId.get(String(message.toolCallId)) ?? ''
    let changed = false
    const compacted: ContentBlock[] = []
    for (const block of message.content) {
      if (block.type === 'text') {
        if (toolName === 'web_search' && block.text.length > 500) {
          const digest = compactSearchToolText(block.text)
          if (digest.length < block.text.length) {
            changed = true
            compacted.push({ type: 'text', text: digest })
            continue
          }
        } else if ((toolName === 'web_fetch' || toolName === 'web_fetch_many') && block.text.length > 4_000) {
          changed = true
          const omitted = block.text.length - 2_000 - 800
          compacted.push({
            type: 'text',
            text: `${safeSliceStart(block.text, 2_000)}\n...[子代理历史长页已折叠中间 ${omitted} 字符]...\n${safeSliceTail(block.text, 800)}`,
          })
          continue
        }
      }
      compacted.push(block)
    }
    return changed ? { ...message, content: compacted } : message
  })
}

export function projectMessagesAtCheckpoints(
  messages: readonly Message[],
  round: number,
): Message[] {
  const compactUpToRound = round >= 13 ? 11 : (round >= 9 ? 7 : (round >= 5 ? 3 : 0))
  if (compactUpToRound === 0) return [...messages]

  const assistantIndices: number[] = []
  const toolNameByCallId = new Map<string, string>()
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index]
    if (msg?.role === 'assistant') {
      assistantIndices.push(index)
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          toolNameByCallId.set(String(block.id), block.name)
        }
      }
    }
  }
  if (assistantIndices.length <= compactUpToRound) return [...messages]
  const cutoffIndex = assistantIndices[compactUpToRound] ?? 0

  // Scan only < cutoffIndex so arrival of a newer image after the checkpoint
  // never mutates earlier prefix messages and breaks KV prompt cache.
  const toolImageIndices: number[] = []
  for (let index = 0; index < cutoffIndex; index++) {
    const msg = messages[index]
    if (msg?.role === 'tool' && msg.content.some((block) => block.type === 'image')) {
      toolImageIndices.push(index)
    }
  }
  const keptToolImages = new Set(toolImageIndices.slice(-2))

  // Keep at most the latest 2 structured tables/lists in the compacted prefix intact
  // so multi-page deep loops (e.g. 4+ large Wikipedia tables) do not explode token cost.
  const structuredTableIndices: number[] = []
  for (let index = 0; index < cutoffIndex; index++) {
    const msg = messages[index]
    if (msg?.role !== 'tool') continue
    const toolName = toolNameByCallId.get(String(msg.toolCallId)) ?? ''
    if (toolName !== 'web_fetch' && toolName !== 'web_fetch_many') continue
    const hasStructured = msg.content.some(
      (b) => b.type === 'text' && b.text.length > CHECKPOINT_FETCH_THRESHOLD && isStructuredTableOrList(b.text),
    )
    if (hasStructured) structuredTableIndices.push(index)
  }
  const keptStructuredTables = new Set(structuredTableIndices.slice(-CHECKPOINT_MAX_KEPT_TABLES))

  return messages.map((message, index) => {
    if (message.role !== 'tool' || index >= cutoffIndex) return message
    const toolName = toolNameByCallId.get(String(message.toolCallId)) ?? ''
    let changed = false
    const compacted: ContentBlock[] = []

    for (const block of message.content) {
      if (block.type === 'image') {
        if (!keptToolImages.has(index)) {
          changed = true
          continue
        }
        compacted.push(block)
        continue
      }

      if (block.type === 'text') {
        if (toolName === 'web_search' && block.text.length > 500) {
          const digest = compactSearchToolText(block.text)
          if (digest.length < block.text.length) {
            changed = true
            compacted.push({ type: 'text', text: digest })
            continue
          }
        } else if (
          (toolName === 'web_fetch' || toolName === 'web_fetch_many')
          && block.text.length > CHECKPOINT_FETCH_THRESHOLD
        ) {
          const structured = keptStructuredTables.has(index) && isStructuredTableOrList(block.text)
          if (structured && block.text.length <= CHECKPOINT_TABLE_THRESHOLD) {
            compacted.push(block)
            continue
          }
          changed = true
          if (!structured) {
            const foldedJson = foldJsonToolText(block.text)
            if (foldedJson !== undefined) {
              compacted.push({ type: 'text', text: foldedJson })
              continue
            }
          }
          const keepHead = structured ? CHECKPOINT_TABLE_HEAD : CHECKPOINT_FETCH_HEAD
          const keepTail = structured ? CHECKPOINT_TABLE_TAIL : CHECKPOINT_FETCH_TAIL
          const omitted = block.text.length - keepHead - keepTail
          compacted.push({
            type: 'text',
            text: `${safeSliceStart(block.text, keepHead)}\n...[历史长页已折叠中间 ${omitted} 字符]...\n${safeSliceTail(block.text, keepTail)}`,
          })
          continue
        } else if (toolName === 'research_subtasks' && block.text.length > 8_000) {
          changed = true
          const omitted = block.text.length - 5_500 - 1_500
          compacted.push({
            type: 'text',
            text: `${safeSliceStart(block.text, 5_500)}\n...[历史子任务报告已折叠中间 ${omitted} 字符]...\n${safeSliceTail(block.text, 1_500)}`,
          })
          continue
        } else if (toolName === 'read_file' && block.text.length > 6_000) {
          changed = true
          const omitted = block.text.length - 3_500 - 1_200
          compacted.push({
            type: 'text',
            text: `${safeSliceStart(block.text, 3_500)}\n...[历史文件内容已折叠中间 ${omitted} 字符]...\n${safeSliceTail(block.text, 1_200)}`,
          })
          continue
        }
      }

      compacted.push(block)
    }

    if (!changed) return message
    return {
      ...message,
      content: compacted.length > 0 ? compacted : [{ type: 'text', text: '[历史工具输出已压缩]' }],
    }
  })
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
  const dropUserImages = round >= 3

  // Preserve the latest 2 tool-returned images (e.g. from read_image) through
  // subsequent rounds and final synthesis so the model never loses visual context.
  const toolImageIndices: number[] = []
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index]
    if (msg?.role === 'tool' && msg.content.some((block) => block.type === 'image')) {
      toolImageIndices.push(index)
    }
  }
  const keptToolImages = new Set(toolImageIndices.slice(-2))

  return messages.map((message, index) => {
    if (dropUserImages && message.role === 'user' && message.content.some((block) => block.type === 'image')) {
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
          if (!keptToolImages.has(index)) {
            changed = true
            continue
          }
          compacted.push(block)
          continue
        }
        if (block.type === 'text' && block.text.length > STALE_TOOL_THRESHOLD) {
          changed = true
          const foldedJson = foldJsonToolText(block.text)
          if (foldedJson !== undefined) {
            compacted.push({ type: 'text', text: foldedJson })
            continue
          }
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
    const basePrompt = openOptions.systemPromptOverride ?? this.ctx.systemPrompt.render()
    // Models have no clock of their own; give every agent (main and subagent)
    // today's date so "as of <date>" questions can be reasoned about.
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const systemPrompt = `${basePrompt}\n\n当前日期：${today}。`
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
      const sharedBlockedHosts = new Map<string, number>()
      return parentTurnStorage.run(
        {
          ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
          ...(options.onSubagentTool === undefined ? {} : { onSubagentTool: options.onSubagentTool }),
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          ...(options.excludeTools === undefined ? {} : { excludeTools: options.excludeTools }),
          blockedHosts: sharedBlockedHosts,
        },
        () => this.executeTurn(session, turn, question, route, options, tools, sharedBlockedHosts),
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
    sharedBlockedHosts?: Map<string, number>,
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
    const blockedHosts = sharedBlockedHosts ?? parentCtx?.blockedHosts ?? new Map<string, number>()
    const seenSearchUrls = new Set<string>()
    const fetchedUrls = new Set<string>()
    const completeFetchedUrls = new Set<string>()
    // Stall signals: repeated queries, repeated hosts, repeated summary content,
    // and rounds that returned no substantial content.
    const recentQueries: string[] = []
    const hostHits = new Map<string, number>()
    const seenSummaryTokens = new Set<string>()
    let stallStreak = 0
    let totalSearchCalls = 0
    let roundsWithoutNewFetch = 0
    const maxRounds = options.maxRounds ?? MAX_ROUNDS
    let lastExecutedRound = 1
    for (let round = 1; round <= maxRounds; round++) {
      options.signal?.throwIfAborted()
      if (round > 1 && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        break
      }
      lastExecutedRound = round

      const derived = session.deriveMessages()
      const compactionMode = options.historyCompaction ?? (options.compactHistory === true ? 'sliding' : 'none')
      const messages = compactionMode === 'checkpoint'
        ? projectMessagesAtCheckpoints(derived, round)
        : compactionMode === 'subagent'
          ? projectMessagesForSubagent(derived, round)
          : compactionMode === 'sliding'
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
      if (calls.length === 0) {
        const directText = textOf(result.message.content).trim()
        if (directText.length > 0) return directText
        // Guard against empty stop / max-tokens cutoff so we never emit an empty answer.
        if (options.synthesizeOnLimit === true) break
        return directText
      }

      // If this round's LLM call already ran well past deadlineMs, skip executing
      // new tools and jump straight to final synthesis instead of risking hard abort.
      // Must still append a matching tool/result for every tool_call_id so the
      // OpenAI/DeepSeek wire protocol never rejects synthesis with HTTP 400.
      if (round > 1 && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs + 5_000) {
        const skippedText = '[已达到时间预算上限，跳过本次工具调用，请直接基于已有证据输出最终答案]'
        for (const call of calls) {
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
              content: [{ type: 'text', text: skippedText }],
              isError: false,
            }),
          }, { surfaceOp: 'append' })
        }
        break
      }

      // Run the calls of one assistant turn concurrently. Independent tool
      // calls (for example several read_image or web_fetch calls) would
      // otherwise serialize, and the model already asked for all of them.
      // Logs are still appended in call order, so replay stays deterministic.
      const toolSignal = options.deadlineMs !== undefined
        ? (() => {
            const remaining = options.isSubagent === true
              ? Math.max(3_000, options.deadlineMs - Date.now())
              : Math.max(4_000, options.deadlineMs + 5_000 - Date.now())
            const budget = AbortSignal.timeout(remaining)
            return options.signal ? AbortSignal.any([options.signal, budget]) : budget
          })()
        : options.signal
      const outcomes = await mapBounded(calls, options.toolConcurrency, async (call) => {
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

        if (call.name === 'web_fetch') {
          const reqUrl = fetchUrlOf(call.arguments)
          const reqFocus = fetchFocusOf(call.arguments)
          const reqProvider = fetchProviderOf(call.arguments)
          const reqOffset = fetchOffsetOf(call.arguments)
          if (reqUrl !== undefined && reqFocus === '' && reqProvider === '' && reqOffset === 0 && completeFetchedUrls.has(reqUrl)) {
            const preview = `[该页面完整内容已在前序工具结果中返回，请直接参考已有内容，不要重复抓取: ${reqUrl}]`
            return {
              call,
              content: [{ type: 'text' as const, text: preview }],
              isError: false,
              preview,
              wasCompleteDuplicate: true,
            }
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

        const batchHosts = call.name === 'web_fetch_many' ? fetchManyHostsOf(call.arguments) : []
        if (batchHosts.length > 0 && batchHosts.every((h) => (blockedHosts.get(h) ?? 0) >= HOST_BLOCK_LIMIT)) {
          const uniqueBlocked = [...new Set(batchHosts)].join(', ')
          const preview = `Tool error: host(s) ${uniqueBlocked} repeatedly blocked fetching (403/login/anti-bot); record as inaccessible or use web_search instead`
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
          const output = await this.ctx.tools.execute(call.name, call.arguments, toolSignal)
          if (signature !== undefined) seenCalls.add(signature)
          if (typeof output === 'string') {
            content = [{ type: 'text', text: output }]
            preview = output
            if (host !== undefined && isBlockedOrErrorShell(output)) {
              blockedHosts.set(host, (blockedHosts.get(host) ?? 0) + 1)
            }
            if (call.name === 'web_fetch_many' && batchHosts.length > 0) {
              for (const section of output.split(/\n\n---\n\n/)) {
                if (isBlockedOrErrorShell(section)) {
                  const urlM = /^URL:\s*(https?:\/\/\S+)/m.exec(section)
                  if (urlM?.[1]) {
                    try {
                      const secHost = registrableDomain(new URL(urlM[1]).hostname)
                      blockedHosts.set(secHost, (blockedHosts.get(secHost) ?? 0) + 1)
                    } catch {
                      // Ignore malformed URL.
                    }
                  }
                }
              }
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
        const urlBeforeFetch = call.name === 'web_fetch' ? fetchUrlOf(call.arguments) : undefined
        const focusBeforeFetch = call.name === 'web_fetch' ? fetchFocusOf(call.arguments) : ''
        const offsetBeforeFetch = call.name === 'web_fetch' ? fetchOffsetOf(call.arguments) : 0
        const wasCompleteDuplicate = urlBeforeFetch !== undefined && focusBeforeFetch === '' && offsetBeforeFetch === 0 && completeFetchedUrls.has(urlBeforeFetch)
        if (!isError && (call.name === 'web_fetch' || call.name === 'web_fetch_many')) {
          try {
            const parsed = JSON.parse(call.arguments) as { url?: unknown; urls?: unknown; filter?: unknown }
            // Only lock URLs <= CHECKPOINT_FETCH_THRESHOLD (4500c) that can NEVER be evicted
            // or shredded at checkpoints, avoiding dead-lock if an older table gets compacted.
            const guaranteedIntact = (text: string): boolean => text.length <= CHECKPOINT_FETCH_THRESHOLD
            if (typeof parsed.url === 'string') {
              const trimmedUrl = parsed.url.trim()
              fetchedUrls.add(trimmedUrl)
              const truncated = preview.includes('[text truncated at ')
              const blockedShell = isBlockedOrErrorShell(preview)
              if (
                focusBeforeFetch === ''
                && offsetBeforeFetch === 0
                && !truncated
                && !blockedShell
                && preview.trim().length >= 80
                && guaranteedIntact(preview)
              ) {
                completeFetchedUrls.add(trimmedUrl)
              }
            }
            if (Array.isArray(parsed.urls)) {
              const hasFilter = typeof parsed.filter === 'string' && parsed.filter.trim() !== ''
              for (const u of parsed.urls) {
                if (typeof u === 'string') fetchedUrls.add(u.trim())
              }
              if (!hasFilter && guaranteedIntact(preview)) {
                for (const section of preview.split(/(?:^|\n\n---\n\n)(?=URL:\s*https?:\/\/)/)) {
                  const urlM = /^URL:\s*(https?:\/\/\S+)/m.exec(section)
                  if (urlM?.[1] && !section.includes('ERROR:') && !section.includes('[text truncated at ') && section.trim().length >= 80) {
                    if (!isBlockedOrErrorShell(section)) completeFetchedUrls.add(urlM[1].trim())
                  }
                }
              }
            }
          } catch {
            // Ignore malformed tool arguments when recording telemetry.
          }
        }
        return { call, content, isError, preview, wasCompleteDuplicate }
      })

      // Detect "banging on the same wall": repeated queries, repeated hosts,
      // or rounds that yielded no substantial page content. A round only counts
      // as progress when it brings a genuinely new angle or real content.
      let madeProgress = false
      let gotFreshPrimary = false
      // Snapshot prior queries before iterating so parallel sibling queries in
      // the same turn (e.g. WideSearch multi-entity searches) never poison each other.
      const priorQueriesWindow = recentQueries.slice(-6)
      for (const outcome of outcomes) {
        if (outcome.call.name === 'web_search') totalSearchCalls++
        const dup = outcome.preview.startsWith('[已在本轮执行过') || outcome.preview.startsWith('[该页面完整内容已在前序')
        const blocked = outcome.call.name === 'web_fetch' && isBlockedOrErrorShell(outcome.preview)
        if (outcome.isError || dup || blocked) continue

        if (outcome.call.name === 'web_search') {
          let isRepeatedQuery = false
          const query = queryOf(outcome.call.arguments)
          if (query !== undefined) {
            if (priorQueriesWindow.some((prior) => queriesAreSimilar(prior, query))) {
              isRepeatedQuery = true
            } else {
              recentQueries.push(query)
            }
          }
          const urls = extractSearchUrls(outcome.preview)
          for (const u of urls) seenSearchUrls.add(u)
          const summaries = extractSearchSummaries(outcome.preview)
          // Content-based progress: a search only counts when its summaries add
          // genuinely new tokens. Different URLs with the same summaries are
          // the same result set again.
          const addsNewContent = !summariesAddNothingNew(summaries, seenSummaryTokens)
          recordSummaryTokens(summaries, seenSummaryTokens)
          if (!isRepeatedQuery && urls.length > 0 && addsNewContent) madeProgress = true
        } else if (outcome.call.name === 'web_fetch_many') {
          const sections = outcome.preview.split(/(?:^|\n\n---\n\n)(?=URL:\s*https?:\/\/)/)
          const hasUsefulSection = sections.some((sec) => (
            sec.trim().length >= 80 && !sec.includes('ERROR:') && !isBlockedOrErrorShell(sec)
          ))
          if (hasUsefulSection) {
            madeProgress = true
            gotFreshPrimary = true
          }
        } else if (outcome.call.name === 'web_fetch') {
          const substantial = outcome.preview.trim().length >= 80
          if (!substantial && !outcome.wasCompleteDuplicate) {
            const host = hostOf(outcome.call.arguments)
            if (host !== undefined) {
              const domain = registrableDomain(host)
              hostHits.set(domain, (hostHits.get(domain) ?? 0) + 1)
            }
          }
          if (substantial && !outcome.wasCompleteDuplicate) {
            madeProgress = true
            gotFreshPrimary = true
          }
        } else if (outcome.call.name === 'research_subtasks') {
          if (outcome.preview.includes('[完成 |')) {
            madeProgress = true
            gotFreshPrimary = true
          }
        } else if (outcome.content.some((block) => block.type === 'image') || outcome.preview.trim().length >= 80) {
          madeProgress = true
          gotFreshPrimary = true
        }
      }
      stallStreak = madeProgress ? 0 : stallStreak + 1
      roundsWithoutNewFetch = gotFreshPrimary ? 0 : roundsWithoutNewFetch + 1
      const searchSpinNudge = options.isSubagent !== true
        && totalSearchCalls >= 8
        && roundsWithoutNewFetch >= 3
        && round < maxRounds
      const hitStall = stallStreak >= STALL_ROUND_LIMIT
      const shouldPruneSubagent = hitStall && options.abortOnStall === true
      const shouldInjectPivot = hitStall && options.abortOnStall !== true && round < maxRounds
      if (shouldInjectPivot) stallStreak = 0

      const nearLimit = options.maxRounds !== undefined && round >= Math.max(5, maxRounds - 2) && round < maxRounds
      // Mid-way checkpoint: at half the round budget, nudge the model to either
      // converge or change strategy. Pure round-count check, no query matching,
      // so it cannot misfire on a legitimate multi-step search.
      const halfway = options.maxRounds !== undefined && round === Math.ceil(maxRounds / 2) && !shouldInjectPivot
      // Ask an isolated advisor model for a concrete next step:
      // - on a stall (repeated queries/hosts or no new summary content), and
      // - periodically, independent of the heuristic signals, so a search that
      //   keeps returning different pages but no useful evidence still gets a
      //   fresh perspective. Subagents skip this: their supervisor prunes them.
      const advisorInterval = options.advisorInterval ?? ADVISOR_INTERVAL
      const periodicAdvisor = options.isSubagent !== true
        && advisorInterval > 0
        && round > 1
        && round < maxRounds
        && round % advisorInterval === 0
      const hasAdvisorBudget = options.deadlineMs === undefined || Date.now() < options.deadlineMs - 12_000
      const askAdvisor = options.isSubagent !== true && hasAdvisorBudget && (shouldInjectPivot || periodicAdvisor)
      let advisorAdvice: string | undefined
      if (askAdvisor) {
        const advTimeout = AbortSignal.timeout(10_000)
        const advSignal = options.signal ? AbortSignal.any([options.signal, advTimeout]) : advTimeout
        advisorAdvice = await requestStallAdvice(
          this.ctx.llm,
          route,
          stallSummary(round, maxRounds, question, recentQueries, fetchedUrls, outcomes),
          advSignal,
          reportUsage,
        )
      }
      for (let i = 0; i < outcomes.length; i++) {
        const { call, isError, preview } = outcomes[i]!
        const rawContent = outcomes[i]!.content
        const notices: string[] = []
        if (i === outcomes.length - 1) {
          if (shouldInjectPivot) {
            const advice = advisorAdvice ?? '换信息源类型（媒体报道/百科/归档）、换检索视角（别名/英文名/机构全称），或基于已有证据直接作答。'
            notices.push(`\n[监控打断：你已连续多轮在同一方向重复检索，没有获得新的有效证据。监控建议：${advice}]`)
          } else if (periodicAdvisor && advisorAdvice !== undefined) {
            notices.push(`\n[监控巡检（第 ${round} 轮）：以下是当前进展的独立复核建议，请评估是否需要调整方向——${advisorAdvice}]`)
          } else if (halfway) {
            notices.push(`\n[提示：当前第 ${round}/${maxRounds} 轮。若已拿到核心证据，请直接作答；若仍在反复搜索同一方向，请换个思路，或对多个独立子问题使用 research_subtasks 并行查证。]`)
          } else if (searchSpinNudge) {
            notices.push('\n[提示：已多次检索但连续多轮未获得新的一手页面；若目标受限或信息未公开，请立即基于现有证据收敛作答，不要继续空转。]')
          }
          if (nearLimit && !shouldInjectPivot) {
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
          text: '已达到检索轮数或时间预算上限，禁止再调用任何工具，请立即直接基于已获取的证据给出严格遵循题目格式要求的完整、准确最终答案；若关键信息未公开或证据不足，请如实说明。',
        }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const derived = session.deriveMessages()
      const compactionMode = options.historyCompaction ?? (options.compactHistory === true ? 'sliding' : 'none')
      // Reuse the last executed round's checkpoint so final synthesis does not cross a new checkpoint boundary and break KV cache!
      const synthesisRound = Math.min(maxRounds, lastExecutedRound)
      const messages = compactionMode === 'checkpoint'
        ? projectMessagesAtCheckpoints(derived, synthesisRound)
        : compactionMode === 'subagent'
          ? projectMessagesForSubagent(derived, synthesisRound)
          : compactionMode === 'sliding'
            ? projectMessagesForLlm(derived, maxRounds + 1)
            : derived
      let synthesis = await this.ctx.llm.complete({
        provider: route.provider,
        model: route.model,
        messages,
        ...(tools.length === 0 ? {} : {
          tools,
          toolChoice: options.preserveCacheOnSynthesis === true ? 'auto' as const : 'none' as const,
        }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (synthesis.usage !== undefined) reportUsage(synthesis.usage)
      // If cache-preserving auto synthesis still emitted a tool call (or empty text), fall back once to toolChoice='none'.
      if (
        options.preserveCacheOnSynthesis === true
        && tools.length > 0
        && (toolCallsOf(synthesis.message).length > 0 || textOf(synthesis.message.content).trim().length === 0)
      ) {
        synthesis = await this.ctx.llm.complete({
          provider: route.provider,
          model: route.model,
          messages,
          tools,
          toolChoice: 'none' as const,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        if (synthesis.usage !== undefined) reportUsage(synthesis.usage)
      }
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
