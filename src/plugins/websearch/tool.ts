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
        ? `${summary.slice(0, SUMMARY_LIMIT)} [summary truncated]`
        : summary
      lines.push(`   Summary: ${clipped}`)
    }
    return lines.join('\n')
  }).join('\n\n')
}

/** Register the model-facing `web_search` tool. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register({
    name: 'web_search',
    description: 'Search the web for candidate sources. Results are leads; use web_fetch to read and verify pages.',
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
      const results = await ctx.webSearch.search({
        query,
        count: requested,
        ...(signal === undefined ? {} : { signal }),
      })
      return formatResults(results)
    },
  }), 'tool:web_search')
}
