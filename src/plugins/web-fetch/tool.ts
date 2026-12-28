import type { Context } from '@deepseek-ai/cordis'
import { isBlockedOrErrorShell } from '../../core/support/web-shell.ts'
import type { FetchResult } from './types.ts'

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-web-fetch'

/** The tool needs the registry and the fetch capability seam. */
export const inject = ['tools', 'webFetch']

/** Configuration accepted by the web-fetch tool plugin. */
export interface Config {
  /**
   * Hosts this tool must refuse before dialing (exact match, or a dot-suffix
   * match for `example.com` -> `www.example.com`). Empty means no restriction.
   */
  blockedHosts?: string[]
  /** Silent upper cap on `max_chars` for `web_fetch` (defaults to 20000). */
  maxCharsCap?: number
  /** Silent upper cap on `max_chars` per page for `web_fetch_many` (defaults to 20000). */
  batchMaxCharsCap?: number
  /** When true, refuse fetching search-engine result pages and direct the model to web_search. */
  blockSearchEngines?: boolean
}

const MIN_MAX_CHARS = 500
const MAX_MAX_CHARS = 20_000
const SINGLE_DEFAULT_MAX_CHARS = 2800
const BATCH_DEFAULT_MAX_CHARS = 2500
const MAX_BATCH_URLS = 10

/** Pages fetched at once by `web_fetch_many`. */
const BATCH_CONCURRENCY = 3

/** Cap on cached raw pages per tool instance to keep memory bounded. */
const PAGE_CACHE_LIMIT = 60

/**
 * Map items with a bounded number of concurrent workers.
 *
 * Results keep input order; one failing item does not stop the others.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const run = async (): Promise<void> => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Whether `host` matches one blocked pattern (exact or dot-suffix). */
function isBlockedHost(host: string, blocked: readonly string[]): boolean {
  const name = host.toLowerCase()
  return blocked.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/^\*\./, '')
    if (pattern === '') return false
    return name === pattern || name.endsWith(`.${pattern}`)
  })
}

/** Whether a URL is a search-engine SERP page that should be queried via web_search instead. */
function isSearchEngineResultUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  const p = url.pathname.toLowerCase()
  if ((host === 'baidu.com' || host.endsWith('.baidu.com')) && (p === '/s' || p.startsWith('/s/'))) return true
  if ((host === 'bing.com' || host.endsWith('.bing.com')) && p.startsWith('/search')) return true
  if ((host === 'google.com' || host.endsWith('.google.com')) && p.startsWith('/search')) return true
  if ((host === 'sogou.com' || host.endsWith('.sogou.com')) && p.startsWith('/web')) return true
  if ((host === 'douyin.com' || host.endsWith('.douyin.com')) && p.startsWith('/search')) return true
  return false
}

