import { isRetryableSearchError } from './types.ts'
import type { SearchBackend, SearchRequest, SearchResult } from './types.ts'

/** Try the secondary backend only after a retryable primary failure. */
export class FallbackSearchBackend implements SearchBackend {
  readonly name = 'fallback'

  constructor(
    private readonly primary: SearchBackend,
    private readonly secondary: SearchBackend,
  ) {}

  async search(request: SearchRequest): Promise<SearchResult[]> {
    try {
      return await this.primary.search(request)
    } catch (error) {
      if (!isRetryableSearchError(error)) throw error
      return this.secondary.search(request)
    }
  }
}
