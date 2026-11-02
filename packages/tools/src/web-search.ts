import type { Context } from '@deepseek-ai/cordis'

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-web-search'

/** This tool needs the registry service. */
export const inject = ['tools']

/** Configuration accepted by the web-search plugin. */
export interface Config {
  /** Tavily API key; required when the tool is called. */
  apiKey?: string
  /** Tavily API base URL. */
  baseURL?: string
}

interface TavilyResult {
  title?: unknown
  url?: unknown
  content?: unknown
  score?: unknown
}

interface TavilyResponse {
  results?: TavilyResult[]
}

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Collapse whitespace in a snippet. */
function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Web search tool plugin (`web_search`) backed by Tavily.
 *
 * The agent only sees the tool schema and text results; Tavily stays inside
 * this plugin.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const apiKey = config.apiKey
  const baseURL = (config.baseURL ?? 'https://api.tavily.com').replace(/\/+$/, '')

  ctx.effect(() => ctx.tools.register({
    name: 'web_search',
    description: 'Search the web for a topic and return result titles, URLs and snippets. Use short, specific queries.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query, ideally a short phrase with the key terms.',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Number of results to return (default 5).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      if (!apiKey) throw new Error('TAVILY_API_KEY is not set')

      const args = asObject(rawArgs)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) throw new Error('query is required')

      const requested = typeof args.max_results === 'number' ? Math.floor(args.max_results) : 5
      const maxResults = Math.min(10, Math.max(1, requested))
      const timeout = AbortSignal.timeout(30_000)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

      const response = await fetch(`${baseURL}/search`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          search_depth: 'basic',
          include_answer: false,
        }),
        signal: combined,
      })

      const text = await response.text()
      if (!response.ok) {
        throw new Error(`Tavily ${response.status}: ${text.slice(0, 1_000) || response.statusText}`)
      }

      let payload: TavilyResponse
      try {
        payload = JSON.parse(text) as TavilyResponse
      } catch {
        throw new Error(`Tavily returned invalid JSON: ${text.slice(0, 500)}`)
      }

      const results = (payload.results ?? []).filter(
        (result) => typeof result.url === 'string' && result.url.length > 0,
      )
      if (results.length === 0) return `No results for: ${query}`

      return results
        .map((result, index) => {
          const title = typeof result.title === 'string' ? compact(result.title) : '(untitled)'
          const snippet = typeof result.content === 'string' ? compact(result.content).slice(0, 500) : ''
          return `${index + 1}. ${title}\n   ${result.url}\n   ${snippet}`
        })
        .join('\n\n')
    },
  }), 'tool:web_search')
}