/** Validate and normalize one absolute http(s) URL. */
function normalizeUrl(
  value: unknown,
  blockedHosts: readonly string[] = [],
  blockSearchEngines = false,
): URL {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('url is required')
  }

  const raw = value.trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`invalid URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported URL protocol: ${url.protocol}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('url must not contain credentials')
  }
  if (blockedHosts.length > 0 && isBlockedHost(url.hostname, blockedHosts)) {
    throw new Error(
      `host is not reachable from this environment: ${url.hostname} — `
      + 'use a different source instead of retrying it',
    )
  }
  if (blockSearchEngines && isSearchEngineResultUrl(url)) {
    throw new Error(
      `refusing to fetch search-engine result page (${url.hostname}${url.pathname}); use web_search instead`,
    )
  }
  return url
}

/** Clamp the model-provided output limit to the supported range. */
function readMaxChars(value: unknown, fallback: number): number {
  const requested = typeof value === 'number' ? Math.floor(value) : fallback
  return Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, requested))
}

/** Resolve an explicit provider, or `undefined` for the configured fallback pair. */
function readProvider(ctx: Context, value: unknown): string | undefined {
  if (value === undefined || value === 'auto') return undefined
  if (typeof value !== 'string') throw new Error('provider must be a string')
  if (!ctx.webFetch.list().includes(value)) throw new Error(`unknown fetch provider: ${value}`)
  return value
}

/** Build the provider parameter from the currently registered providers. */
function providerParameter(ctx: Context): Record<string, unknown> {
  // shortcut: provider 列表在工具注册时快照；运行中新增 provider 需要重新挂载工具。
  const providers = ctx.webFetch.list()
  return {
    type: 'string',
    enum: ['auto', ...providers],
    description: providers.length === 0
      ? 'No provider registered.'
      : `auto (default) or ${providers.join('/')}.`,
  }
}

/** Slice text without leaving half of a UTF-16 surrogate pair. */
function safeSlice(text: string, end: number): string {
  if (end <= 0) return ''
  if (end >= text.length) return text
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/**
 * Strip inline base64 image payloads, Firecrawl base64 placeholders, and
 * repeated blank-alt UI icons (e.g. 20x app-download badges) that otherwise
 * consume the entire character budget before the real content starts.
 * Unique content images stay intact so `read_image` can still inspect them.
 */
function cleanContent(content: string): string {
  const stripped = content
    .replace(/!\[[^\]]*\]\(data:image\/[^)\s]+\)/gi, '')
    .replace(/!\[[^\]]*\]\(<Base64-Image-Removed>\)/gi, '')

  const blankImgCounts = new Map<string, number>()
  for (const match of stripped.matchAll(/!\[\]\(([^)\s]+)\)/g)) {
    const url = match[1] ?? ''
    if (url !== '') blankImgCounts.set(url, (blankImgCounts.get(url) ?? 0) + 1)
  }

  const deduped = blankImgCounts.size === 0
    ? stripped
    : stripped.replace(/!\[\]\(([^)\s]+)\)/g, (full, url: string) =>
        (blankImgCounts.get(url) ?? 0) >= 2 ? '' : full,
      )

  // Decode escaped Unicode sequences (e.g. \u5185 from JSON APIs) into UTF-8
  // so CJK API responses do not inflate token count by 3x.
  const unicodeHits = deduped.match(/\\u[0-9a-fA-F]{4}/g)
  const decoded = unicodeHits !== null && unicodeHits.length >= 6
    ? deduped.replace(/\\u([0-9a-fA-F]{4})/g, (full, hex: string) => {
        const code = Number.parseInt(hex, 16)
        // Skip control chars, surrogates, and JSON syntax chars (" and \).
        if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
          return full
        }
        return String.fromCharCode(code)
      })
    : deduped

  // Strip Markdown navigation/citation noise that inflates encyclopedia & directory pages
  // by 40-65% without carrying factual content:
  // - [edit](...) / [编辑](...) section links
  // - Footnote reference markers [[1]](...) and [1](#cite_note...)
  // - Same-page anchor links [text](#anchor) -> text
  // - Inside Markdown table rows (|...|), unwrap encyclopedia internal links
  //   (wikipedia.org/wiki/, baike.baidu.com/item/, fandom.com/wiki/) to plain text
  //   while leaving non-table article/index links untouched.
  // Balanced 1-level parenthesized URL matcher (handles Wikipedia URLs like /wiki/Mercury_(planet)).
  const denoised = decoded
    .replace(/(?<!\!)\[(?:edit|编辑)\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+"[^"]*")?\)/gi, '')
    .replace(/(?<!\!)\[\\?\[(?:\d{1,4}|[a-z]{1,2}\s?\d{0,3}|note\s?\d+|citation needed|注\s?\d+)\\?\]\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+"[^"]*")?\)/gi, '')
    .replace(/(?<!\!)\[[^\]]{1,12}\]\(#(?:cite_|fn|ref)[^)\s]+\)/gi, '')
    .replace(/(?<!\!)\[([^\]]+)\]\(#(?!\/)[^)\s]+\)/g, '$1')
    .split('\n')
    .map((line) => {
      if (!/^\s*\|.+\|\s*$/.test(line)) return line
      return line.replace(/(?<!\!)\[([^\]]+)\]\(((?:https?:\/\/)(?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (full, text: string, url: string) => (
        /(?:wikipedia\.org\/wiki\/|baike\.baidu\.com\/item\/|fandom\.com\/wiki\/)/i.test(url)
          ? text
          : full
      ))
    })
    .join('\n')

  return denoised
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Extract focused snippets around lines matching any keyword in `focus`.
 *
 * Keeps a short intro (up to 500 chars) plus surrounding context windows
 * (2 lines before through 3 lines after each hit) so long pages return only
 * the relevant evidence instead of menus and footers.
 */
const FOCUS_STOPWORDS = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'or', 'and', 'is', 'as'])

export function focusContent(content: string, focus: string): { text: string; matches: number } {
  const rawTerms = focus
    .toLowerCase()
    .split(/[\s,|/]+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
  if (rawTerms.length === 0) return { text: content, matches: 0 }
  const filtered = rawTerms.filter((term) => term.length >= 2 && !FOCUS_STOPWORDS.has(term))
  const terms = filtered.length > 0 ? filtered : rawTerms

  const lines = content.split('\n')
  const picked = new Set<number>()
  let matches = 0

  for (let index = 0; index < lines.length; index++) {
    const lower = (lines[index] ?? '').toLowerCase()
    if (!terms.some((term) => lower.includes(term))) continue
    matches++
    const from = Math.max(0, index - 2)
    const to = Math.min(lines.length - 1, index + 3)
    for (let cursor = from; cursor <= to; cursor++) picked.add(cursor)
  }

  if (matches === 0) {
    return { text: `[focus "${focus}" matched 0 lines; showing page start]\n${content}`, matches: 0 }
  }

  const ordered = [...picked].sort((a, b) => a - b)
  const windows: string[] = []
  let prev = -2
  for (const idx of ordered) {
    if (idx > prev + 1 && windows.length > 0) windows.push('...')
    const line = lines[idx]?.trim() ?? ''
    if (line.length === 0) {
      prev = idx
      continue
    }
    if (line.length > 2_000) {
      // Single-line JSON/minified HTML: extract character windows around hits instead of dumping from char 0.
      const lower = line.toLowerCase()
      const hitPositions: number[] = []
      for (const term of terms) {
        let pos = lower.indexOf(term)
        while (pos !== -1 && hitPositions.length < 8) {
          hitPositions.push(pos)
          pos = lower.indexOf(term, pos + term.length + 300)
        }
      }
      hitPositions.sort((a, b) => a - b)
      for (const pos of hitPositions) {
        const start = Math.max(0, pos - 250)
        const end = Math.min(line.length, pos + 450)
        windows.push(`...${line.slice(start, end)}...`)
      }
    } else {
      windows.push(line)
    }
    prev = idx
  }
  const intro = (ordered[0] ?? 0) <= 2 ? '' : `${safeSlice(content, 500)}\n\n`
  return {
    text: `${intro}[focused excerpts (${matches} hit(s) for "${focus}")]\n${windows.join('\n')}`,
    matches,
  }
}

/** Extract up to 6 unique http(s) Markdown image URLs from omitted page tail. */
function omittedImageHint(tail: string): string {
  const urls: string[] = []
  const seen = new Set<string>()
  for (const match of tail.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi)) {
    const url = match[1]
    if (url && !seen.has(url)) {
      seen.add(url)
      urls.push(url)
      if (urls.length >= 6) break
    }
  }
  return urls.length > 0 ? `\n[omitted images: ${urls.join(' , ')}]` : ''
}

/** Slice a UTF-16-safe window starting at `offset` with length up to `maxChars`. */
function safeSliceWindow(text: string, offset: number, maxChars: number): { slice: string; start: number; end: number } {
  let start = Math.max(0, Math.min(text.length, Math.floor(offset)))
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start--
  }
  const remaining = text.slice(start)
  const slice = safeSlice(remaining, maxChars)
  return { slice, start, end: start + slice.length }
}

/** Truncate page text (with optional continuation offset) and make the cut visible to the model. */
function clip(content: string, maxChars: number, offset = 0): string {
  if (offset <= 0 && content.length <= maxChars) return content
  if (offset >= content.length) {
    return `[offset ${offset} exceeds page length (${content.length} chars)]`
  }
  const { slice, start, end } = safeSliceWindow(content, offset, maxChars)
  const prefix = start > 0 ? `[continued from char ${start}/${content.length}]\n` : ''
  if (end >= content.length) return `${prefix}${slice}`
  const hint = omittedImageHint(content.slice(end))
  return `${prefix}${slice}\n[text truncated at ${maxChars} chars] [total ${content.length} chars; pass offset=${end} to continue]${hint}`
}

/** Format one fetch result for the model. */
function formatFetchResult(
  result: FetchResult,
  requestedUrl: string,
  maxChars: number,
  focus = '',
  offset = 0,
): string {
  const header = [
    `URL: ${result.url || requestedUrl}`,
    `Title: ${result.title || '(untitled)'}`,
  ]
  if (result.pagination?.next !== undefined) header.push(`Next page: ${result.pagination.next}`)
  if (result.pagination?.last !== undefined) header.push(`Last page: ${result.pagination.last}`)
  const cleaned = cleanContent(result.content)
  const body = focus !== '' ? focusContent(cleaned, focus).text : cleaned
  return `${header.join('\n')}\n\n${clip(body, maxChars, offset)}`
}

/**
 * Keep lines containing a plain-text phrase plus the preceding line.
 *
 * The preceding line is usually the title or label attached to a repeated
 * field, so a single filter can count matches without returning whole pages.
 */
/**
 * Strip identical boilerplate lines (nav menus, headers, footers) that repeat
 * across at least 60% (and >= 3) of pages fetched in one `web_fetch_many` batch.
 * Unique lines (list items, dates, page numbers) are always preserved.
 */
export function stripBatchBoilerplate(pages: readonly string[]): string[] {
  if (pages.length < 3) return [...pages]
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6))
  const counts = new Map<string, number>()
  for (const page of pages) {
    const unique = new Set<string>()
    for (const raw of page.split('\n')) {
      const line = raw.trim()
      if (line.length > 0) unique.add(line)
    }
    for (const line of unique) {
      counts.set(line, (counts.get(line) ?? 0) + 1)
    }
  }
  const shared = new Set<string>()
  for (const [line, count] of counts) {
    // Preserve Markdown table headers/separators, headings, and short value lines.
    if (line.length < 15 || /^\|.*\|$/.test(line) || /^#{1,6}\s/.test(line)) continue
    if (count >= threshold) shared.add(line)
  }
  if (shared.size === 0) return [...pages]
  return pages.map((page) => {
    const kept = page
      .split('\n')
      .filter((raw) => !shared.has(raw.trim()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return kept.length >= 80 ? kept : page
  })
}

function filterLines(content: string, needle: string): { text: string; matches: number } {
  const target = needle.toLowerCase()
  const lines = content.split('\n')
  const selected: string[] = []
  let matches = 0

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim() ?? ''
    if (!line.toLowerCase().includes(target)) continue

    matches++
    const previous = index > 0 ? lines[index - 1]?.trim() ?? '' : ''
    if (previous !== '' && selected[selected.length - 1] !== previous) selected.push(previous)
    if (selected[selected.length - 1] !== line) selected.push(line)
  }

  return { text: selected.join('\n'), matches }
}

/** Register the model-facing fetch tools. */
export function apply(ctx: Context, config: Config = {}): void {
  const provider = providerParameter(ctx)
  const blockedHosts = config.blockedHosts ?? []
  const blockSearchEngines = config.blockSearchEngines === true
  const singleCap = config.maxCharsCap !== undefined ? Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.floor(config.maxCharsCap))) : MAX_MAX_CHARS
  const batchCap = config.batchMaxCharsCap !== undefined ? Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.floor(config.batchMaxCharsCap))) : MAX_MAX_CHARS
  const pageCache = new Map<string, FetchResult>()
  const inFlight = new Map<string, Promise<FetchResult>>()

  const cacheKeyOf = (rawUrl: string, explicitProvider: string | undefined): string => {
    try {
      const u = new URL(rawUrl)
      u.hash = ''
      return `${explicitProvider ?? 'auto'}\0${u.toString()}`
    } catch {
      return `${explicitProvider ?? 'auto'}\0${rawUrl}`
    }
  }

  const raceWithSignal = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason ?? new Error('aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (val) => { signal.removeEventListener('abort', onAbort); resolve(val) },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
      )
    })
  }

  const fetchCached = async (
    url: string,
    explicitProvider: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<FetchResult> => {
    const key = cacheKeyOf(url, explicitProvider)
    const hit = pageCache.get(key)
    if (hit !== undefined) {
      // Refresh LRU position so actively paginated pages are not evicted.
      pageCache.delete(key)
      pageCache.set(key, hit)
      return hit
    }
    const pending = inFlight.get(key)
    if (pending !== undefined) return raceWithSignal(pending, signal)
    // Detach shared fetch from a single subagent's abort signal (capped at 30s) so
    // one caller timing out cannot abort a sibling waiting on the same URL.
    const sharedSignal = AbortSignal.timeout(30_000)
    const promise = ctx.webFetch.fetch({
      url,
      ...(explicitProvider === undefined ? {} : { provider: explicitProvider }),
      signal: sharedSignal,
    }).then((result) => {
      if (!isBlockedOrErrorShell(result.content)) {
        if (pageCache.size >= PAGE_CACHE_LIMIT) {
          const oldest = pageCache.keys().next().value
          if (oldest !== undefined) pageCache.delete(oldest)
        }
        pageCache.set(key, result)
      }
      return result
    }).finally(() => {
      inFlight.delete(key)
    })
    inFlight.set(key, promise)
    return raceWithSignal(promise, signal)
  }

  ctx.effect(() => ctx.tools.register({
    name: 'web_fetch',
    description: 'Fetch one web page as readable text (with final URL, title, pagination). Use focus on long pages.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL.' },
        max_chars: {
          type: 'integer',
          minimum: MIN_MAX_CHARS,
          maximum: MAX_MAX_CHARS,
          description: `Max chars (default ${SINGLE_DEFAULT_MAX_CHARS}).`,
        },
        focus: { type: 'string', description: 'Keywords to extract matching excerpts on long pages.' },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Start char offset for continuing a truncated page from cache (default 0).',
        },
        provider,
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      const args = asObject(rawArgs)
      const url = normalizeUrl(args.url, blockedHosts, blockSearchEngines)
      const explicitProvider = readProvider(ctx, args.provider)
      const maxChars = Math.min(readMaxChars(args.max_chars, SINGLE_DEFAULT_MAX_CHARS), singleCap)
      if (args.focus !== undefined && typeof args.focus !== 'string') {
        throw new Error('focus must be a string')
      }
      const focus = typeof args.focus === 'string' ? args.focus.trim() : ''
      if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isFinite(args.offset) || args.offset < 0)) {
        throw new Error('offset must be a non-negative integer')
      }
      const offset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0

      const result = await fetchCached(url.toString(), explicitProvider, signal)

      return formatFetchResult(result, url.toString(), maxChars, focus, offset)
    },
  }), 'tool:web_fetch')

  ctx.effect(() => ctx.tools.register({
    name: 'web_fetch_many',
    description: 'Fetch up to 10 pages concurrently (paginated lists or candidates). Optional filter returns matching lines + preceding line with counts.',
    parameters: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_BATCH_URLS,
          description: 'Absolute http(s) URLs.',
        },
        max_chars: {
          type: 'integer',
          minimum: MIN_MAX_CHARS,
          maximum: MAX_MAX_CHARS,
          description: `Max chars per page (default ${BATCH_DEFAULT_MAX_CHARS}).`,
        },
        filter: { type: 'string', description: 'Case-insensitive line filter (+ preceding line).' },
        provider,
      },
      required: ['urls'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      const args = asObject(rawArgs)
      const rawUrls = args.urls
      if (!Array.isArray(rawUrls) || rawUrls.length === 0) {
        throw new Error('urls must be a non-empty array')
      }
      if (rawUrls.length > MAX_BATCH_URLS) {
        throw new Error(`urls must contain at most ${MAX_BATCH_URLS} entries`)
      }
      if (args.filter !== undefined && typeof args.filter !== 'string') {
        throw new Error('filter must be a string')
      }

      const filter = typeof args.filter === 'string' ? args.filter.trim() : ''
      const explicitProvider = readProvider(ctx, args.provider)
      const maxChars = Math.min(readMaxChars(args.max_chars, BATCH_DEFAULT_MAX_CHARS), batchCap)
      const sections: string[] = []
      let totalMatches = 0

      // Fetch a bounded number of pages at once. Ten sequential pages at
      // ~1s each is ten seconds of waiting; three at a time keeps the request
      // rate modest while cutting wall time roughly by the batch width.
      const fetched = await mapWithConcurrency(rawUrls, BATCH_CONCURRENCY, async (rawUrl) => {
        if (signal?.aborted) {
          return { ok: false as const, section: `URL: ${String(rawUrl)}\nERROR: skipped (time budget reached)` }
        }

        let url: URL
        try {
          url = normalizeUrl(rawUrl, blockedHosts, blockSearchEngines)
        } catch (error) {
          return { ok: false as const, section: `URL: ${String(rawUrl)}\nERROR: ${(error as Error).message}` }
        }

        const header = [`URL: ${url.toString()}`]
        try {
          const result = await fetchCached(url.toString(), explicitProvider, signal)

          header[0] = `URL: ${result.url || url.toString()}`
          header.push(`Title: ${result.title || '(untitled)'}`)
          if (result.pagination?.next !== undefined) header.push(`Next page: ${result.pagination.next}`)
          if (result.pagination?.last !== undefined) header.push(`Last page: ${result.pagination.last}`)

          return { ok: true as const, header, content: cleanContent(result.content) }
        } catch (error) {
          header.push(`ERROR: ${(error as Error).message}`)
          return { ok: false as const, section: header.join('\n') }
        }
      })

      const okIndices: number[] = []
      const okContents: string[] = []
      for (let i = 0; i < fetched.length; i++) {
        const item = fetched[i]!
        if (item.ok) {
          okIndices.push(i)
          okContents.push(item.content)
        }
      }
      const deduped = filter === '' ? stripBatchBoilerplate(okContents) : okContents
      const dedupedByIndex = new Map<number, string>()
      for (let i = 0; i < okIndices.length; i++) {
        dedupedByIndex.set(okIndices[i]!, deduped[i]!)
      }

      for (let i = 0; i < fetched.length; i++) {
        const item = fetched[i]!
        if (!item.ok) {
          sections.push(item.section)
          continue
        }
        let content = dedupedByIndex.get(i) ?? item.content
        if (filter !== '') {
          const filtered = filterLines(content, filter)
          totalMatches += filtered.matches
          item.header.push(`Matches: ${filtered.matches}`)
          content = filtered.text || '(no matching lines)'
        }
        item.header.push('', clip(content, maxChars))
        sections.push(item.header.join('\n'))
      }

      if (filter !== '') sections.push(`Total matches: ${totalMatches}`)
      return sections.join('\n\n---\n\n')
    },
  }), 'tool:web_fetch_many')
}
