import type { Context } from '@deepseek-ai/cordis'
import { attachmentImageResolver } from '../image-resolver.ts'
import { OpenAICompatibleAdapter } from '../openai-compatible.ts'

/** Configuration accepted by the Seed (Doubao) provider plugin. */
export interface Config {
  /** Volcengine Ark API key. */
  apiKey?: string
  /** OpenAI-compatible Ark endpoint; `/chat/completions` is appended. */
  baseURL?: string
}

/** Cordis plugin name. */
export const name = 'llm-seed'

/** The provider plugin needs the LLM registry before it can register. */
export const inject = ['llm']

/** Install the Seed (Doubao) provider on `ctx.llm`. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolveImage = attachmentImageResolver(ctx)
  ctx.effect(() => ctx.llm.registerAdapter(new OpenAICompatibleAdapter({
    provider: 'seed',
    label: 'Seed',
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    baseURL: config.baseURL ?? 'https://ark.cn-beijing.volces.com/api/v3',
    resolveImage,
  })), 'llm:seed')
}
