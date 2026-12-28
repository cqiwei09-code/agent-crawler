import { isBlockedOrErrorShell } from '../../core/support/web-shell.ts'
import { FetchError, isRetryableFetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'

/** Plain-text content shorter than this is treated as potentially incomplete, so the chain continues. */
const MIN_COMPLETE_CHARS = 800

/** Consecutive 401/403 target rejections before stopping the fallback chain early. */
const AUTH_BLOCK_STOP_LIMIT = 2

/** Whether `content` is a complete JSON payload (for example an official API response). */
function isValidJsonPayload(content: string): boolean {
  if (content.length < 20) return false
  const first = content[0]
  const last = content[content.length - 1]
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) return false
  try {
    JSON.parse(content)
    return true
  } catch {
    return false
  }
}

/**
 * Try backends in order; a retryable failure or a too-short page moves to the
 * next one.
 *
 * Non-retryable failures (bad URL, missing page, bad credentials) stop the
 * chain immediately: switching backends would not fix the request.
 *
 * A successful but short result is kept as a fallback and the chain keeps
 * going, so a backend that returns a navigation shell does not hide a longer
 * result from a later backend. Valid JSON API responses stop immediately even
 * when compact, and the longest short result wins if none is complete.
 */
export class FallbackFetchBackend implements FetchBackend {
  readonly name = 'fallback'
  private readonly backends: readonly FetchBackend[]
  private readonly minCompleteChars: number

  constructor(backends: readonly FetchBackend[], minCompleteChars = MIN_COMPLETE_CHARS) {
    this.backends = backends
    this.minCompleteChars = minCompleteChars
  }

  async fetch(request: FetchRequest): Promise<FetchResult> {
    let lastError: unknown
    let firstAuthError: FetchError | undefined
    let shortest: FetchResult | undefined
    let failuresAfterAuthBlock = 0
    const chainDeadline = Date.now() + 26_000

    for (const [index, backend] of this.backends.entries()) {
      if (request.signal?.aborted) {
        throw new FetchError('fetch aborted by caller', undefined, false)
      }
      if (index > 0 && Date.now() >= chainDeadline) break
      const isLast = index === this.backends.length - 1
      try {
        const result = await backend.fetch(request)
        const trimmed = result.content.trim()
        const isShell = isBlockedOrErrorShell(trimmed)
        if (!isShell && (trimmed.length >= this.minCompleteChars || isValidJsonPayload(trimmed))) {
          return result
        }
        // Prefer non-shell short results over error/challenge shells; otherwise keep the longest.
        const prevIsShell = shortest !== undefined && isBlockedOrErrorShell(shortest.content)
        if (
          shortest === undefined
          || (!isShell && prevIsShell)
          || (isShell === prevIsShell && result.content.length > shortest.content.length)
        ) {
          shortest = result
        }
        if (isLast) break
      } catch (error) {
        if (request.signal?.aborted) throw error
        // Provider out-of-credits (402) should fail over to backup providers instead of aborting the whole chain.
        const isProviderQuota = error instanceof FetchError && error.status === 402
        if (!isRetryableFetchError(error) && !isProviderQuota) throw error
        lastError = error
        const isProviderTransient = error instanceof FetchError && (
          error.status === 402
          || error.status === 429
          || (error.status !== undefined && error.status >= 500)
          || /timed out|aborted/i.test(error.message)
        )
        if (error instanceof FetchError && (error.status === 401 || error.status === 403)) {
          firstAuthError ??= error
          failuresAfterAuthBlock++
        } else if (firstAuthError !== undefined && !isProviderTransient) {
          // Only count target-side failures (empty/404/shell), not provider 429/timeout.
          failuresAfterAuthBlock++
        }
        if (failuresAfterAuthBlock >= AUTH_BLOCK_STOP_LIMIT) break
        if (isLast) break
      }
    }

    if (shortest !== undefined) return shortest
    if (firstAuthError !== undefined) throw firstAuthError
    if (lastError !== undefined) throw lastError
    throw new Error('fetch backend chain is empty')
  }
}
