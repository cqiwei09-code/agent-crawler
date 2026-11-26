import type { Context } from '@deepseek-ai/cordis'
import { SearchError } from '../types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from '../types.ts'

/** Configuration for the DeepSeek Search backend. */
export interface DeepSeekSearchConfig {
  apiKey?: string
  baseURL?: string
}

interface WireResult {
  rerank_score?: unknown
  title?: unknown
  url?: unknown
  snippet?: unknown
  summary?: unknown
  content?: unknown
  site_name?: unknown
  site_icon?: unknown
  date?: unknown
  authority?: unknown
}

interface WireResponse {
  results?: WireResult[]
}

interface WireError {
  error?: {
    message?: unknown
  }
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function toResult(result: WireResult): SearchResult {
  const siteName = optionalString(result.site_name)
  const siteIcon = optionalString(result.site_icon)
  const date = optionalString(result.date)
  const authority = optionalNumber(result.authority)
  const rerankScore = optionalNumber(result.rerank_score)
  return {
    title: stringOf(result.title),
    url: stringOf(result.url),
    snippet: stringOf(result.snippet),
    summary: stringOf(result.summary),
    content: stringOf(result.content),
    ...(siteName === undefined ? {} : { siteName }),
    ...(siteIcon === undefined ? {} : { siteIcon }),
    ...(date === undefined ? {} : { date }),
    ...(authority === undefined ? {} : { authority }),
    ...(rerankScore === undefined ? {} : { rerankScore }),
  }
}

/** DeepSeek Search backend: POST /v1/tools/search. */
export class DeepSeekSearchBackend implements SearchBackend {
  readonly name = 'deepseek'
  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(config: DeepSeekSearchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.deepseek.com'
  }

  async search(request: SearchRequest): Promise<SearchResult[]> {
    if (!this.apiKey) throw new SearchError('DEEPSEEK_API_KEY is not set', undefined, false)

    const query = request.query.trim()
    if (query.length === 0 || query.length > 128) {
      throw new SearchError('query must contain 1 to 128 characters', undefined, false)
    }
    const count = request.count ?? 10
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new SearchError('count must be an integer between 1 and 50', undefined, false)
    }

    const url = `${this.baseURL.replace(/\/+$/, '')}/v1/tools/search`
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
        body: JSON.stringify({
          query,
          count,
          need_content: request.needContent === true,
        }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw new SearchError(`DeepSeek search aborted or timed out: ${url}`, undefined, true)
      }
      throw new SearchError(`DeepSeek search failed: ${(error as Error).message}`, undefined, true)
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
      throw new SearchError(
        `DeepSeek search ${status}: ${message}`,
        status,
        status === 408 || status === 429 || status >= 500,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new SearchError(
        `DeepSeek search returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    if (!Array.isArray(payload.results)) return []
    return payload.results.map(toResult)
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-search-deepseek'

/** This provider registers into the search capability seam. */
export const inject = ['webSearch']

/** Configuration accepted by the DeepSeek provider plugin. */
export interface PluginConfig extends DeepSeekSearchConfig {
  /** Environment variable holding the API key. Defaults to `DEEPSEEK_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `DEEPSEEK_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the DeepSeek Search provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'DEEPSEEK_API_KEY')
  if (apiKey === undefined) {
    throw new Error(`${config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'} is not set`)
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'DEEPSEEK_BASE_URL')
  const backend = new DeepSeekSearchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
  })
  ctx.effect(() => ctx.webSearch.register(backend), 'websearch:deepseek')
}
