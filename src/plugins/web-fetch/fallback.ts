import { isRetryableFetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'

/** Content shorter than this is treated as incomplete, so the chain continues. */
const MIN_COMPLETE_CHARS = 800

/**
 * Try backends in order; a retryable failure or a too-short page moves to the
 * next one.
 *
 * Non-retryable failures (bad URL, missing page, bad credentials) stop the
 * chain immediately: switching backends would not fix the request.
 *
 * A successful but short result is kept as a fallback and the chain keeps
 * going, so a backend that returns a navigation shell does not hide a longer
 * result from a later backend. The longest short result wins if none is
 * complete.
 */
export class FallbackFetchBackend implements FetchBackend {
  readonly name = 'fallback'
  private readonly backends: readonly FetchBackend[]

  constructor(backends: readonly FetchBackend[]) {
    this.backends = backends
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    let lastError: unknown
    let shortest: FetchResult | undefined

    for (const [index, backend] of this.backends.entries()) {
      const isLast = index === this.backends.length - 1
      try {
        const result = await backend.fetch(request)
        if (result.content.trim().length >= MIN_COMPLETE_CHARS) return result
        // Keep the longest short result; a later backend may still be complete.
        if (shortest === undefined || result.content.length > shortest.content.length) {
          shortest = result
        }
        if (isLast) break
      } catch (error) {
        if (!isRetryableFetchError(error)) throw error
        lastError = error
        if (isLast) throw error
      }
    }

    if (shortest !== undefined) return shortest
    if (lastError !== undefined) throw lastError
    throw new Error('fetch backend chain is empty')
  }
}
