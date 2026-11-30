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
const SUMMARY_LIMIT = 500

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

/** Register the model-facing `web_search` tool. */
export function apply(ctx: Context): void {
  const provider = providerParameter(ctx)

  ctx.effect(() => ctx.tools.register({
    name: 'web_search',
    description: 'Search the web for candidate sources. Results are leads; use web_fetch to read and verify pages. auto prefers providers with better recent results; switch provider when results are missing or irrelevant.',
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
          default: 10,
          description: 'Number of results to return (default 10).',
        },
        provider,
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      const args = asObject(rawArgs)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query.length === 0) throw new Error('query is required')
      if (query.length > 128) throw new Error('query must contain at most 128 characters')

      const requested = args.count === undefined ? 10 : args.count
      if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1 || requested > 50) {
        throw new Error('count must be an integer between 1 and 50')
      }
      const explicitProvider = readProvider(ctx, args.provider)
      const results = await ctx.webSearch.search({
        query,
        count: requested,
        ...(explicitProvider === undefined ? {} : { provider: explicitProvider }),
        ...(signal === undefined ? {} : { signal }),
      })
      return formatResults(results)
    },
  }), 'tool:web_search')
}
