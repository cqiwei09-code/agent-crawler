import type { Context } from '@deepseek-ai/cordis'
import { attachmentImageResolver } from '../image-resolver.ts'
import { OpenAIResponsesAdapter } from '../openai-responses.ts'

/** Configuration accepted by the Responses API provider plugin. */
export interface Config {
  /** API key. */
  apiKey?: string
  /** API base URL; `/responses` is appended. */
  baseURL?: string
  /** Model id used when this route is selected. */
  model?: string
}

/** Cordis plugin name. */
export const name = 'llm-openai-responses'

/** The provider plugin needs the LLM registry before it can register. */
export const inject = ['llm']

/** Install an OpenAI Responses API provider on `ctx.llm`. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolveImage = attachmentImageResolver(ctx)
  ctx.effect(() => ctx.llm.registerAdapter(new OpenAIResponsesAdapter({
    provider: 'openai-responses',
    label: 'OpenAI Responses',
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    baseURL: config.baseURL ?? 'https://api.openai.com/v1',
    resolveImage,
  })), 'llm:openai-responses')
}
