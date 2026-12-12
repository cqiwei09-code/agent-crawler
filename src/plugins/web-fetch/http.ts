import { Readability } from '@mozilla/readability'
import type { Context } from '@deepseek-ai/cordis'
import { parseHTML } from 'linkedom'
import { FetchError, parseFetchUrl } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult, PaginationLinks } from './types.ts'

/** Hard cap on downloaded HTML/text bytes. */
const MAX_BYTES = 2 * 1024 * 1024

/** Hard cap on downloaded PDF bytes before text extraction. */
const MAX_PDF_BYTES = 10 * 1024 * 1024

/** Maximum pages extracted from one PDF to bound latency and memory. */
const MAX_PDF_PAGES = 30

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

/** Collapse whitespace in a string. */
function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Normalize multi-line plain text by trimming line noise and collapsing blank lines. */
function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Extract publication date from common meta tags or JSON-LD when present. */
function extractPublishedDate(html: string): string | undefined {
  const meta = /<meta\b[^>]*(?:property|name)=["'](?:article:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?)["'][^>]*content=["']([^"']+)["']/i.exec(html)
    ?? /<meta\b[^>]*content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:article:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?)["']/i.exec(html)
  if (meta?.[1]) return compact(decodeEntities(meta[1]))
  const jsonLd = /"datePublished"\s*:\s*"([^"]+)"/i.exec(html)
  return jsonLd?.[1] ? compact(jsonLd[1]) : undefined
}

/** Convert HTML to a title plus collapsed plain text (fallback for lists/short pages). */
function htmlToText(html: string): { title: string; text: string; published: string | undefined } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = compact(decodeEntities(titleMatch?.[1] ?? ''))
  const published = extractPublishedDate(html)

  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')

  const toPlain = (fragment: string): string => normalizeText(decodeEntities(
    fragment
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|section|article|li|ul|ol|h[1-6]|tr|pre|blockquote|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  ))

  const withoutChrome = withoutNoise.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  const stripped = toPlain(withoutChrome)
  const text = stripped.length >= 150 ? stripped : toPlain(withoutNoise)
  const withMeta = published !== undefined && !text.includes(published)
    ? `Published: ${published}\n\n${text}`
    : text
  return { title, text: withMeta, published }
}

/**
 * Extract readable article content from HTML via Mozilla Readability + linkedom.
 *
 * Strips navigation bars, sidebars, ads and footers on article pages while
 * falling back to full plain-text extraction on short pages, non-article
 * portals, or paginated directory lists where Readability would drop items.
 */
export function extractHtmlContent(
  html: string,
  hasPagination = false,
): { title: string; text: string } {
  const raw = htmlToText(html)
  // Only run Readability on long, non-paginated, non-tabular pages so structured
  // tables (earnings, resolutions) and infoboxes (UNESCO) are never stripped.
  if (hasPagination || raw.text.length < 4_000 || /<table\b/i.test(html)) {
    return { title: raw.title, text: raw.text }
  }

  try {
    const { document } = parseHTML(html)
    const article = new Readability(document).parse()
    const body = article?.textContent ? normalizeText(article.textContent) : ''
    if (body.length < 200 || body.length < raw.text.length * 0.25) {
      return { title: raw.title, text: raw.text }
    }

    const title = article?.title ? compact(article.title) : raw.title
    const metaLines: string[] = []
    if (article?.byline) {
      const author = compact(article.byline)
      if (author.length > 0 && !body.includes(author)) metaLines.push(`Author: ${author}`)
    }
    const published = raw.published
    if (published !== undefined && !body.includes(published)) {
      metaLines.push(`Published: ${published}`)
    }
    const text = metaLines.length > 0 ? `${metaLines.join('\n')}\n\n${body}` : body
    return { title, text }
  } catch {
    return { title: raw.title, text: raw.text }
  }
}

/** Extract readable text from a PDF buffer using `unpdf` (loaded lazily on PDF requests). */
export async function extractPdfContent(
  data: Uint8Array,
): Promise<{ title: string; content: string }> {
  const { extractText, getDocumentProxy, getMeta } = await import('unpdf')
  const pdf = await getDocumentProxy(data)
  try {
    const totalPages = pdf.numPages
    const pageLimit = Math.min(totalPages, MAX_PDF_PAGES)
    const pages = Array.from({ length: pageLimit }, (_, index) => index + 1)

    const [{ text }, meta] = await Promise.all([
      extractText(pdf, { pages, mergePages: false }),
      getMeta(pdf).catch(() => undefined),
    ])

    const rawTitle = (meta?.info as Record<string, unknown> | undefined)?.['Title']
    const title = typeof rawTitle === 'string' ? compact(rawTitle) : ''

    const sections = text
      .map((pageText, index) => {
        const cleaned = normalizeText(pageText)
        return cleaned.length > 0 ? `[Page ${index + 1}]\n${cleaned}` : ''
      })
      .filter((section) => section.length > 0)

    if (sections.length === 0) {
      throw new FetchError('PDF contains no extractable text (likely scanned images)', undefined, false)
    }

    if (totalPages > pageLimit) {
      sections.push(`[PDF truncated: showing first ${pageLimit} of ${totalPages} pages]`)
    }
    return { title, content: sections.join('\n\n') }
  } finally {
    await pdf.cleanup().catch(() => {})
  }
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

/** Read response bytes up to `maxBytes`. */
async function readLimitedBytes(
  response: Response,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (!response.body) return { buffer: Buffer.alloc(0), truncated: false }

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

  return { buffer: Buffer.concat(chunks), truncated }
}

/** Read a response body as UTF-8 text while enforcing a byte cap. */
async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const { buffer, truncated } = await readLimitedBytes(response, maxBytes)
  const text = new TextDecoder().decode(buffer)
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

/** Direct HTTP backend: fetch HTML (with Readability article extraction), plain text, or PDF. */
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
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,application/pdf;q=0.8,*/*;q=0.5',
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
    const finalUrl = response.url || url.toString()
    const isPdf = contentType.includes('application/pdf') || /\.pdf(?:[?#]|$)/i.test(finalUrl)
    if (isPdf) {
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (declared > MAX_PDF_BYTES) {
        throw new FetchError(`PDF exceeds ${MAX_PDF_BYTES} byte limit (${declared} bytes)`, response.status, false)
      }
      const { buffer, truncated } = await readLimitedBytes(response, MAX_PDF_BYTES)
      if (truncated) {
        throw new FetchError(`PDF exceeds ${MAX_PDF_BYTES} byte limit`, response.status, false)
      }
      const extracted = await extractPdfContent(new Uint8Array(buffer))
      return { url: finalUrl, title: extracted.title, content: extracted.content }
    }

    const isHtml = contentType.includes('html')
    const isText = !contentType || /text\/|json|xml|javascript/.test(contentType)
    if (!isHtml && !isText) {
      throw new FetchError(`unsupported content type: ${contentType || '(unknown)'}`, response.status, false)
    }

    const body = await readLimited(response, MAX_BYTES)
    if (!isHtml) {
      return { url: finalUrl, title: '', content: body }
    }

    const pagination = extractPagination(body, finalUrl)
    const { title, text } = extractHtmlContent(body, pagination !== undefined)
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
