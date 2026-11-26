/** Normalized search request accepted by a web search backend. */
export interface SearchRequest {
  query: string
  count?: number
  /** Explicit registered provider; `ctx.webSearch` bypasses its fallback pair. */
  provider?: string
  signal?: AbortSignal
}

/** Provider-neutral search result returned to the web_search tool. */
export interface SearchResult {
  title: string
  url: string
  snippet: string
  summary: string
  siteName?: string
  date?: string
  authority?: number
}

/** One search provider implementation. */
export interface SearchBackend {
  readonly name: string
  search(request: SearchRequest): Promise<SearchResult[]>
}

/** Search failure with enough information for an optional fallback backend. */
export class SearchError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'SearchError'
  }
}

/** Whether a failure should try the configured fallback backend. */
export function isRetryableSearchError(error: unknown): boolean {
  return error instanceof SearchError && error.retryable
}
