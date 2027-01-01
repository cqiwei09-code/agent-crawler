/**
 * Deterministic source, failure and run-summary ledger for one-shot reports.
 *
 * Implements the verifiable traceability requirements from
 * `docs/product-requirements.md` (A2, A7, A8, A10): sources, publication dates,
 * failed/blocked URLs and token/latency metrics are recorded directly from tool
 * calls rather than relying on the model to transcribe them accurately.
 */

import type { TokenUsage } from '../core/llm/index.ts'
/** Remove signed `?ticket=...` query URLs before writing reports. */
function scrubSignedUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s)\]"']*?[?&]ticket=[^\s)\]"']+/gi, '[attachment]')
}

/** One successfully fetched public source. */
export interface RecordedSource {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly published: string
  readonly fetchedAt: string
}

/** One failed or inaccessible source (403, login wall, timeout, challenge). */
export interface RecordedFailure {
  readonly url: string
  readonly reason: string
}

/** Date range used for a one-shot research run. */
export interface DateRange {
  readonly from: string
  readonly to: string
  readonly defaulted: boolean
}

/** Aggregate metrics for one research run. */
export interface RunSummary {
  readonly topic: string
  readonly range: DateRange
  readonly elapsedMs: number
  readonly rounds: number
  readonly toolCalls: number
  readonly sourcesCount: number
  readonly failuresCount: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheReadTokens: number
}

/** Format a UTC Date as `YYYY-MM-DD`. */
function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Resolve the effective `[from, to]` window (defaulting to the last 12 months). */
export function resolveDateRange(
  from?: string,
  to?: string,
  now: Date = new Date(),
): DateRange {
  const effectiveTo = to ?? isoDate(now)
  if (from !== undefined) {
    return { from, to: effectiveTo, defaulted: false }
  }
  const start = new Date(Date.parse(`${effectiveTo}T00:00:00Z`))
  start.setUTCFullYear(start.getUTCFullYear() - 1)
  return { from: isoDate(start), to: effectiveTo, defaulted: to === undefined }
}

/** Build the prompt sent to the agent with explicit date-window guidance. */
export function buildTopicPrompt(topic: string, range: DateRange): string {
  const rangeNote = range.defaulted
    ? `默认时间范围：${range.from} 至 ${range.to}（最近 12 个月）`
    : `指定时间范围：${range.from} 至 ${range.to}`
  return `${topic}\n\n研究约束（${rangeNote}）：\n- 优先按事件发生日期筛选，无法确定事件日期时注明“按发布时间近似”。\n- 严格区分“来源明确陈述的事实”与“模型推测/待核实”，未找到足够证据时直接说明。\n- 回答中请附关键事实对应的来源链接。`
}

