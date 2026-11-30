import type { Context } from '@deepseek-ai/cordis'
import { SearchError } from '../types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from '../types.ts'

/** Configuration for the Serper Search backend. */
export interface SerperSearchConfig {
  apiKey?: string
  baseURL?: string
}

interface WireResult {
  title?: unknown
  link?: unknown
  snippet?: unknown
  date?: unknown
}

interface WireResponse {
  organic?: WireResult[]
}

interface WireError {
  message?: unknown
  error?: unknown
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function errorMessage(payload: unknown, fallback: string): string {
  if (typeof payload !== 'object' || payload === null) return fallback
  const record = payload as WireError
  if (typeof record.message === 'string') return record.message
  if (typeof record.error === 'string') return record.error
  if (typeof record.error === 'object' && record.error !== null) {
    const message = (record.error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return fallback
}

function toResult(result: WireResult): SearchResult {
  const snippet = stringOf(result.snippet)
  const date = optionalString(result.date)
  return {
    title: stringOf(result.title),
    url: stringOf(result.link),
    snippet,
    summary: snippet,
    ...(date === undefined ? {} : { date }),
  }
}

/** Serper Search backend: POST /search. */
export class SerperSearchBackend implements SearchBackend {
  readonly name = 'serper'
  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(config: SerperSearchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://google.serper.dev'
  }

  async search(request: SearchRequest): Promise<SearchResult[]> {
    if (!this.apiKey) throw new SearchError('SERPER_API_KEY is not set', undefined, false)

    const query = request.query.trim()
    if (query.length === 0 || query.length > 128) {
      throw new SearchError('query must contain 1 to 128 characters', undefined, false)
    }
    const count = request.count ?? 10
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new SearchError('count must be an integer between 1 and 50', undefined, false)
    }

    const url = `${this.baseURL.replace(/\/+$/, '')}/search`
    const timeout = AbortSignal.timeout(30_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'X-API-KEY': this.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ q: query, num: count }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw new SearchError(`Serper search aborted or timed out: ${url}`, undefined, true)
      }
      throw new SearchError(`Serper search failed: ${(error as Error).message}`, undefined, true)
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
      throw new SearchError(
        `Serper search ${status}: ${errorMessage(parsed, text.slice(0, 1_000) || response.statusText)}`,
        status,
        status === 408 || status === 429 || status >= 500,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new SearchError(
        `Serper search returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    if (!Array.isArray(payload.organic)) return []
    return payload.organic.map(toResult)
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-search-serper'

/** This provider registers into the search capability seam. */
export const inject = ['webSearch']

/** Configuration accepted by the Serper provider plugin. */
export interface PluginConfig extends SerperSearchConfig {
  /** Environment variable holding the API key. Defaults to `SERPER_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the base URL. Defaults to `SERPER_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the Serper Search provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'SERPER_API_KEY')
  if (apiKey === undefined) {
    // Serper is an optional third provider; keep the standard preset usable
    // before the key is configured.
    process.stderr.write('agent-crawler: SERPER_API_KEY is not set; web_search provider "serper" is disabled\n')
    return
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'SERPER_BASE_URL')
  const backend = new SerperSearchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
  })
  ctx.effect(() => ctx.webSearch.register(backend), 'websearch:serper')
}
