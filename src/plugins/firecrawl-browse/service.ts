/**
 * Firecrawl interact client (`ctx.browse`).
 *
 * Wraps the standalone interact API:
 *   POST   /v2/interact                        create a session
 *   POST   /v2/interact/{id}/execute           run code / read the page
 *   DELETE /v2/interact/{id}                   close the session
 *
 * A session is a real cloud browser with persistent storage (profiles), so a
 * human can log in once through the interactive live view and later runs reuse
 * that login.
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { ActionResult, BrowseAction, BrowseSession } from './types.ts'

/** Configuration for the browse capability. */
export interface Config {
  /** Firecrawl API key; the interact API has no Keyless tier. */
  apiKey?: string
  /** API base URL. */
  baseURL?: string
}

/** One failed browse request with enough detail to decide whether to retry. */
export class BrowseError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'BrowseError'
  }
}

interface CreateResponse {
  success?: unknown
  id?: unknown
  liveViewUrl?: unknown
  interactiveLiveViewUrl?: unknown
  expiresAt?: unknown
}

interface ExecuteResponse {
  success?: unknown
  stdout?: unknown
  result?: unknown
  stderr?: unknown
  exitCode?: unknown
  killed?: unknown
  error?: unknown
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Extract a readable error message from a non-2xx body. */
function errorMessage(text: string, fallback: string): string {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null) {
      const error = (parsed as { error?: unknown }).error
      if (typeof error === 'string' && error.length > 0) return error
    }
  } catch {
    // Fall back to the raw text.
  }
  return text.slice(0, 1_000) || fallback
}

/** Browse capability seam (`ctx.browse`). */
export class BrowseService extends Service {
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly sessions = new Map<string, BrowseSession>()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'browse')
    this.apiKey = config.apiKey
    this.baseURL = (config.baseURL ?? 'https://api.firecrawl.dev').replace(/\/+$/, '')
  }

  /** Open one browser session, optionally reusing a saved profile. */
  async open(options: { profile?: string; ttl?: number; signal?: AbortSignal } = {}): Promise<BrowseSession> {
    if (this.apiKey === undefined) throw new BrowseError('FIRECRAWL_API_KEY is not set', undefined, false)

    const body: Record<string, unknown> = {}
    if (options.ttl !== undefined) body['ttl'] = options.ttl
    if (options.profile !== undefined) {
      body['profile'] = { name: options.profile, saveChanges: true }
    }

    const payload = await this.request<CreateResponse>('POST', '/v2/interact', body, options.signal)
    const id = stringOf(payload.id)
    if (id === '') throw new BrowseError('interact returned no session id', undefined, true)

    const session: BrowseSession = {
      id,
      ...(stringOf(payload.liveViewUrl) === '' ? {} : { liveViewUrl: stringOf(payload.liveViewUrl) }),
      ...(stringOf(payload.interactiveLiveViewUrl) === ''
        ? {} : { interactiveLiveViewUrl: stringOf(payload.interactiveLiveViewUrl) }),
      ...(stringOf(payload.expiresAt) === '' ? {} : { expiresAt: stringOf(payload.expiresAt) }),
    }
    this.sessions.set(id, session)
    return session
  }

  /** Run one action and return its model-facing output. */
  async run(sessionId: string, action: BrowseAction, signal?: AbortSignal): Promise<ActionResult> {
    if (!this.sessions.has(sessionId)) {
      throw new BrowseError(`browse session not open: ${sessionId}`, undefined, false)
    }

    switch (action.type) {
      case 'goto': {
        const res = await this.execute(sessionId, `await page.goto(${JSON.stringify(action.url)}, { waitUntil: 'domcontentloaded' });\nconsole.log(await page.title());`, 'node', undefined, signal)
        return { action: 'goto', output: res.output, isError: res.isError }
      }
      case 'text': {
        const res = await this.execute(sessionId, 'console.log(await page.innerText("body"))', 'node', undefined, signal)
        return { action: 'text', output: res.output, isError: res.isError }
      }
      case 'code': {
        const res = await this.execute(sessionId, action.code, action.language ?? 'node', action.timeout, signal)
        return { action: 'code', output: res.output, isError: res.isError }
      }
    }
  }

  /** Close one session so its profile changes are saved. */
  async close(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.sessions.has(sessionId)) return
    try {
      await this.request('DELETE', `/v2/interact/${encodeURIComponent(sessionId)}`, undefined, signal)
    } finally {
      this.sessions.delete(sessionId)
    }
  }

  /** Open session ids, for diagnostics and cleanup. */
  list(): string[] {
    return [...this.sessions.keys()]
  }

  /** Run code in a session and return stdout (or an error description). */
  private async execute(
    sessionId: string,
    code: string,
    language: 'node' | 'python' = 'node',
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    const body: Record<string, unknown> = { code, language }
    if (timeout !== undefined) body['timeout'] = timeout
    const payload = await this.request<ExecuteResponse>(
      'POST',
      `/v2/interact/${encodeURIComponent(sessionId)}/execute`,
      body,
      signal,
    )

    if (typeof payload.error === 'string' && payload.error.length > 0) {
      return { output: `ERROR: ${payload.error}`, isError: true }
    }
    if (payload.killed === true) {
      return { output: 'ERROR: execution timed out', isError: true }
    }
    const stdout = stringOf(payload.stdout) || stringOf(payload.result)
    const stderr = stringOf(payload.stderr)
    const output = [stdout, stderr === '' ? '' : `STDERR: ${stderr}`].filter(Boolean).join('\n')
    return { output: output === '' ? '(no output)' : output, isError: false }
  }

  /** Send one request and decode JSON, mapping failures to BrowseError. */
  private async request<T>(method: string, path: string, body?: unknown, callerSignal?: AbortSignal): Promise<T> {
    const url = `${this.baseURL}${path}`
    const timeout = AbortSignal.timeout(120_000)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey ?? ''}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw new BrowseError(`browse request timed out or aborted: ${url}`, undefined, true)
      throw new BrowseError(`browse request failed: ${(error as Error).message}`, undefined, true)
    }

    const text = await response.text()
    if (!response.ok) {
      const status = response.status
      throw new BrowseError(
        `browse ${status}: ${errorMessage(text, response.statusText)}`,
        status,
        status === 408 || status === 429 || status >= 500,
      )
    }
    try {
      return JSON.parse(text) as T
    } catch {
      throw new BrowseError(`browse returned invalid JSON: ${text.slice(0, 300)}`, response.status, true)
    }
  }
}

/** Cordis plugin name. */
export const name = 'browse-service'

/** The service needs the Cordis context only. */
export const inject: string[] = []

/** Install the browse service on `ctx.browse`. */
export function apply(ctx: Context, config: Config = {}): void {
  const envKey = process.env['FIRECRAWL_API_KEY']?.trim()
  const apiKey = config.apiKey ?? (envKey === '' ? undefined : envKey)
  const baseURL = config.baseURL ?? process.env['FIRECRAWL_BASE_URL']?.trim()
  // The Service constructor registers `ctx.browse` on this fiber.
  const service = new BrowseService(ctx, {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
  })
  ctx.effect(() => () => {
    for (const id of service.list()) {
      void service.close(id).catch(() => {})
    }
  }, 'browse:cleanup')
}
