import { Service, type Context } from '@deepseek-ai/cordis'
import { FallbackSearchBackend } from './fallback.ts'
import { SearchError } from './types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    webSearch: WebSearchService
  }
}

/** Configuration for the search capability seam. */
export interface Config {
  /** Primary provider id, such as `deepseek` or `tavily`. */
  provider?: string
  /** Optional provider id used after a retryable primary failure. */
  fallback?: string
}

/**
 * Search capability seam (`ctx.webSearch`).
 *
 * Providers register themselves; tools call `search()` without knowing HTTP API
 * details. An optional `request.provider` forces one registered provider.
 */
export class WebSearchService extends Service {
  private readonly providers = new Map<string, SearchBackend>()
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
      }
    }
  }

  /** Registered provider ids, in registration order. */
  list(): string[] {
    return [...this.providers.keys()]
  }

  /**
   * Run one search.
   *
   * An explicit `provider` bypasses the configured primary/fallback pair so the
   * model can switch engines when a query returns poor results.
   */
  async search(request: SearchRequest): Promise<SearchResult[]> {
    if (request.provider !== undefined) {
      const explicit = this.providers.get(request.provider)
      if (explicit === undefined) {
        throw new SearchError(`search provider not registered: ${request.provider}`, undefined, false)
      }
      return explicit.search(request)
    }

    const primary = this.providers.get(this.provider)
    if (primary === undefined) {
      throw new SearchError(`search provider not registered: ${this.provider}`, undefined, false)
    }

    if (this.fallback === 'none' || this.fallback === this.provider) {
      return primary.search(request)
    }

    const secondary = this.providers.get(this.fallback)
    if (secondary === undefined) {
      throw new SearchError(`fallback search provider not registered: ${this.fallback}`, undefined, false)
    }
    return new FallbackSearchBackend(primary, secondary).search(request)
  }
}
