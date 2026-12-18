/**
 * Single source of truth for recognizing HTTP 200 error shells, anti-bot
 * challenges, and login walls across web-fetch fallback, fetch usefulness
 * scoring, and agent-loop host circuit breaking.
 */

/** Phrases indicating a fetched page is a block/challenge/error shell rather than real content. */
export const BLOCKED_OR_ERROR_SHELL_PATTERN =
  /HTTP 40[13]\b|HTTP 429\b|Error 40[0134]\b|That[’']s an error|verifying your browser|checking your browser|just a moment|access denied|anti-bot|captcha|robot check|enable javascript|请开启javascript|访问过于频繁|login required|zh-zse-ck|验证码中间页|安全验证|验证码|请登录|扫码登录|登录后查看|立即登录/i

/** Maximum length for treating a page body as an error/challenge shell (avoids false positives on full articles mentioning these words). */
export const MAX_SHELL_CHARS = 1_500

/** Whether `content` is a short error, anti-bot challenge, or login-wall shell rather than real page content. */
export function isBlockedOrErrorShell(content: string, maxChars = MAX_SHELL_CHARS): boolean {
  const trimmed = content.trim()
  if (trimmed.length === 0) return true
  if (trimmed.length >= maxChars) return false
  return BLOCKED_OR_ERROR_SHELL_PATTERN.test(trimmed)
}
