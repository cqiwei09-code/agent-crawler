import { Service, type Context } from '@deepseek-ai/cordis'
import { FallbackFetchBackend } from './fallback.ts'
import { FetchError, isRetryableFetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'
import type { ToolMemoryService } from '../tool-memory/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    webFetch: WebFetchService
  }
}

/** Configuration for the fetch capability seam. */
export interface Config {
  /** Primary provider id, such as `deepseek` or `http`. */
  provider?: string
  /** Provider ids tried after a retryable failure, in order. */
  fallbacks?: string[]
  /** Optional minimum chars to consider a fetched page complete before trying fallbacks. */
  minCompleteChars?: number
}

/** Memory tool id used for provider experience. */
const MEMORY_TOOL = 'web_fetch'

/** Content shorter than this is treated as a shell page. */
const MIN_USEFUL_CHARS = 200

/**
 * Challenge and error phrases that mean the page is not the target content.
 *
 * Kept deliberately short: a false positive would mark a real page as failed.
 */
const CHALLENGE_PATTERN = /verifying your browser|checking your browser|just a moment|access denied|captcha|enable javascript|请开启javascript|访问过于频繁|安全验证/i

/**
 * Decide whether a fetched page is usable for the memory counters.
 *
 * The old signal was "content is not empty", which counted a JavaScript shell
 * that only returned navigation as a success. That inflated slow backends'
 * scores and pushed them to the front of the chain.
 *
 * This is still a shape check, not a quality judgment: it only rejects pages
 * that are clearly not the target content.
 */
export function isUsefulContent(content: string): boolean {
  const text = content.trim()
  if (text.length < MIN_USEFUL_CHARS) return false
  if (CHALLENGE_PATTERN.test(text)) return false
  return true
}

/**
 * Coarse site category used by the memory counters.
 *
 * It only decides which counters to update; it never changes how a page is
 * scored or returned.
 */
export function categoryOf(url: string): string {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return 'general'
  }
  if (host.includes('wikipedia') || host.includes('wiki')) return 'wiki'
  if (host.includes('github') || host.includes('gitlab')) return 'code'
  if (host.includes('news') || host.includes('blog') || host.includes('medium')) return 'news'
  if (host.includes('docs') || host.includes('developer')) return 'docs'
  return 'general'
}

/**
 * Fetch capability seam (`ctx.webFetch`).
 *
 * Providers register themselves; tools call `fetch()` without knowing HTTP API
 * details. An optional `request.provider` forces one registered provider.
 *
 * Without an explicit provider the configured chain is tried in order. When
 * `ctx.toolMemory` is mounted, per-category success history reorders the chain
 * and every attempt is recorded.
 */
export class WebFetchService extends Service {
  private readonly providers = new Map<string, FetchBackend>()
  private readonly provider: string
  private readonly fallbacks: readonly string[]
  private readonly minCompleteChars: number | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webFetch')
    this.provider = config.provider ?? 'deepseek'
    this.fallbacks = config.fallbacks ?? []
    this.minCompleteChars = config.minCompleteChars
  }

  /** Optional: the preset may omit the memory plugin. */
  private memory(): ToolMemoryService | undefined {
    return this.ctx.reflect.get('toolMemory') as ToolMemoryService | undefined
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

  /** Chain order for one category: learned score first, configured order on ties. */
  private order(category: string): string[] {
    const names = [this.provider, ...this.fallbacks]
      .filter((name, index, all) => name !== 'none' && all.indexOf(name) === index)
    const memory = this.memory()
    return memory === undefined ? names : memory.rank(MEMORY_TOOL, category, names)
  }

  /**
   * Wrap one backend so each attempt updates the memory.
   *
   * `useful` means the backend returned the page content, not just a shell.
   * It stays a shape check — see {@link isUsefulContent} — so the memory never
   * claims to judge semantic quality.
   */
  private observed(name: string, backend: FetchBackend, category: string): FetchBackend {
    const memory = this.memory()
    if (memory === undefined) return backend
    return {
      name,
      async fetch(request: FetchRequest): Promise<FetchResult> {
        const startedAt = performance.now()
        try {
          const result = await backend.fetch(request)
          await memory.record(MEMORY_TOOL, name, category, {
            useful: isUsefulContent(result.content),
            latencyMs: performance.now() - startedAt,
          })
          return result
        } catch (error) {
          await memory.recordFailure(MEMORY_TOOL, name, category, performance.now() - startedAt)
          throw error
        }
      },
    }
  }

  /**
   * Fetch one page.
   *
   * An explicit `provider` bypasses the configured chain so the model can choose
   * a text-preserving backend for metadata or pagination.
   */
  async fetch(request: FetchRequest): Promise<FetchResult> {
    const category = categoryOf(request.url)

    if (request.provider !== undefined) {
      const explicit = this.providers.get(request.provider)
      if (explicit === undefined) {
        throw new FetchError(`fetch provider not registered: ${request.provider}`, undefined, false)
      }
      try {
        return await this.observed(explicit.name, explicit, category).fetch(request)
      } catch (error) {
        if (!isRetryableFetchError(error)) throw error
        const backups: FetchBackend[] = []
        for (const name of this.order(category)) {
          if (name === explicit.name) continue
          const backend = this.providers.get(name)
          if (backend !== undefined) backups.push(this.observed(name, backend, category))
        }
        if (backups.length === 0) throw error
        const { provider: _ignored, ...rest } = request
        return new FallbackFetchBackend(backups, this.minCompleteChars).fetch(rest)
      }
    }

    const chain: FetchBackend[] = []
    for (const name of this.order(category)) {
      const backend = this.providers.get(name)
      if (backend === undefined) {
        throw new FetchError(`fetch provider not registered: ${name}`, undefined, false)
      }
      chain.push(this.observed(name, backend, category))
    }

    if (chain.length === 0) {
      throw new FetchError('no fetch providers registered', undefined, false)
    }
    if (chain.length === 1) {
      return (chain[0] as FetchBackend).fetch(request)
    }
    return new FallbackFetchBackend(chain, this.minCompleteChars).fetch(request)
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
