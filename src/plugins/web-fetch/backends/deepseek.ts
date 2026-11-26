import type { Context } from '@deepseek-ai/cordis'
import { FetchError } from '../types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from '../types.ts'

/** Configuration for the DeepSeek Fetch backend. */
export interface DeepSeekFetchConfig {
  apiKey?: string
  baseURL?: string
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

/** Validate the URL constraints documented for POST /v1/tools/fetch. */
function parseTarget(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new FetchError(`invalid URL: ${raw}`, undefined, false)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError(`unsupported URL protocol: ${url.protocol}`, undefined, false)
  }
  if (url.username !== '' || url.password !== '') {
    throw new FetchError('URL must not contain credentials', undefined, false)
  }
  if (url.toString().length > 8192) {
    throw new FetchError('URL must contain at most 8192 characters', undefined, false)
  }
  return url
}

/** DeepSeek Fetch backend: POST /v1/tools/fetch. */
export class DeepSeekFetchBackend implements FetchBackend {
  readonly name = 'deepseek'
  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(config: DeepSeekFetchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.deepseek.com'
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    if (!this.apiKey) throw new FetchError('DEEPSEEK_API_KEY is not set', undefined, false)
    const target = parseTarget(request.url)

    const url = `${this.baseURL.replace(/\/+$/, '')}/v1/tools/fetch`
    const timeout = AbortSignal.timeout(30_000)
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
      throw new FetchError(
        `DeepSeek fetch ${status}: ${message}`,
        status,
        status === 408 || status === 429 || status >= 500,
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

    return {
      url: target.toString(),
      title: stringOf(payload.title),
      content: stringOf(payload.content),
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
  })
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:deepseek')
}
