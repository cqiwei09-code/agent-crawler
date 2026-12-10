import type { Context } from '@deepseek-ai/cordis'
import { attachmentImageResolver } from '../image-resolver.ts'
import { OpenAICompatibleAdapter } from '../openai-compatible.ts'

/** Configuration accepted by the DeepSeek provider plugin. */
export interface Config {
  /** DeepSeek API key. */
  apiKey?: string
  /** API base URL; `/chat/completions` is appended. */
  baseURL?: string
}

/** Cordis plugin name. */
export const name = 'llm-deepseek'

/** The provider plugin needs the LLM registry before it can register. */
export const inject = ['llm']

/** Install the DeepSeek provider on `ctx.llm`. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolveImage = attachmentImageResolver(ctx)
  ctx.effect(() => ctx.llm.registerAdapter(new OpenAICompatibleAdapter({
    provider: 'deepseek',
    label: 'DeepSeek',
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    baseURL: config.baseURL ?? 'https://api.deepseek.com',
    resolveImage,
  })), 'llm:deepseek')
}
