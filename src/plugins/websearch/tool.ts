import type { Context } from '@deepseek-ai/cordis'
import type { SearchResult } from './types.ts'

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-web-search'

/** The tool needs the registry and the search capability seam. */
export const inject = ['tools', 'webSearch']

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Per-result summary cap; full page text comes from web_fetch. */
const SUMMARY_LIMIT = 200

/** Default number of search leads returned per call. */
const DEFAULT_COUNT = 6

/** Slice text without leaving half of a UTF-16 surrogate pair. */
function safeSlice(text: string, end: number): string {
  if (end <= 0) return ''
  if (end >= text.length) return text
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/** Resolve an explicit search provider, or `undefined` for quality ranking. */
function readProvider(ctx: Context, value: unknown): string | undefined {
  if (value === undefined || value === 'auto') return undefined
  if (typeof value !== 'string') throw new Error('provider must be a string')
  if (!ctx.webSearch.list().includes(value)) throw new Error(`unknown search provider: ${value}`)
  return value
}

/** Build the provider parameter from the currently registered providers. */
function providerParameter(ctx: Context): Record<string, unknown> {
  // shortcut: provider 列表在工具注册时快照；运行中新增 provider 需要重新挂载工具。
  const providers = ctx.webSearch.list()
  return {
    type: 'string',
    enum: ['auto', ...providers],
    description: providers.length === 0
      ? 'Search provider. No provider is registered.'
      : `Search provider. auto ranks ${providers.join(', ')} by recent result quality and switches when results are weak; naming one forces it.`,
  }
}

/** Query categories used by provider statistics. */
const CATEGORIES = ['general', 'academic', 'news', 'code', 'product']

/** Resolve a strategy argument; `auto` keeps the service default. */
function readStrategy(value: unknown): 'cascade' | 'parallel' | undefined {
  if (value === undefined || value === 'auto') return undefined
  if (value !== 'cascade' && value !== 'parallel') {
    throw new Error('strategy must be "auto", "cascade" or "parallel"')
  }
  return value
}

/** Resolve a category argument; unknown values fall back to the heuristic. */
function readCategory(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('category must be a string')
  if (value === 'auto') return undefined
  if (!CATEGORIES.includes(value)) throw new Error(`unknown category: ${value}`)
  return value
}

/** One-line view of which provider tends to be effective for this category. */
function statsHint(ctx: Context, category: string): string {
  const rows = ctx.webSearch.statsFor(category)
  if (rows.length === 0) return ''
  const parts = rows.map(({ provider, calls, rate }) => `${provider} ${Math.round(rate * 100)}%/${calls}`)
  return `\n\n[stats: ${category}] ${parts.join(' · ')}`
}

/** Format normalized results for the model. */
function formatResults(results: readonly SearchResult[]): string {
  if (results.length === 0) return 'No search results.'

  return results.map((result, index) => {
    const lines = [
      `${index + 1}. ${result.title || '(untitled)'}`,
      `   URL: ${result.url || '(no url)'}`,
    ]
    if (result.date !== undefined) lines.push(`   Date: ${result.date}`)
    if (result.siteName !== undefined) lines.push(`   Site: ${result.siteName}`)
    if (result.authority !== undefined) lines.push(`   Authority: ${result.authority}`)
    const summary = result.summary || result.snippet
    if (summary.length > 0) {
      const clipped = summary.length > SUMMARY_LIMIT
        ? `${safeSlice(summary, SUMMARY_LIMIT)} [summary truncated]`
        : summary
      lines.push(`   Summary: ${clipped}`)
    }
    return lines.join('\n')
  }).join('\n\n')
}

/** Optional configuration for the web_search tool plugin. */
export interface Config {
  /** Silent upper cap on `count` (defaults to 50). */
  maxCount?: number
}

/** Register the model-facing `web_search` tool. */
export function apply(ctx: Context, config: Config = {}): void {
  const provider = providerParameter(ctx)
  const maxCount = config.maxCount !== undefined ? Math.min(50, Math.max(1, Math.floor(config.maxCount))) : 50

  ctx.effect(() => ctx.tools.register({
    name: 'web_search',
    description: 'Search the web for candidate sources. Use web_fetch when snippets do not contain the complete answer or primary-page verification is needed. auto prefers providers with better recent results; switch provider when results are missing or irrelevant.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query, ideally a short phrase with the key terms.',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: DEFAULT_COUNT,
          description: `Number of results to return (default ${DEFAULT_COUNT}).`,
        },
        provider,
        category: {
          type: 'string',
          enum: ['auto', ...CATEGORIES],
          description: 'Optional query category for provider statistics. auto uses a keyword heuristic.',
        },
        strategy: {
          type: 'string',
          enum: ['auto', 'cascade', 'parallel'],
          description: 'auto uses the configured strategy. cascade stops at the first good provider; parallel calls every provider, merges and deduplicates by URL.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      const args = asObject(rawArgs)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query.length === 0) throw new Error('query is required')
      if (query.length > 128) throw new Error('query must contain at most 128 characters')

      const requested = args.count === undefined ? DEFAULT_COUNT : args.count
      if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1 || requested > 50) {
        throw new Error('count must be an integer between 1 and 50')
      }
      const explicitProvider = readProvider(ctx, args.provider)
      const category = readCategory(args.category)
      const strategy = readStrategy(args.strategy)
      const result = await ctx.webSearch.searchDetailed({
        query,
        count: Math.min(requested, maxCount),
        ...(explicitProvider === undefined ? {} : { provider: explicitProvider }),
        ...(category === undefined ? {} : { category }),
        ...(strategy === undefined ? {} : { strategy }),
        ...(signal === undefined ? {} : { signal }),
      })
      const merged = result.contributions === undefined
        ? ''
        : `\n\n[merged: ${result.contributions.map((item) => `${item.provider} ${item.count}`).join(' · ')}]`
      return formatResults(result.results) + merged + statsHint(ctx, result.category)
    },
  }), 'tool:web_search')
}
