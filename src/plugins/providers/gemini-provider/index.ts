import type { Context } from '@deepseek-ai/cordis'
import { GeminiAdapter } from '../gemini.ts'
import { attachmentImageResolver } from '../image-resolver.ts'

/** Configuration accepted by the Gemini provider plugin. */
export interface Config {
  /** Google AI API key. */
  apiKey?: string
  /** API base URL; `/v1beta/models/...` is appended. */
  baseURL?: string
}

/** Cordis plugin name. */
export const name = 'llm-gemini'

/** The provider plugin needs the LLM registry before it can register. */
export const inject = ['llm']

/** Install the Gemini provider on `ctx.llm`. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolveImage = attachmentImageResolver(ctx)
  ctx.effect(() => ctx.llm.registerAdapter(new GeminiAdapter({
    provider: 'gemini',
    label: 'Gemini',
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    baseURL: config.baseURL ?? 'https://generativelanguage.googleapis.com',
    resolveImage,
  })), 'llm:gemini')
}
