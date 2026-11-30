import { isRetryableFetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'

/**
 * Try backends in order; a retryable failure moves to the next one.
 *
 * Non-retryable failures (bad URL, missing page, bad credentials) stop the
 * chain immediately: switching backends would not fix the request.
 */
export class FallbackFetchBackend implements FetchBackend {
  readonly name = 'fallback'
  private readonly backends: readonly FetchBackend[]

  constructor(backends: readonly FetchBackend[]) {
    this.backends = backends
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    let lastError: unknown
    for (const [index, backend] of this.backends.entries()) {
      try {
        return await backend.fetch(request)
      } catch (error) {
        if (!isRetryableFetchError(error)) throw error
        lastError = error
        if (index === this.backends.length - 1) throw error
      }
    }
    if (lastError !== undefined) throw lastError
    throw new Error('fetch backend chain is empty')
  }
}
