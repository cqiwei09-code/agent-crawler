import type { Context } from '@deepseek-ai/cordis'
import { FetchError, parseFetchUrl } from '../types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from '../types.ts'

/** Configuration for the Tavily Extract backend. */
export interface TavilyFetchConfig {
  apiKey?: string
  baseURL?: string
  /** Per-request timeout in ms. Defaults to 15_000. */
  timeoutMs?: number
}

interface WireResult {
  url?: unknown
  raw_content?: unknown
}

interface WireFailure {
  url?: unknown
  error?: unknown
}

interface WireResponse {
  results?: WireResult[]
  failed_results?: WireFailure[]
}

interface WireError {
  detail?: unknown
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function errorMessage(payload: unknown, fallback: string): string {
  if (typeof payload !== 'object' || payload === null) return fallback
  const detail = (payload as WireError).detail
  if (typeof detail === 'string') return detail
  if (typeof detail === 'object' && detail !== null) {
    const message = (detail as { error?: unknown }).error
    if (typeof message === 'string') return message
  }
  return fallback
}

/** Use the first H1 as the page title; lower-level headings are often navigation. */
function titleOf(content: string): string {
  const match = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(content)
  return match?.[1]?.trim() ?? ''
}

/** Tavily Extract backend: POST /extract. */
export class TavilyFetchBackend implements FetchBackend {
  readonly name = 'tavily'
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly timeoutMs: number

  constructor(config: TavilyFetchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.tavily.com'
    this.timeoutMs = config.timeoutMs ?? 15_000
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    if (!this.apiKey) throw new FetchError('TAVILY_API_KEY is not set', undefined, false)
    const target = parseFetchUrl(request.url)

    const url = `${this.baseURL.replace(/\/+$/, '')}/extract`
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          urls: target.toString(),
          extract_depth: 'basic',
          include_images: false,
        }),
        signal,
      })
    } catch (error) {
      if (request.signal?.aborted) {
        throw new FetchError(`Tavily extract aborted by caller: ${url}`, undefined, false)
      }
      if (signal.aborted) {
        throw new FetchError(`Tavily extract aborted or timed out: ${url}`, undefined, true)
      }
      throw new FetchError(`Tavily extract failed: ${(error as Error).message}`, undefined, true)
    }

    const text = await response.text()
    if (!response.ok) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        // Fall back to the raw response text.
      }
      const status = response.status
      throw new FetchError(
        `Tavily extract ${status}: ${errorMessage(parsed, text.slice(0, 1_000) || response.statusText)}`,
        status,
        status !== 401 && status !== 402,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new FetchError(
        `Tavily extract returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    const result = Array.isArray(payload.results) ? payload.results[0] : undefined
    const content = stringOf(result?.raw_content)
    if (content === '') {
      const failure = Array.isArray(payload.failed_results)
        ? payload.failed_results[0]?.error
        : undefined
      throw new FetchError(
        `Tavily extract returned no readable content: ${stringOf(failure) || target.toString()}`,
        response.status,
        true,
      )
    }

    return {
      url: stringOf(result?.url) || target.toString(),
      title: titleOf(content),
      content,
    }
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-fetch-tavily'

/** This provider registers into the fetch capability seam. */
export const inject = ['webFetch']

/** Configuration accepted by the Tavily fetch provider plugin. */
export interface PluginConfig extends TavilyFetchConfig {
  /** Environment variable holding the API key. Defaults to `TAVILY_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `TAVILY_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the Tavily Extract provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'TAVILY_API_KEY')
  if (apiKey === undefined) {
    throw new Error(`${config.apiKeyEnv ?? 'TAVILY_API_KEY'} is not set`)
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'TAVILY_BASE_URL')
  const backend = new TavilyFetchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  })
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:tavily')
}
