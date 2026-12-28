import { Service, type Context } from '@deepseek-ai/cordis'
import { SearchError } from './types.ts'
import type { SearchBackend, SearchRequest, SearchResult, SearchStrategy } from './types.ts'
import type { ToolMemoryService } from '../tool-memory/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    webSearch: WebSearchService
  }
}

/** Configuration for the search capability seam. */
export interface Config {
  /** Initial preferred provider id, such as `deepseek` or `tavily`. */
  provider?: string
  /** Initial second provider id; quality ranking may reorder later. */
  fallback?: string
  /** How auto searches combine providers. Defaults to `cascade`. */
  strategy?: SearchStrategy
  /** Grace window (ms) to wait for stragglers once >=2 parallel providers finish. Defaults to 1500. */
  parallelGraceMs?: number
  /** Maximum total wait (ms) in parallel mode once at least 1 provider has results. Defaults to 6000. */
  parallelMaxWaitMs?: number
}

interface ProviderScore {
  score: number
  samples: number
}

/** Memory tool id used for provider experience. */
const MEMORY_TOOL = 'web_search'
const DEFAULT_QUALITY = 0.5
const QUALITY_THRESHOLD = 0.75
const FAILURE_PENALTY = 0.15
const COVERAGE_TARGET = 10
const SUMMARY_TARGET = 160

const TRACKING_PARAMS = new Set(['spm', 'from', 'ref', 'fbclid', 'gclid'])

/** Canonicalize a URL for parallel search deduplication (strip hash, trailing slash, tracking params). */
function normalizeSearchUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    parsed.hash = ''
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase()
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key)
      }
    }
    parsed.searchParams.sort()
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '')
  }
}

/** Hostname of a valid http(s) URL, or an empty string. */
function httpHost(value: string): string {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname : ''
  } catch {
    return ''
  }
}

/** A result counts as useful when it has a title, http(s) URL, and some text. */
function isUseful(result: SearchResult): boolean {
  return result.title.trim() !== ''
    && httpHost(result.url) !== ''
    && (result.summary.trim() !== '' || result.snippet.trim() !== '')
}

