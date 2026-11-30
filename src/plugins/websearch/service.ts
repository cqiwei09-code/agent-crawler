import { Service, type Context } from '@deepseek-ai/cordis'
import { SearchError } from './types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from './types.ts'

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
}

interface ProviderScore {
  score: number
  samples: number
}

const DEFAULT_QUALITY = 0.5
const QUALITY_THRESHOLD = 0.75
const FAILURE_PENALTY = 0.15
const COVERAGE_TARGET = 10
const SUMMARY_TARGET = 160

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
 * until one reaches the quality threshold. Scores adapt after every search.
 */
export class WebSearchService extends Service {
  private readonly providers = new Map<string, SearchBackend>()
  private readonly scores = new Map<string, ProviderScore>()
  private readonly provider: string
  private readonly fallback: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webSearch')
    this.provider = config.provider ?? 'deepseek'
    this.fallback = config.fallback ?? 'none'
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

  /** Providers ordered by initial preference, then observed quality. */
  private ranked(): string[] {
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

    const initialOrder = new Map(names.map((name, index) => [name, index]))
    return names.sort((left, right) => {
      const leftScore = this.scores.get(left)?.score ?? DEFAULT_QUALITY
      const rightScore = this.scores.get(right)?.score ?? DEFAULT_QUALITY
      return rightScore - leftScore || (initialOrder.get(left) ?? 0) - (initialOrder.get(right) ?? 0)
    })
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

  /**
   * Run one search.
   *
   * An explicit `provider` bypasses quality ranking. Otherwise each provider is
   * tried in ranked order until the result quality is high enough; a provider
   * failure lowers its score and the next provider is tried.
   */
  async search(request: SearchRequest): Promise<SearchResult[]> {
    if (request.provider !== undefined) {
      const explicit = this.providers.get(request.provider)
      if (explicit === undefined) {
        throw new SearchError(`search provider not registered: ${request.provider}`, undefined, false)
      }
      return this.searchOne(explicit, request)
    }

    const names = this.ranked()
    if (names.length === 0) {
      throw new SearchError('no search providers registered', undefined, false)
    }

    let best: { results: SearchResult[]; quality: number } | undefined
    let lastError: unknown
    for (const name of names) {
      const backend = this.providers.get(name)
      if (backend === undefined) continue

      try {
        const results = await backend.search(request)
        const quality = qualityOf(request.query, results, request.count)
        this.recordSuccess(name, quality)
        if (best === undefined || quality > best.quality) best = { results, quality }
        if (quality >= QUALITY_THRESHOLD) break
      } catch (error) {
        this.recordFailure(name)
        lastError = error
      }
    }

    if (best !== undefined) return best.results
    if (lastError !== undefined) throw lastError
    return []
  }

  private async searchOne(backend: SearchBackend, request: SearchRequest): Promise<SearchResult[]> {
    try {
      const results = await backend.search(request)
      this.recordSuccess(backend.name, qualityOf(request.query, results, request.count))
      return results
    } catch (error) {
      this.recordFailure(backend.name)
      throw error
    }
  }
}
