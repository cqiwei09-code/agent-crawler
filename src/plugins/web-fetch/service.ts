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
 * Providers register themselves; tools call `fetch()` without knowing which
 * HTTP API or credentials are used.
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

  /** Fetch one page through the configured primary/fallback pair. */
  async fetch(request: FetchRequest): Promise<FetchResult> {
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