/** Split a query into words, or CJK bigrams when it has no spaces. */
function queryTerms(query: string): string[] {
  const normalized = query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (normalized === '') return []

  const words = normalized.split(/\s+/).filter(Boolean)
  if (words.length > 1) return words

  const chars = Array.from(words[0] ?? '')
  if (chars.length <= 2) return chars.length === 0 ? [] : [chars.join('')]
  return chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1]}`)
}

/**
 * Bucket a query into a coarse category for provider statistics.
 *
 * The label is intentionally small and cheap; it only decides which counters
 * to update, never how results are scored.
 */
export function categoryOf(query: string): string {
  const text = query.toLowerCase()
  if (/论文|文献|学术|期刊|arxiv|paper|papers|study|studies|research|journal|thesis|doi/.test(text)) {
    return 'academic'
  }
  if (/新闻|资讯|报道|最新|news|breaking|announced|launch|release/.test(text)) return 'news'
  if (/代码|源码|github|npm|repo|repository|api|sdk|library|package/.test(text)) return 'code'
  if (/价格|购买|评测|推荐|price|buy|review|compare|best/.test(text)) return 'product'
  return 'general'
}

/**
 * Score one provider's results from 0 to 1.
 *
 * The score favors usable result count, domain diversity, summary length, and
 * query-term coverage. It is a heuristic, not a semantic relevance judgment.
 */
function qualityOf(
  query: string,
  results: readonly SearchResult[],
  requested: number | undefined,
): number {
  if (results.length === 0) return 0

  const useful = results.filter(isUseful)
  if (useful.length === 0) return 0

  const expected = Math.min(requested ?? 10, COVERAGE_TARGET)
  const coverage = Math.min(1, useful.length / Math.max(1, expected))

  const domains = new Set(useful.map((result) => httpHost(result.url)))
  const diversity = Math.min(1, domains.size / Math.min(4, useful.length))

  const textScore = useful.reduce((sum, result) => {
    const text = result.summary || result.snippet
    return sum + Math.min(1, text.length / SUMMARY_TARGET)
  }, 0) / useful.length

  const terms = queryTerms(query)
  let relevance = 0
  if (terms.length > 0) {
    const haystack = results
      .map((result) => `${result.title} ${result.summary} ${result.snippet}`)
      .join(' ')
      .toLowerCase()
    relevance = terms.filter((term) => haystack.includes(term)).length / terms.length
  }

  return coverage * 0.4 + diversity * 0.25 + textScore * 0.2 + relevance * 0.15
}

/**
 * Search capability seam (`ctx.webSearch`).
 *
 * Providers register themselves; tools call `search()` without knowing HTTP API
 * details. An explicit `request.provider` forces one registered provider.
 *
 * Without an explicit provider, providers are tried in descending quality order
 * until one reaches the quality threshold. When `ctx.toolMemory` is mounted,
 * per-category experience from earlier runs feeds the ranking too.
 */
export class WebSearchService extends Service {
  private readonly providers = new Map<string, SearchBackend>()
  private readonly scores = new Map<string, ProviderScore>()
  private readonly provider: string
  private readonly fallback: string
  private readonly strategy: SearchStrategy
  private readonly parallelGraceMs: number
  private readonly parallelMaxWaitMs: number

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webSearch')
    this.provider = config.provider ?? 'deepseek'
    this.fallback = config.fallback ?? 'none'
    this.strategy = config.strategy ?? 'cascade'
    this.parallelGraceMs = config.parallelGraceMs ?? 1_500
    this.parallelMaxWaitMs = config.parallelMaxWaitMs ?? 6_000
  }

  /** Optional: the preset may omit the memory plugin. */
  private memory(): ToolMemoryService | undefined {
    return this.ctx.reflect.get('toolMemory') as ToolMemoryService | undefined
  }

  private recordSuccess(name: string, quality: number): void {
    const previous = this.scores.get(name)
    const samples = previous?.samples ?? 0
    const score = previous === undefined
      ? quality
      : (previous.score * samples + quality) / (samples + 1)
    this.scores.set(name, { score, samples: samples + 1 })
  }

  private recordFailure(name: string): void {
    const previous = this.scores.get(name)
    const score = Math.max(0, (previous?.score ?? DEFAULT_QUALITY) - FAILURE_PENALTY)
    this.scores.set(name, { score, samples: previous?.samples ?? 0 })
  }

  /** Register one search provider. */
  register(provider: SearchBackend): () => void {
    if (this.providers.has(provider.name)) {
      throw new Error(`search provider already registered: ${provider.name}`)
    }
    this.providers.set(provider.name, provider)
    return () => {
      if (this.providers.get(provider.name) === provider) {
        this.providers.delete(provider.name)
        this.scores.delete(provider.name)
      }
    }
  }

  /** Registered provider ids, in registration order. */
  list(): string[] {
    return [...this.providers.keys()]
  }

  /** Providers ordered by initial preference, then observed and learned quality. */
  private ranked(category: string): string[] {
    const names: string[] = []
    const seen = new Set<string>()

    for (const candidate of [this.provider, this.fallback]) {
      if (candidate !== 'none' && this.providers.has(candidate) && !seen.has(candidate)) {
        seen.add(candidate)
        names.push(candidate)
      }
    }
    for (const name of this.providers.keys()) {
      if (!seen.has(name)) {
        seen.add(name)
        names.push(name)
      }
    }

    const memory = this.memory()
    const initialOrder = new Map(names.map((name, index) => [name, index]))
    return names.sort((left, right) => {
      const leftScore = memory?.score(MEMORY_TOOL, left, category)
        ?? this.scores.get(left)?.score
        ?? DEFAULT_QUALITY
      const rightScore = memory?.score(MEMORY_TOOL, right, category)
        ?? this.scores.get(right)?.score
        ?? DEFAULT_QUALITY
      return rightScore - leftScore || (initialOrder.get(left) ?? 0) - (initialOrder.get(right) ?? 0)
    })
  }

  /**
   * Run one search.
   *
   * An explicit `provider` bypasses quality ranking. Otherwise each provider is
   * tried in ranked order until the result quality is high enough; a provider
   * failure lowers its score and the next provider is tried.
   */
  async search(request: SearchRequest): Promise<SearchResult[]> {
    return (await this.searchDetailed(request)).results
  }

  /** Like {@link search}, but also reports how the result was produced. */
  async searchDetailed(request: SearchRequest): Promise<{
    results: SearchResult[]
    provider: string
    category: string
    strategy: SearchStrategy
    contributions?: Array<{ provider: string; count: number }>
  }> {
    const category = request.category ?? categoryOf(request.query)
    const memory = this.memory()
    memory?.markRetry(MEMORY_TOOL, request.query)
    const result = await this.run(request, category)
    memory?.remember(MEMORY_TOOL, request.query, result.provider, category)
    return {
      results: result.results,
      provider: result.provider,
      category,
      strategy: result.strategy,
      ...(result.contributions === undefined ? {} : { contributions: result.contributions }),
    }
  }

  private async run(
    request: SearchRequest,
    category: string,
  ): Promise<{
    results: SearchResult[]
    provider: string
    strategy: SearchStrategy
    contributions?: Array<{ provider: string; count: number }>
  }> {
    if (request.provider !== undefined) {
      const explicit = this.providers.get(request.provider)
      if (explicit === undefined) {
        throw new SearchError(`search provider not registered: ${request.provider}`, undefined, false)
      }
      const results = await this.call(explicit, request, category)
      return { results, provider: explicit.name, strategy: 'cascade' }
    }

    const names = this.ranked(category)
    if (names.length === 0) {
      throw new SearchError('no search providers registered', undefined, false)
    }

    const strategy = request.strategy ?? this.strategy
    if (strategy === 'parallel' && names.length > 1) {
      return this.runParallel(request, category, names)
    }
    return this.runCascade(request, category, names)
  }

  /** Try providers in order until one result reaches the quality threshold. */
  private async runCascade(
    request: SearchRequest,
    category: string,
    names: readonly string[],
  ): Promise<{ results: SearchResult[]; provider: string; strategy: SearchStrategy }> {
    let best: { results: SearchResult[]; quality: number; provider: string } | undefined
    let lastError: unknown
    for (const name of names) {
      const backend = this.providers.get(name)
      if (backend === undefined) continue

      const startedAt = performance.now()
      try {
        const results = await backend.search(request)
        const quality = qualityOf(request.query, results, request.count)
        const useful = quality >= QUALITY_THRESHOLD
        this.recordSuccess(name, quality)
        await this.memory()?.record(MEMORY_TOOL, name, category, {
          useful,
          latencyMs: performance.now() - startedAt,
        })
        if (best === undefined || quality > best.quality) best = { results, quality, provider: name }
        if (useful) break
      } catch (error) {
        this.recordFailure(name)
        await this.memory()?.recordFailure(MEMORY_TOOL, name, category, performance.now() - startedAt)
        lastError = error
      }
    }

    if (best !== undefined) return { results: best.results, provider: best.provider, strategy: 'cascade' }
    if (lastError !== undefined) throw lastError
    return { results: [], provider: names[0] ?? 'none', strategy: 'cascade' }
  }

  /**
   * Call every provider at once, then merge and deduplicate by URL.
   *
   * Providers are interleaved by their learned ranking, so results from the
   * better provider come first. Duplicate URLs keep the first occurrence.
   * A failed provider is recorded but does not fail the whole search.
   */
  private async runParallel(
    request: SearchRequest,
    category: string,
    names: readonly string[],
  ): Promise<{
    results: SearchResult[]
    provider: string
    strategy: SearchStrategy
    contributions: Array<{ provider: string; count: number }>
  }> {
    const byProvider = new Map<string, SearchResult[]>()
    let lastError: unknown
    let settledCount = 0
    let usefulCount = 0

    await new Promise<void>((resolve) => {
      if (names.length === 0) {
        resolve()
        return
      }
      let done = false
      let maxWaitExpired = false
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      let maxTimer: ReturnType<typeof setTimeout> | undefined
      const batchAbort = new AbortController()
      const childSignal = request.signal
        ? AbortSignal.any([request.signal, batchAbort.signal])
        : batchAbort.signal
      const childRequest = { ...request, signal: childSignal }

      const finish = (): void => {
        if (done) return
        done = true
        if (graceTimer !== undefined) clearTimeout(graceTimer)
        if (maxTimer !== undefined) clearTimeout(maxTimer)
        batchAbort.abort()
        resolve()
      }

      if (names.length > 1 && this.parallelMaxWaitMs > 0) {
        maxTimer = setTimeout(() => {
          maxWaitExpired = true
          if (byProvider.size > 0) finish()
        }, this.parallelMaxWaitMs)
        maxTimer.unref?.()
      }

      for (const name of names) {
        const backend = this.providers.get(name)
        if (backend === undefined) {
          byProvider.set(name, [])
          settledCount++
          if (settledCount === names.length) finish()
          continue
        }
        const startedAt = performance.now()
        void backend.search(childRequest).then(async (results) => {
          const quality = qualityOf(request.query, results, request.count)
          this.recordSuccess(name, quality)
          await this.memory()?.record(MEMORY_TOOL, name, category, {
            useful: quality >= QUALITY_THRESHOLD,
            latencyMs: performance.now() - startedAt,
          })
          if (!done) {
            byProvider.set(name, results)
            if (results.length > 0) usefulCount++
            settledCount++
            if (settledCount === names.length || (maxWaitExpired && results.length > 0)) {
              finish()
            } else if (names.length > 1 && usefulCount >= 2 && graceTimer === undefined && this.parallelGraceMs >= 0) {
              graceTimer = setTimeout(finish, this.parallelGraceMs)
              graceTimer.unref?.()
            }
          }
        }).catch(async (error) => {
          this.recordFailure(name)
          await this.memory()?.recordFailure(MEMORY_TOOL, name, category, performance.now() - startedAt)
          if (!done) {
            lastError = error
            settledCount++
            if (settledCount === names.length) finish()
          }
        })
      }
    })

    if (byProvider.size === 0) {
      if (lastError !== undefined) throw lastError
      throw new SearchError('no search providers registered', undefined, false)
    }

    const merged: SearchResult[] = []
    const seen = new Set<string>()
    const contributions: Array<{ provider: string; count: number }> = []
    const longest = Math.max(...[...byProvider.values()].map((results) => results.length))
    for (let index = 0; index < longest; index++) {
      for (const name of names) {
        const results = byProvider.get(name)
        if (results === undefined) continue
        const result = results[index]
        if (result === undefined) continue
        const key = normalizeSearchUrl(result.url)
        if (key !== '' && seen.has(key)) continue
        if (key !== '') seen.add(key)
        merged.push(result)
        const entry = contributions.find((item) => item.provider === name)
        if (entry === undefined) contributions.push({ provider: name, count: 1 })
        else entry.count++
      }
    }

    const limit = request.count ?? 10
    const provider = contributions[0]?.provider ?? names[0] ?? 'none'
    return {
      results: merged.slice(0, limit),
      provider,
      strategy: 'parallel',
      contributions,
    }
  }

  private async call(
    backend: SearchBackend,
    request: SearchRequest,
    category: string,
  ): Promise<SearchResult[]> {
    const startedAt = performance.now()
    try {
      const results = await backend.search(request)
      const quality = qualityOf(request.query, results, request.count)
      this.recordSuccess(backend.name, quality)
      await this.memory()?.record(MEMORY_TOOL, backend.name, category, {
        useful: quality >= QUALITY_THRESHOLD,
        latencyMs: performance.now() - startedAt,
      })
      return results
    } catch (error) {
      this.recordFailure(backend.name)
      await this.memory()?.recordFailure(MEMORY_TOOL, backend.name, category, performance.now() - startedAt)
      throw error
    }
  }

  /** Provider counters for one category, sorted by effective rate. */
  statsFor(category: string): Array<{ provider: string; calls: number; rate: number }> {
    return (this.memory()?.rows(MEMORY_TOOL, category) ?? []).map((row) => ({
      provider: row.option,
      calls: row.entry.calls,
      rate: row.effectiveRate,
    }))
  }
}
