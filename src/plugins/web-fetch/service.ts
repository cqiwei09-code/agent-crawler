import { Service, type Context } from '@deepseek-ai/cordis'
import { FallbackFetchBackend } from './fallback.ts'
import { FetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    webFetch: WebFetchService
  }
}

/** Configuration for the fetch capability seam. */
export interface Config {
  /** Primary provider id, such as `deepseek` or `http`. */
  provider?: string
  /** Optional provider id used after a retryable primary failure. */
  fallback?: string
}

/**
 * Fetch capability seam (`ctx.webFetch`).
 *
 * Providers register themselves; tools call `fetch()` without knowing HTTP API
 * details. An optional `request.provider` forces one registered provider.
 */
export class WebFetchService extends Service {
  private readonly providers = new Map<string, FetchBackend>()
  private readonly provider: string
  private readonly fallback: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webFetch')
    this.provider = config.provider ?? 'deepseek'
    this.fallback = config.fallback ?? 'none'
  }

  /** Register one fetch provider. */
  register(provider: FetchBackend): () => void {
    if (this.providers.has(provider.name)) {
      throw new Error(`fetch provider already registered: ${provider.name}`)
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
   * Fetch one page.
   *
   * An explicit `provider` bypasses the configured primary/fallback pair so the
   * model can choose a text-preserving backend for metadata or pagination.
   */
  async fetch(request: FetchRequest): Promise<FetchResult> {
    if (request.provider !== undefined) {
      const explicit = this.providers.get(request.provider)
      if (explicit === undefined) {
        throw new FetchError(`fetch provider not registered: ${request.provider}`, undefined, false)
      }
      return explicit.fetch(request)
    }

    const primary = this.providers.get(this.provider)
    if (primary === undefined) {
      throw new FetchError(`fetch provider not registered: ${this.provider}`, undefined, false)
    }

    if (this.fallback === 'none' || this.fallback === this.provider) {
      return primary.fetch(request)
    }

    const secondary = this.providers.get(this.fallback)
    if (secondary === undefined) {
      throw new FetchError(`fallback fetch provider not registered: ${this.fallback}`, undefined, false)
    }
    return new FallbackFetchBackend(primary, secondary).fetch(request)
  }
}
