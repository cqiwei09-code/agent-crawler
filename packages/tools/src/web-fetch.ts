import type { Context } from '@deepseek-ai/cordis'

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-web-fetch'

/** This tool needs the registry service. */
export const inject = ['tools']

/** Configuration accepted by the web-fetch plugin. */
export interface Config {
  /** Hard cap on downloaded bytes (default 2 MiB). */
  maxBytes?: number
}

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Decode a numeric HTML entity, falling back to the original text. */
function fromCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback
}

/** Decode the handful of entities that matter for readable text. */
function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  }
  return text
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => fromCodePoint(Number.parseInt(hex, 16), match))
    .replace(/&#(\d+);/g, (match, dec: string) => fromCodePoint(Number(dec), match))
    .replace(/&([a-z]+);/gi, (match, entity: string) => named[entity.toLowerCase()] ?? match)
}

/** Convert HTML to a title plus collapsed plain text. */
function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = compact(decodeEntities(titleMatch?.[1] ?? ''))

  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')

  const withBreaks = withoutNoise
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|ul|ol|h[1-6]|tr|pre|blockquote|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  const text = decodeEntities(withBreaks)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { title, text }
}

/** Collapse whitespace in a string. */
function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Read a response body while enforcing a byte cap. */
async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total = maxBytes
        truncated = true
        await reader.cancel()
        break
      }

      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }

  const text = new TextDecoder().decode(Buffer.concat(chunks))
  return truncated ? `${text}\n[content truncated at ${maxBytes} bytes]` : text
}

/** Challenge phrases worth naming instead of reporting a bare HTTP status. */
const CHALLENGE_PATTERN = /verifying your browser|checking your browser|just a moment|access denied|captcha|enable javascript/i

/** Build a diagnostic message for a non-2xx response. */
function describeHttpFailure(response: Response, body: string): string {
  const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
  const base = `HTTP ${status} for ${response.url}`
  const contentType = response.headers.get('content-type') ?? ''

  if (contentType.includes('html') || /<html/i.test(body)) {
    const { title } = htmlToText(body)
    const challenge = CHALLENGE_PATTERN.test(`${title} ${body.slice(0, 4_000)}`)
      ? ' (anti-bot/JavaScript challenge page, not the target content)'
      : ''
    return `${base}; page title: ${title || '(none)'}${challenge}`
  }

  const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 300)
  return snippet ? `${base}; body: ${snippet}` : base
}

/**
 * Web fetch tool plugin (`web_fetch`).
 *
 * Downloads one http(s) page, turns HTML into plain text, and returns a
 * bounded excerpt for the model.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const maxBytes = Math.min(5 * 1024 * 1024, Math.max(10_000, config.maxBytes ?? 2 * 1024 * 1024))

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

      const requested = typeof args.max_chars === 'number' ? Math.floor(args.max_chars) : 6000
      const maxChars = Math.min(20_000, Math.max(500, requested))
      const timeout = AbortSignal.timeout(20_000)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

      const response = await fetch(url, {
        redirect: 'follow',
        headers: {
          'user-agent': 'AgentCrawler/0.1',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
        signal: combined,
      })

      if (!response.ok) {
        const errorBody = await readLimited(response, 64 * 1024)
        throw new Error(describeHttpFailure(response, errorBody))
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const isHtml = contentType.includes('html')
      const isText = !contentType || /text\/|json|xml|javascript/.test(contentType)
      if (!isHtml && !isText) {
        throw new Error(`unsupported content type: ${contentType || '(unknown)'}`)
      }

      const body = await readLimited(response, maxBytes)
      const finalUrl = response.url || url.toString()

      if (!isHtml) {
        const text = body.slice(0, maxChars)
        return `URL: ${finalUrl}\nContent-Type: ${contentType || '(unknown)'}\n\n${text}`
      }

      const { title, text } = htmlToText(body)
      const excerpt = text.length > maxChars
        ? `${text.slice(0, maxChars)}\n[text truncated at ${maxChars} chars]`
        : text

      return `URL: ${finalUrl}\nTitle: ${title || '(untitled)'}\n\n${excerpt}`
    },
  }), 'tool:web_fetch')
}
