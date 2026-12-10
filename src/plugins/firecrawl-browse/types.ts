/** One action the browser session should perform. */

/** Navigate to a URL. */
export interface GotoAction {
  type: 'goto'
  url: string
}

/**
 * Run code in the session's browser sandbox.
 *
 * The code runs with a `page` object already connected (Playwright), so it can
 * click, type, scroll and read the DOM. `stdout` is returned to the model.
 */
export interface CodeAction {
  type: 'code'
  /** Node (JavaScript) or Python. Bash is not exposed: it cannot drive the page. */
  language?: 'node' | 'python'
  code: string
  /** Per-action timeout in seconds; the API caps it at 300. */
  timeout?: number
}

/** Extract the visible text of the current page. */
export interface TextAction {
  type: 'text'
}

export type BrowseAction = GotoAction | CodeAction | TextAction

/** Result of one action. */
export interface ActionResult {
  action: BrowseAction['type']
  /** Model-facing text: stdout, page text, or an error message. */
  output: string
  /** Whether this action failed. Later actions still run unless the caller stops. */
  isError: boolean
}

/** One open browser session. */
export interface BrowseSession {
  /** Firecrawl session id, used by execute and close. */
  id: string
  /** Read-only live view URL, if the session streams one. */
  liveViewUrl?: string
  /** Interactive live view URL where a human can take over (for example to scan a login QR code). */
  interactiveLiveViewUrl?: string
  /** ISO timestamp when the session expires. */
  expiresAt?: string
}
