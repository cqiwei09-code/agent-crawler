import type { Context } from '@deepseek-ai/cordis'

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-web-fetch'

/** The tool needs the registry and the fetch capability seam. */
export const inject = ['tools', 'webFetch']

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Register the model-facing `web_fetch` tool. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register({
    name: 'web_fetch',
    description: 'Fetch one web page and return its readable text, with the final URL and title. Use on pages found by web_search.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Absolute http(s) URL to fetch.',
        },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 20000,
          description: 'Maximum characters of text to return (default 6000).',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      const args = asObject(rawArgs)
      const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
      if (!rawUrl) throw new Error('url is required')

      let url: URL
      try {
        url = new URL(rawUrl)
      } catch {
        throw new Error(`invalid URL: ${rawUrl}`)
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`unsupported URL protocol: ${url.protocol}`)
      }
      if (url.username !== '' || url.password !== '') {
        throw new Error('url must not contain credentials')
      }

      const requested = typeof args.max_chars === 'number' ? Math.floor(args.max_chars) : 6000
      const maxChars = Math.min(20_000, Math.max(500, requested))

      const result = await ctx.webFetch.fetch({
        url: url.toString(),
        ...(signal === undefined ? {} : { signal }),
      })

      const content = result.content.length > maxChars
        ? `${result.content.slice(0, maxChars)}\n[text truncated at ${maxChars} chars]`
        : result.content

      return `URL: ${result.url || url.toString()}\nTitle: ${result.title || '(untitled)'}\n\n${content}`
    },
  }), 'tool:web_fetch')
}
