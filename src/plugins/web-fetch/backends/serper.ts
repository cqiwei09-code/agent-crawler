import type { Context } from '@deepseek-ai/cordis'
import { FetchError, parseFetchUrl } from '../types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from '../types.ts'

/** Configuration for the Serper Scrape backend. */
export interface SerperFetchConfig {
  apiKey?: string
  baseURL?: string
  /** Per-request timeout in ms. Defaults to 30_000. */
  timeoutMs?: number
}

interface WireMetadata {
  title?: unknown
  url?: unknown
}

interface WireResponse {
  markdown?: unknown
  text?: unknown
  title?: unknown
  metadata?: WireMetadata
}

interface WireError {
  message?: unknown
  error?: unknown
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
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

/** Use the first H1 as the page title; lower-level headings are often navigation. */
function titleOf(content: string): string {
  const match = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(content)
  return match?.[1]?.trim() ?? ''
}

/** Serper Scrape backend: POST {SERPER_SCRAPE_BASE_URL}. */
export class SerperFetchBackend implements FetchBackend {
  readonly name = 'serper'
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly timeoutMs: number

  constructor(config: SerperFetchConfig) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://scrape.serper.dev'
    this.timeoutMs = config.timeoutMs ?? 30_000
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    if (!this.apiKey) throw new FetchError('SERPER_API_KEY is not set', undefined, false)
    const target = parseFetchUrl(request.url)

    const url = this.baseURL.replace(/\/+$/, '')
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'X-API-KEY': this.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ url: target.toString(), includeMarkdown: true }),
        signal,
      })
    } catch (error) {
      if (request.signal?.aborted) {
        throw new FetchError(`Serper scrape aborted by caller: ${url}`, undefined, false)
      }
      if (signal.aborted) {
        throw new FetchError(`Serper scrape aborted or timed out: ${url}`, undefined, true)
      }
      throw new FetchError(`Serper scrape failed: ${(error as Error).message}`, undefined, true)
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
        `Serper scrape ${status}: ${errorMessage(parsed, text.slice(0, 1_000) || response.statusText)}`,
        status,
        status !== 401 && status !== 402,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new FetchError(
        `Serper scrape returned invalid JSON: ${text.slice(0, 500)}`,
        response.status,
        true,
      )
    }

    const content = stringOf(payload.markdown) || stringOf(payload.text)
    if (content === '') {
      throw new FetchError(
        `Serper scrape returned no readable content: ${target.toString()}`,
        response.status,
        true,
      )
    }

    return {
      url: stringOf(payload.metadata?.url) || target.toString(),
      title: stringOf(payload.metadata?.title) || stringOf(payload.title) || titleOf(content),
      content,
    }
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-fetch-serper'

/** This provider registers into the fetch capability seam. */
export const inject = ['webFetch']

/** Configuration accepted by the Serper fetch provider plugin. */
export interface PluginConfig extends SerperFetchConfig {
  /** Environment variable holding the API key. Defaults to `SERPER_API_KEY`. */
  apiKeyEnv?: string
  /** Environment variable holding the scrape endpoint. Defaults to `SERPER_SCRAPE_BASE_URL`. */
  baseURLEnv?: string
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Register the Serper Scrape provider. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  const apiKey = config.apiKey ?? envValue(config.apiKeyEnv ?? 'SERPER_API_KEY')
  if (apiKey === undefined) {
    // Serper is an optional third provider; keep the standard preset usable
    // before the key is configured.
    process.stderr.write('agent-crawler: SERPER_API_KEY is not set; web_fetch provider "serper" is disabled\n')
    return
  }
  const baseURL = config.baseURL ?? envValue(config.baseURLEnv ?? 'SERPER_SCRAPE_BASE_URL')
  const backend = new SerperFetchBackend({
    apiKey,
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  })
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:serper')
}
