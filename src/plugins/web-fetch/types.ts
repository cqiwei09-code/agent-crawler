/** Normalized fetch request accepted by a web fetch backend. */
export interface FetchRequest {
  url: string
  /** Explicit registered provider; `ctx.webFetch` bypasses its fallback pair. */
  provider?: string
  signal?: AbortSignal
}

/** Pagination links discovered by a backend that can read raw HTML. */
export interface PaginationLinks {
  next?: string
  last?: string
}

/** Provider-neutral page content returned to the fetch tools. */
export interface FetchResult {
  /** Final URL after redirects when the backend knows it. */
  url: string
  title: string
  content: string
  /** Optional pagination hints; text-only providers usually omit them. */
  pagination?: PaginationLinks
}

/** One fetch provider implementation. */
export interface FetchBackend {
  readonly name: string
  fetch(request: FetchRequest): Promise<FetchResult>
}

/** Fetch failure with enough information for an optional fallback backend. */
export class FetchError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'FetchError'
  }
}

/** Whether a failure should try the configured fallback backend. */
export function isRetryableFetchError(error: unknown): boolean {
  return error instanceof FetchError && error.retryable
}
