import type { Context } from '@deepseek-ai/cordis'
import { FetchError, parseFetchUrl } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult, PaginationLinks } from './types.ts'

/** Hard cap on downloaded bytes. */
const MAX_BYTES = 2 * 1024 * 1024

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

/** Extract publication date from common meta tags or JSON-LD when present. */
function extractPublishedDate(html: string): string | undefined {
  const meta = /<meta\b[^>]*(?:property|name)=["'](?:article:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?)["'][^>]*content=["']([^"']+)["']/i.exec(html)
    ?? /<meta\b[^>]*content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:article:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?)["']/i.exec(html)
  if (meta?.[1]) return compact(decodeEntities(meta[1]))
  const jsonLd = /"datePublished"\s*:\s*"([^"]+)"/i.exec(html)
  return jsonLd?.[1] ? compact(jsonLd[1]) : undefined
}

/** Convert HTML to a title plus collapsed plain text. */
function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = compact(decodeEntities(titleMatch?.[1] ?? ''))
  const published = extractPublishedDate(html)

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

  const withMeta = published !== undefined && !text.includes(published)
    ? `Published: ${published}\n\n${text}`
    : text
  return { title, text: withMeta }
}

/** Collapse whitespace in a string. */
function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

const HREF_PATTERN = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const REL_PATTERN = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const CLASS_PATTERN = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const NEXT_TEXT_PATTERN = /^(下一页|下页|next( page)?|›|»)$/
const LAST_TEXT_PATTERN = /^(末页|尾页|last( page)?|»»)$/

/** Read the first quoted or bare attribute value matched by a pattern. */
function readAttribute(pattern: RegExp, attributes: string): string {
  const match = pattern.exec(attributes)
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
}

/** Resolve a relative pagination link and reject non-http(s) targets. */
function resolvePaginationLink(href: string, baseURL: string): string | undefined {
  try {
    const resolved = new URL(decodeEntities(href), baseURL)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined
    return resolved.toString()
  } catch {
    return undefined
  }
}

/** Classify a pagination link from its rel, class, or visible text. */
function paginationKind(text: string, rel: string, className: string): 'next' | 'last' | undefined {
  const relTokens = rel.toLowerCase().split(/\s+/)
  const classTokens = className.toLowerCase().split(/\s+/)
  if (relTokens.includes('next') || classTokens.includes('next') || NEXT_TEXT_PATTERN.test(text)) {
    return 'next'
  }
  if (relTokens.includes('last') || classTokens.includes('last') || LAST_TEXT_PATTERN.test(text)) {
    return 'last'
  }
  return undefined
}

// shortcut: 只识别 rel/class 和常见中英文分页文本，站点自定义分页需要扩展规则。
/** Extract next/last pagination links from raw HTML. */
function extractPagination(html: string, baseURL: string): PaginationLinks | undefined {
  const links: PaginationLinks = {}

  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  let anchor: RegExpExecArray | null
  while ((anchor = anchors.exec(html)) !== null) {
    const attributes = anchor[1] ?? ''
    const href = readAttribute(HREF_PATTERN, attributes)
    if (!href) continue

    const text = compact(decodeEntities((anchor[2] ?? '').replace(/<[^>]*>/g, ' '))).toLowerCase()
    const kind = paginationKind(
      text,
      readAttribute(REL_PATTERN, attributes),
      readAttribute(CLASS_PATTERN, attributes),
    )
    if (kind === undefined) continue

    const resolved = resolvePaginationLink(href, baseURL)
    if (resolved !== undefined && links[kind] === undefined) links[kind] = resolved
  }

  const linkTags = /<link\b([^>]*)\/?>/gi
  let linkTag: RegExpExecArray | null
  while ((linkTag = linkTags.exec(html)) !== null) {
    const attributes = linkTag[1] ?? ''
    const href = readAttribute(HREF_PATTERN, attributes)
    if (!href) continue

    const kind = paginationKind('', readAttribute(REL_PATTERN, attributes), '')
    if (kind === undefined) continue

    const resolved = resolvePaginationLink(href, baseURL)
    if (resolved !== undefined && links[kind] === undefined) links[kind] = resolved
  }

  return links.next === undefined && links.last === undefined ? undefined : links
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

/** Whether an HTTP status is worth retrying with another backend. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/** Direct HTTP backend: fetch one page and turn HTML into plain text. */
export class HttpFetchBackend implements FetchBackend {
  readonly name = 'http'

  async fetch(request: FetchRequest): Promise<FetchResult> {
    const url = parseFetchUrl(request.url)

    const timeout = AbortSignal.timeout(12_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        redirect: 'follow',
        headers: {
          'user-agent': 'AgentCrawler/0.1',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        throw new FetchError(`fetch aborted or timed out: ${url.toString()}`, undefined, true)
      }
      throw new FetchError(`fetch failed: ${(error as Error).message}`, undefined, true)
    }

    if (!response.ok) {
      const errorBody = await readLimited(response, 64 * 1024)
      throw new FetchError(describeHttpFailure(response, errorBody), response.status, isRetryableStatus(response.status))
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const isHtml = contentType.includes('html')
    const isText = !contentType || /text\/|json|xml|javascript/.test(contentType)
    if (!isHtml && !isText) {
      throw new FetchError(`unsupported content type: ${contentType || '(unknown)'}`, response.status, false)
    }

    const body = await readLimited(response, MAX_BYTES)
    const finalUrl = response.url || url.toString()
    if (!isHtml) {
      return { url: finalUrl, title: '', content: body }
    }

    const { title, text } = htmlToText(body)
    const pagination = extractPagination(body, finalUrl)
    return {
      url: finalUrl,
      title,
      content: text,
      ...(pagination === undefined ? {} : { pagination }),
    }
  }
}

/** Cordis plugin name used by preset diagnostics. */
export const name = 'web-fetch-http'

/** This provider registers into the fetch capability seam. */
export const inject = ['webFetch']

/** Register the direct HTTP fetch provider. */
export function apply(ctx: Context): void {
  const backend = new HttpFetchBackend()
  ctx.effect(() => ctx.webFetch.register(backend), 'webfetch:http')
}
