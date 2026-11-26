/** Normalized fetch request accepted by a web fetch backend. */
export interface FetchRequest {
  url: string
  signal?: AbortSignal
}

/** Provider-neutral page content returned to the web_fetch tool. */
export interface FetchResult {
  /** Final URL after redirects when the backend knows it. */
  url: string
  title: string
  content: string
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
