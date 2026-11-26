import type { Context } from '@deepseek-ai/cordis'
import { SearchError } from '../types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from '../types.ts'

/** Configuration for the Tavily Search backend. */
export interface TavilySearchConfig {
  apiKey?: string
  baseURL?: string
}

interface WireResult {
  title?: unknown
  url?: unknown
  content?: unknown
  score?: unknown
  raw_content?: unknown
  published_date?: unknown
  favicon?: unknown
}

interface WireResponse {
  results?: WireResult[]
}

interface WireError {
  detail?: unknown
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

function toResult(result: WireResult, needContent: boolean): SearchResult {
  const content = stringOf(result.content)
  const rawContent = needContent ? stringOf(result.raw_content) : ''
  const date = optionalString(result.published_date)
  const siteIcon = optionalString(result.favicon)
  const score = optionalNumber(result.score)
  return {
    title: stringOf(result.title),
    url: stringOf(result.url),
    snippet: content,
    summary: content,
    content: rawContent,
    ...(date === undefined ? {} : { date }),
    ...(siteIcon === undefined ? {} : { siteIcon }),
    ...(score === undefined ? {} : { score }),
  }
}

/** Tavily Search backend: POST /search. */
export class TavilySearchBackend implements SearchBackend {
  readonly name = 'tavily'
  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(config: TavilySearchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.tavily.com'
  }

  async search(request: SearchRequest): Promise<SearchResult[]> {
    if (!this.apiKey) throw new SearchError('TAVILY_API_KEY is not set', undefined, false)

    const query = request.query.trim()
    if (query.length === 0 || query.length > 128) {
      throw new SearchError('query must contain 1 to 128 characters', undefined, false)
    }
    const requested = request.count ?? 10
    if (!Number.isInteger(requested) || requested < 1 || requested > 50) {
      throw new SearchError('count must be an integer between 1 and 50', undefined, false)
    }
    const maxResults = Math.min(20, requested)
    const needContent = request.needContent === true

    const url = `${this.baseURL.replace(/\/+$/, '')}/search`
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
          max_results: maxResults,
          search_depth: 'basic',
          include_raw_content: needContent ? 'markdown' : false,
          include_published_date: true,
          include_favicon: true,
          topic: 'general',
        }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw new SearchError(`Tavily search aborted or timed out: ${url}`, undefined, true)
      }
      throw new SearchError(`Tavily search failed: ${(error as Error).message}`, undefined, true)
    }

    const text = await response.text()
    if (!response.ok) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        // Fall back to the raw response text.
      }
      const retryable = response.status === 408 || response.status === 429 || response.status === 434 || response.status >= 500
      throw new SearchError(
        `Tavily search ${response.status}: ${errorMessage(parsed, text.slice(0, 1_000) || response.statusText)}`,
        response.status,
        retryable,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new SearchError(
        `Tavily search returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    if (!Array.isArray(payload.results)) return []
    return payload.results.map((result) => toResult(result, needContent))
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-search-tavily'

/** This provider registers into the search capability seam. */
export const inject = ['webSearch']

/** Configuration accepted by the Tavily provider plugin. */
export interface PluginConfig extends TavilySearchConfig {
  /** Environment variable holding the API key. Defaults to `TAVILY_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `TAVILY_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the Tavily Search provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'TAVILY_API_KEY')
  if (apiKey === undefined) {
    throw new Error(`${config.apiKeyEnv ?? 'TAVILY_API_KEY'} is not set`)
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'TAVILY_BASE_URL')
  const backend = new TavilySearchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
  })
  ctx.effect(() => ctx.webSearch.register(backend), 'websearch:tavily')
}