/** Escape Markdown table cells so titles or reasons cannot break table layout. */
function escapeCell(value: string): string {
  return scrubSignedUrls(value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

/** Extract `url` from raw `web_fetch` JSON arguments. */
function requestedUrlOf(rawArgs: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as { url?: unknown }
    return typeof parsed.url === 'string' && parsed.url.trim() !== ''
      ? scrubSignedUrls(parsed.url.trim())
      : undefined
  } catch {
    return undefined
  }
}

/** Parse one formatted `web_fetch` or `web_fetch_many` section. */
function parseFetchSection(
  section: string,
  fallbackUrl: string | undefined,
  fetchedAt: string,
): { source?: Omit<RecordedSource, 'id'>; failure?: RecordedFailure } {
  const urlMatch = /^URL:\s*(.+)$/m.exec(section)
  const titleMatch = /^Title:\s*(.+)$/m.exec(section)
  const errorMatch = /^ERROR:\s*(.+)$/m.exec(section)
  const publishedMatch = /^Published:\s*(.+)$/m.exec(section)

  const url = scrubSignedUrls((urlMatch?.[1] ?? fallbackUrl ?? '').trim())
  if (url === '') return {}

  if (errorMatch?.[1]) {
    return { failure: { url, reason: scrubSignedUrls(errorMatch[1].trim()) } }
  }

  return {
    source: {
      url,
      title: (titleMatch?.[1] ?? '(untitled)').trim(),
      published: (publishedMatch?.[1] ?? 'unknown').trim(),
      fetchedAt,
    },
  }
}

/** In-memory ledger collecting sources, failures and usage during one run. */
export class RunLedger {
  private readonly startedAt = Date.now()
  private readonly pendingUrls = new Map<string, string>()
  private readonly sourcesByUrl = new Map<string, RecordedSource>()
  private readonly failuresByUrl = new Map<string, RecordedFailure>()
  private rounds = 0
  private toolCalls = 0
  private inputTokens = 0
  private outputTokens = 0
  private totalTokens = 0
  private cacheReadTokens = 0

  recordUsage(usage: TokenUsage): void {
    this.rounds++
    const cached = usage.cacheReadTokens ?? 0
    this.inputTokens += usage.inputTokens
    this.outputTokens += usage.outputTokens
    this.cacheReadTokens += cached
    this.totalTokens += usage.totalTokens ?? (usage.inputTokens + usage.outputTokens + cached)
  }

  recordToolCall(name: string, rawArgs: string, callId: string): void {
    this.toolCalls++
    if (name === 'web_fetch') {
      const url = requestedUrlOf(rawArgs)
      if (url !== undefined) this.pendingUrls.set(callId, url)
    }
  }

  recordToolResult(name: string, result: string, callId: string): void {
    const requestedUrl = this.pendingUrls.get(callId)
    this.pendingUrls.delete(callId)
    const fetchedAt = new Date().toISOString()

    if (name === 'web_fetch') {
      if (result.startsWith('Tool error:')) {
        if (requestedUrl !== undefined && !this.failuresByUrl.has(requestedUrl)) {
          this.failuresByUrl.set(requestedUrl, {
            url: requestedUrl,
            reason: scrubSignedUrls(result.replace(/^Tool error:\s*/, '').trim()),
          })
        }
        return
      }
      this.ingestSection(result, requestedUrl, fetchedAt)
      return
    }

    if (name === 'web_fetch_many') {
      if (result.startsWith('Tool error:')) return
      for (const section of result.split(/\n\n---\n\n/)) {
        if (/^Total matches:\s*\d+/m.test(section.trim())) continue
        this.ingestSection(section, undefined, fetchedAt)
      }
    }
  }

  private ingestSection(section: string, fallbackUrl: string | undefined, fetchedAt: string): void {
    const parsed = parseFetchSection(section, fallbackUrl, fetchedAt)
    if (parsed.failure !== undefined) {
      if (!this.failuresByUrl.has(parsed.failure.url)) {
        this.failuresByUrl.set(parsed.failure.url, parsed.failure)
      }
      return
    }
    if (parsed.source !== undefined && !this.sourcesByUrl.has(parsed.source.url)) {
      const id = `S${this.sourcesByUrl.size + 1}`
      this.sourcesByUrl.set(parsed.source.url, { id, ...parsed.source })
    }
  }

  sources(): RecordedSource[] {
    return [...this.sourcesByUrl.values()]
  }

  failures(): RecordedFailure[] {
    return [...this.failuresByUrl.values()]
  }

  summary(topic: string, range: DateRange): RunSummary {
    return {
      topic,
      range,
      elapsedMs: Date.now() - this.startedAt,
      rounds: this.rounds,
      toolCalls: this.toolCalls,
      sourcesCount: this.sourcesByUrl.size,
      failuresCount: this.failuresByUrl.size,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      cacheReadTokens: this.cacheReadTokens,
    }
  }
}

/** Render the deterministic Markdown appendix (run summary, sources and failed URLs). */
export function renderRunAppendix(
  summary: RunSummary,
  sources: readonly RecordedSource[],
  failures: readonly RecordedFailure[],
): string {
  const durationSec = (summary.elapsedMs / 1_000).toFixed(1)
  const totalInput = summary.inputTokens + summary.cacheReadTokens
  const cacheRate = totalInput > 0
    ? `${Math.round((summary.cacheReadTokens / totalInput) * 100)}%`
    : '—'
  const tokenText = summary.totalTokens > 0
    ? `${summary.totalTokens}（缓存命中 ${cacheRate}）`
    : '—'

  const lines: string[] = [
    '---',
    '',
    '## 运行摘要',
    '',
    `- **研究主题**：${escapeCell(summary.topic)}`,
    `- **时间范围**：${summary.range.from} 至 ${summary.range.to}${summary.range.defaulted ? '（默认最近 12 个月）' : ''}`,
    `- **运行统计**：耗时 ${durationSec}s · 轮次 ${summary.rounds} · 工具调用 ${summary.toolCalls} 次 · Token ${tokenText}`,
    `- **来源覆盖**：成功抓取 ${summary.sourcesCount} 个来源，失败/不可访问 ${summary.failuresCount} 个来源`,
  ]

  lines.push('', '## 来源与抓取记录', '')
  if (sources.length === 0) {
    lines.push('本次运行未直接抓取公开网页正文（仅使用搜索线索或本地文件）。')
  } else {
    lines.push('| ID | 标题 | 发布时间 | 抓取时间 | URL |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const source of sources) {
      lines.push(
        `| ${source.id} | ${escapeCell(source.title)} | ${escapeCell(source.published)} | ${source.fetchedAt.slice(0, 19)}Z | ${escapeCell(source.url)} |`,
      )
    }
  }

  lines.push('', '## 失败或不可访问的来源', '')
  if (failures.length === 0) {
    lines.push('无。')
  } else {
    lines.push('| URL | 失败原因 |')
    lines.push('| --- | --- |')
    for (const failure of failures) {
      lines.push(`| ${escapeCell(failure.url)} | ${escapeCell(failure.reason)} |`)
    }
  }

  return lines.join('\n')
}
