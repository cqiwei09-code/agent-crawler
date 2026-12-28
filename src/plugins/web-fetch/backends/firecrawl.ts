import type { Context } from '@deepseek-ai/cordis'
import { FetchError, parseFetchUrl } from '../types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from '../types.ts'

/** Configuration for the Firecrawl scrape backend. */
export interface FirecrawlFetchConfig {
  /** API key; omitted means the Keyless tier (rate limited by IP). */
  apiKey?: string
  baseURL?: string
  /** Per-request timeout in ms. Defaults to 60_000. */
  timeoutMs?: number
}

interface WireData {
  markdown?: unknown
  metadata?: {
    title?: unknown
    sourceURL?: unknown
    statusCode?: unknown
  }
}

interface WireResponse {
  success?: unknown
  data?: WireData
  error?: unknown
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Read the page title.
 *
 * The API declares `title` as a string or a string array; take the first
 * non-empty entry when it is an array so a multi-title page still names itself.
 */
function titleOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim() !== '') return entry
    }
  }
  return ''
}

/** Read the error message Firecrawl puts in `error` or `data.metadata`. */
function errorMessage(payload: unknown, fallback: string): string {
  if (typeof payload !== 'object' || payload === null) return fallback
  const error = (payload as WireResponse).error
  if (typeof error === 'string' && error.length > 0) return error
  return fallback
}

/**
 * Firecrawl scrape backend: POST /v2/scrape.
 *
 * Returns clean Markdown with navigation and ads removed, which is why it is
 * useful for pages where raw HTML yields mostly menus.
 */
/** Simple bounded concurrency semaphore respecting AbortSignal (matches Firecrawl maxConcurrency=4). */
class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []
  private readonly limit: number
  constructor(limit: number) {
    this.limit = Math.max(1, limit)
  }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new FetchError('Firecrawl scrape aborted by caller', undefined, false)
    if (this.active < this.limit) {
      this.active++
      return () => this.release()
    }
    await new Promise<void>((resolve, reject) => {
      const onWake = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        const idx = this.queue.indexOf(onWake)
        if (idx !== -1) this.queue.splice(idx, 1)
        reject(new FetchError('Firecrawl scrape aborted by caller', undefined, false))
      }
      this.queue.push(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    this.active++
    return () => this.release()
  }
  private release(): void {
    this.active--
    const next = this.queue.shift()
    if (next) next()
  }
}

const firecrawlSemaphore = new Semaphore(4)

export class FirecrawlFetchBackend implements FetchBackend {
  readonly name = 'firecrawl'
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly timeoutMs: number

  constructor(config: FirecrawlFetchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.firecrawl.dev'
    this.timeoutMs = config.timeoutMs ?? 60_000
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    const target = parseFetchUrl(request.url)

    const url = `${this.baseURL.replace(/\/+$/, '')}/v2/scrape`
    const release = await firecrawlSemaphore.acquire(request.signal)
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

    let response: Response
    let text: string
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey === undefined ? {} : { authorization: `Bearer ${this.apiKey}` }),
        },
        body: JSON.stringify({
          url: target.toString(),
          formats: ['markdown'],
          // Keep only the main content and block ads/cookie banners; both are
          // the documented defaults, set explicitly so a default change cannot
          // silently alter what we send to the model.
          onlyMainContent: true,
          blockAds: true,
          // Keep Firecrawl's server-side timeout below our client abort signal
          // (50s at the 60s default; scales down cleanly when timeoutMs is tighter).
          timeout: Math.max(5_000, Math.min(50_000, this.timeoutMs - 3_000)),
        }),
        signal,
      })
      text = await response.text()
    } catch (error) {
      if (request.signal?.aborted) {
        throw new FetchError(`Firecrawl scrape aborted by caller: ${url}`, undefined, false)
      }
      if (signal.aborted) {
        throw new FetchError(`Firecrawl scrape aborted or timed out: ${url}`, undefined, true)
      }
      throw new FetchError(`Firecrawl scrape failed: ${(error as Error).message}`, undefined, true)
    } finally {
      release()
    }
    if (!response.ok) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        // Fall back to the raw response text.
      }
      const status = response.status
      throw new FetchError(
        `Firecrawl scrape ${status}: ${errorMessage(parsed, text.slice(0, 1_000) || response.statusText)}`,
        status,
        status !== 401 && status !== 402,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new FetchError(
        `Firecrawl scrape returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    if (payload.success === false) {
      throw new FetchError(
        `Firecrawl scrape failed: ${errorMessage(payload, 'unknown error')}`,
        response.status,
        true,
      )
    }

    const targetStatus = payload.data?.metadata?.statusCode
    if (typeof targetStatus === 'number' && targetStatus >= 400) {
      throw new FetchError(
        `Firecrawl target returned HTTP ${targetStatus}: ${target.toString()}`,
        targetStatus,
        targetStatus !== 404 && targetStatus !== 410,
      )
    }

    const content = stringOf(payload.data?.markdown)
    if (content.trim() === '') {
      throw new FetchError(
        `Firecrawl scrape returned no readable content: ${target.toString()}`,
        response.status,
        true,
      )
    }

    const title = titleOf(payload.data?.metadata?.title)
    const sourceURL = stringOf(payload.data?.metadata?.sourceURL)

    return {
      url: sourceURL || target.toString(),
      title,
      content,
    }
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-fetch-firecrawl'

/** This provider registers into the fetch capability seam. */
export const inject = ['webFetch']

/** Configuration accepted by the Firecrawl fetch provider plugin. */
export interface PluginConfig extends FirecrawlFetchConfig {
  /** Environment variable holding the API key. Defaults to `FIRECRAWL_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `FIRECRAWL_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/**
 * Register the Firecrawl provider.
 *
 * Unlike the other providers, a missing key is not fatal: the Keyless tier
 * still works with per-IP limits, so development does not need a key.
 */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'FIRECRAWL_API_KEY')
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'FIRECRAWL_BASE_URL')
  const backend = new FirecrawlFetchBackend({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  })
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:firecrawl')
}
