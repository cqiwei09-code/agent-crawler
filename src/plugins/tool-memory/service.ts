import { Service, type Context } from '@deepseek-ai/cordis'
import { defaultMemoryPath, emptyEntry, emptyMemory, readMemoryFile, writeMemoryFile } from './file.ts'
import type { MemoryEntry, MemoryFile, MemoryRow, Outcome } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolMemory: ToolMemoryService
  }
}

/** Configuration for the shared tool experience memory. */
export interface Config {
  /**
   * Memory file. `default` uses `<cwd>/.agent-crawler/tool-memory.json`
   * (override the directory with `CRAWLER_MEMORY_DIR`); omit for memory only;
   * `none` disables persistence entirely.
   */
  file?: string
  /** Categories with fewer calls stay neutral until they have evidence. */
  minEvidence?: number
}

const DEFAULT_QUALITY = 0.5
/** Prior weight pulling a category's rate toward the neutral default. */
const PRIOR_SAMPLES = 2
/** How many recent queries are checked for an immediate retry. */
const RECENT_QUERIES = 5
/** Jaccard similarity above which two queries count as the same search. */
const RETRY_SIMILARITY = 0.6
/**
 * Score gap below which two options count as equally good.
 *
 * Inside the window, ranking prefers the faster option: a backend that is
 * slightly better but several times slower should not block the chain.
 */
const LATENCY_TIE_WINDOW = 0.1

