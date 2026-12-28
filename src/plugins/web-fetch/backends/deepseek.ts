import type { Context } from '@deepseek-ai/cordis'
import { FetchError, parseFetchUrl } from '../types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from '../types.ts'

/** Configuration for the DeepSeek Fetch backend. */
export interface DeepSeekFetchConfig {
  apiKey?: string
  baseURL?: string
  /** Per-request timeout in ms. Defaults to 30_000. */
  timeoutMs?: number
}

interface WireResponse {
  title?: unknown
  content?: unknown
}

interface WireError {
  error?: {
    message?: unknown
  }
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** DeepSeek Fetch backend: POST /v1/tools/fetch. */
export class DeepSeekFetchBackend implements FetchBackend {
  readonly name = 'deepseek'
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly timeoutMs: number

  constructor(config: DeepSeekFetchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.deepseek.com'
    this.timeoutMs = config.timeoutMs ?? 30_000
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    if (!this.apiKey) throw new FetchError('DEEPSEEK_API_KEY is not set', undefined, false)
    const target = parseFetchUrl(request.url)

    const url = `${this.baseURL.replace(/\/+$/, '')}/v1/tools/fetch`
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
        body: JSON.stringify({ url: target.toString() }),
        signal,
      })
    } catch (error) {
      if (request.signal?.aborted) {
        throw new FetchError(`DeepSeek fetch aborted by caller: ${url}`, undefined, false)
      }
      if (signal.aborted) {
        throw new FetchError(`DeepSeek fetch aborted or timed out: ${url}`, undefined, true)
      }
      throw new FetchError(`DeepSeek fetch failed: ${(error as Error).message}`, undefined, true)
    }

    const text = await response.text()
    if (!response.ok) {
      let message = text.slice(0, 1_000) || response.statusText
      try {
        const payload = JSON.parse(text) as WireError
        if (typeof payload.error?.message === 'string') message = payload.error.message
      } catch {
        // Keep the raw response text when the error body is not JSON.
      }
      const status = response.status
      // DeepSeek reports "failed to fetch URL" as 404, which means this backend
      // could not read the page, not that the URL itself is invalid. Other
      // providers may still succeed, so 404 stays retryable here.
      throw new FetchError(
        `DeepSeek fetch ${status}: ${message}`,
        status,
        status === 404 || status === 408 || status === 429 || status >= 500,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new FetchError(
        `DeepSeek fetch returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    const content = stringOf(payload.content)
    if (content === '') {
      throw new FetchError(
        `DeepSeek fetch returned no readable content: ${target.toString()}`,
        response.status,
        true,
      )
    }

    return {
      url: target.toString(),
      title: stringOf(payload.title),
      content,
    }
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-fetch-deepseek'

/** This provider registers into the fetch capability seam. */
export const inject = ['webFetch']

/** Configuration accepted by the DeepSeek provider plugin. */
export interface PluginConfig extends DeepSeekFetchConfig {
  /** Environment variable holding the API key. Defaults to `DEEPSEEK_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `DEEPSEEK_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the DeepSeek Fetch provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'DEEPSEEK_API_KEY')
  if (apiKey === undefined) {
    throw new Error(`${config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'} is not set`)
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'DEEPSEEK_BASE_URL')
  const backend = new DeepSeekFetchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  })
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:deepseek')
}
