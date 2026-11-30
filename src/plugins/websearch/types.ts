/** Normalized search request accepted by a web search backend. */
export interface SearchRequest {
  query: string
  count?: number
  /** Explicit registered provider; bypasses quality-based selection. */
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

/** Search failure with provider status and retryability. */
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