/** Split text into terms, or CJK bigrams when it has no spaces. */
function termsOf(text: string): string[] {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (normalized === '') return []
  const words = normalized.split(/\s+/).filter(Boolean)
  if (words.length > 1) return words
  const chars = Array.from(words[0] ?? '')
  if (chars.length <= 2) return chars.length === 0 ? [] : [chars.join('')]
  return chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1]}`)
}

/** Jaccard similarity between two texts, used to detect an immediate retry. */
export function similarText(left: string, right: string): boolean {
  const leftTerms = new Set(termsOf(left))
  const rightTerms = new Set(termsOf(right))
  if (leftTerms.size === 0 || rightTerms.size === 0) return false
  let shared = 0
  for (const term of leftTerms) {
    if (rightTerms.has(term)) shared++
  }
  return shared / (leftTerms.size + rightTerms.size - shared) >= RETRY_SIMILARITY
}

/** Share of calls that were useful and not immediately retried. */
export function effectiveRate(entry: MemoryEntry): number {
  if (entry.calls === 0) return 0
  return Math.min(1, Math.max(0, entry.useful - entry.retried) / entry.calls)
}

/**
 * Tool experience memory (`ctx.toolMemory`).
 *
 * Tools report each call with an option id, a category and an outcome. The
 * memory keeps per-category counters, persists them, and exposes a ranking the
 * tool can use on its next call. It knows nothing about search or fetch.
 *
 * Tools depend on this service optionally through `ctx.reflect.get`, so a
 * preset that omits the plugin keeps working without learning.
 */
export class ToolMemoryService extends Service {
  private readonly file: string | undefined
  private readonly minEvidence: number
  private memory: MemoryFile = emptyMemory()
  private dirty = false
  private saving: Promise<void> = Promise.resolve()
  private readonly recent = new Map<string, { tool: string; option: string; category: string }>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'toolMemory')
    const file = config.file === 'default' ? defaultMemoryPath() : config.file
    this.file = file === undefined || file === 'none' ? undefined : file
    this.minEvidence = config.minEvidence ?? 3
  }

  /** Load persisted memory before tools use it. */
  async [Service.init](): Promise<void> {
    if (this.file === undefined) return
    this.memory = await readMemoryFile(this.file)
    this.ctx.effect(() => () => this.flush(), 'tool-memory:file')
  }

  private flush(): Promise<void> {
    if (this.file === undefined || !this.dirty) return this.saving
    this.dirty = false
    const snapshot = JSON.stringify(this.memory)
    this.saving = this.saving
      .then(() => writeMemoryFile(this.file as string, snapshot))
      .catch((error: unknown) => {
        process.stderr.write(`agent-crawler: tool memory not saved: ${String(error)}\n`)
      })
    return this.saving
  }

  private bucket(tool: string, option: string, category: string): MemoryEntry {
    const options = this.memory.tools[tool] ?? (this.memory.tools[tool] = {})
    const categories = options[option] ?? (options[option] = {})
    return categories[category] ?? (categories[category] = emptyEntry())
  }

  /**
   * Record one tool call.
   *
   * @param tool - tool id, such as `web_search`.
   * @param option - provider id the call used.
   * @param category - query or task category.
   * @param outcome - whether the result was good enough, and its latency.
   */
  async record(tool: string, option: string, category: string, outcome: Outcome): Promise<void> {
    const entry = this.bucket(tool, option, category)
    entry.calls++
    entry.totalLatencyMs += Math.round(outcome.latencyMs)
    if (outcome.useful) entry.useful++
    this.dirty = true
    await this.flush()
  }

  /** Record a call that threw. */
  async recordFailure(tool: string, option: string, category: string, latencyMs: number): Promise<void> {
    const entry = this.bucket(tool, option, category)
    entry.calls++
    entry.failures++
    entry.totalLatencyMs += Math.round(latencyMs)
    this.dirty = true
    await this.flush()
  }

  /**
   * Mark the previous call of the same tool as retried when this input repeats
   * an earlier one. A repeat is treated as evidence that the first result was
   * not enough, so that call no longer counts as effective.
   */
  markRetry(tool: string, input: string): void {
    for (const [previousInput, entry] of this.recent) {
      if (entry.tool !== tool || !similarText(previousInput, input)) continue
      this.recent.delete(previousInput)
      const bucket = this.bucket(entry.tool, entry.option, entry.category)
      bucket.retried++
      this.dirty = true
      return
    }
  }

  /** Remember this call so a later repeat can be detected. */
  remember(tool: string, input: string, option: string, category: string): void {
    this.recent.set(input, { tool, option, category })
    while (this.recent.size > RECENT_QUERIES) {
      const oldest = this.recent.keys().next().value
      if (oldest === undefined) break
      this.recent.delete(oldest)
    }
  }

  /** Learned quality for one option in a category, or `undefined` without evidence. */
  score(tool: string, option: string, category: string): number | undefined {
    const entry = this.memory.tools[tool]?.[option]?.[category]
    if (entry === undefined || entry.calls < this.minEvidence) return undefined
    const rate = effectiveRate(entry)
    return (rate * entry.calls + DEFAULT_QUALITY * PRIOR_SAMPLES) / (entry.calls + PRIOR_SAMPLES)
  }

  /** Options ranked by learned score for one tool and category. */
  rank(tool: string, category: string, options: readonly string[]): string[] {
    const scored = options.map((option, index) => {
      const entry = this.memory.tools[tool]?.[option]?.[category]
      return {
        option,
        index,
        score: this.score(tool, option, category) ?? DEFAULT_QUALITY,
        // Average latency is only used to break ties between similar scores.
        latency: entry === undefined || entry.calls === 0
          ? undefined
          : entry.totalLatencyMs / entry.calls,
      }
    })
    scored.sort((left, right) => {
      // Scores within the tie window count as equal; the faster backend wins.
      const scoreGap = right.score - left.score
      if (Math.abs(scoreGap) > LATENCY_TIE_WINDOW) return scoreGap
      if (left.latency !== undefined && right.latency !== undefined) {
        return left.latency - right.latency || left.index - right.index
      }
      // No latency evidence: fall back to the score, then the configured order.
      return scoreGap || left.index - right.index
    })
    return scored.map((item) => item.option)
  }

  /** Counters for one category, sorted by effective rate. */
  rows(tool: string, category: string): MemoryRow[] {
    const options = this.memory.tools[tool]
    if (options === undefined) return []
    return Object.entries(options)
      .flatMap(([option, categories]) => {
        const entry = categories[category]
        return entry === undefined ? [] : [{ option, entry, effectiveRate: effectiveRate(entry) }]
      })
      .sort((left, right) => right.effectiveRate - left.effectiveRate)
  }

  /** Categories recorded for one tool. */
  categories(tool: string): string[] {
    const options = this.memory.tools[tool]
    if (options === undefined) return []
    const names = new Set<string>()
    for (const categories of Object.values(options)) {
      for (const name of Object.keys(categories)) names.add(name)
    }
    return [...names]
  }
}
