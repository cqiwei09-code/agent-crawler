import { isRetryableFetchError } from './types.ts'
import type { FetchBackend, FetchRequest, FetchResult } from './types.ts'

/** Try the secondary backend only after a retryable primary failure. */
export class FallbackFetchBackend implements FetchBackend {
  readonly name = 'fallback'

  constructor(
    private readonly primary: FetchBackend,
    private readonly secondary: FetchBackend,
  ) {}

  async fetch(request: FetchRequest): Promise<FetchResult> {
    try {
      return await this.primary.fetch(request)
    } catch (error) {
      if (!isRetryableFetchError(error)) throw error
      return this.secondary.fetch(request)
    }
  }
}
