// 参考：deepseek-ai/deepseek-harness packages/llm/llm/src/index.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只保留最小闭环需要的非流式 complete：Provider 通过适配器注册，
// LLM 服务负责组装带 provider/model 来源的 assistant 消息。未复制路由、
// 重试、流式装配和请求瀑布。

import { Service, type Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, type AssistantMessage, type Message } from './message.ts'
import type { ContentBlock, FinishReason, TokenUsage, ToolSchema } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmService
  }
}

/** One provider-neutral completion request. */
export interface LlmRequest {
  /** Registered provider route. */
  provider: string
  /** Model id sent to that provider. */
  model: string
  /** Derived conversation history, in model order. */
  messages: readonly Message[]
  /** Tool declarations visible for this request. */
  tools?: readonly ToolSchema[]
  /** Whether the model may call tools on this turn (`auto` by default when `tools` are present). */
  toolChoice?: 'auto' | 'none'
  signal?: AbortSignal
}

/** Adapter output before it becomes an identified assistant message. */
export interface LlmCompletion {
  content: readonly ContentBlock[]
  finishReason: FinishReason
  usage?: TokenUsage
}

/** Provider adapter owned by one provider plugin. */
export interface LlmAdapter {
  /** Stable route name used by the agent's call config. */
  readonly provider: string
  complete(request: LlmRequest): Promise<LlmCompletion>
}

/** Completed call: the derived assistant message plus accounting metadata. */
export interface LlmResult {
  message: AssistantMessage
  finishReason: FinishReason
  usage?: TokenUsage
}

/**
 * LLM service (`ctx.llm`).
 *
 * Provider plugins register adapters; callers only send provider-neutral
 * messages and tool schemas.
 */
export class LlmService extends Service {
  private readonly adapters = new Map<string, LlmAdapter>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /**
   * Register one provider adapter.
   *
   * @returns a disposer that removes the adapter again.
   */
  registerAdapter(adapter: LlmAdapter): () => void {
    if (this.adapters.has(adapter.provider)) {
      throw new Error(`llm provider already registered: ${adapter.provider}`)
    }
    this.adapters.set(adapter.provider, adapter)
    return () => {
      if (this.adapters.get(adapter.provider) === adapter) this.adapters.delete(adapter.provider)
    }
  }

  /**
   * Run one non-streaming completion through the selected adapter.
   *
   * @param request - provider-neutral history and tool declarations.
   * @returns the identified assistant message and call metadata.
   */
  async complete(request: LlmRequest): Promise<LlmResult> {
    const adapter = this.adapters.get(request.provider)
    if (adapter === undefined) throw new Error(`llm provider not registered: ${request.provider}`)

    const completion = await adapter.complete(request)
    return {
      message: createAssistantMessage({
        content: completion.content,
        source: { provider: adapter.provider, model: request.model },
      }),
      finishReason: completion.finishReason,
      ...(completion.usage === undefined ? {} : { usage: completion.usage }),
    }
  }
}
