// 本项目实现的 DeepSeek 非流式适配器。协议形状参考 DeepSeek Harness
// packages/llm/llm（dsh-v0.2.2-rc.1，MIT），但未复制其运行时、流式装配和
// Provider 路由实现；凭据与 HTTP 传输由本适配器自己持有。

import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from './brand.ts'
import type { Message } from './message.ts'
import type { LlmAdapter, LlmCompletion, LlmRequest } from './runtime.ts'
import type {
  ContentBlock,
  FinishReason,
  TokenUsage,
  ToolCallBlock,
  ToolSchema,
} from './types.ts'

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

/** Install one DeepSeek adapter on `ctx.llm`. */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.effect(() => ctx.llm.registerAdapter(new DeepSeekAdapter(config)), 'llm:deepseek')
}

interface WireToolCall {
  id?: string
  function?: {
    name?: string
    arguments?: string
  }
}

interface WireMessage {
  role: string
  content: string | null
  tool_calls?: {
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }[]
  tool_call_id?: string
}

interface WireTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

interface WireUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  completion_tokens_details?: { reasoning_tokens?: number }
}

interface WireResponse {
  choices?: {
    message?: {
      content?: string | null
      tool_calls?: WireToolCall[]
    }
    finish_reason?: string
  }[]
  usage?: WireUsage
}

/** Read the visible text of a message; reasoning blocks stay provider-neutral. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** Convert one protocol message to DeepSeek's OpenAI-compatible wire shape. */
function toWireMessage(message: Message): WireMessage {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: textOf(message.content) }
    case 'developer':
      throw new Error('DeepSeek adapter does not support developer messages')
    case 'assistant': {
      const calls = message.content.filter(
        (block): block is ToolCallBlock => block.type === 'tool-call',
      )
      const text = textOf(message.content)
      return {
        role: 'assistant',
        content: text.length === 0 ? null : text,
        ...(calls.length === 0 ? {} : {
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        }),
      }
    }
    case 'tool':
      return {
        role: 'tool',
        content: textOf(message.content),
        tool_call_id: message.toolCallId,
      }
  }
}

/** Convert one protocol tool declaration to the wire function shape. */
function toWireTool(tool: ToolSchema): WireTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }
}

/** Convert a wire tool call, skipping malformed entries. */
function fromWireToolCall(call: WireToolCall): ContentBlock | undefined {
  const name = call.function?.name
  if (!call.id || !name) return undefined
  return {
    type: 'tool-call',
    id: ToolCallId(call.id),
    name,
    arguments: call.function?.arguments ?? '{}',
  }
}

/** Map DeepSeek's stop reason to the provider-neutral finish reason. */
function toFinishReason(reason: string | undefined): FinishReason {
  switch (reason) {
    case 'tool_calls':
      return { kind: 'tool-calls' }
    case 'length':
      return { kind: 'max-tokens' }
    default:
      return { kind: 'stop' }
  }
}

/** Map DeepSeek token counters to disjoint provider-neutral usage. */
function toUsage(usage: WireUsage | undefined): TokenUsage | undefined {
  if (!usage) return undefined
  const prompt = usage.prompt_tokens ?? 0
  const cacheRead = usage.prompt_cache_hit_tokens
  const input = usage.prompt_cache_miss_tokens
    ?? (cacheRead === undefined ? prompt : Math.max(0, prompt - cacheRead))
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: input,
    outputTokens: usage.completion_tokens ?? 0,
    ...(usage.total_tokens === undefined ? {} : { totalTokens: usage.total_tokens }),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}

/** Non-streaming DeepSeek chat-completions adapter. */
export class DeepSeekAdapter implements LlmAdapter {
  readonly provider = 'deepseek'

  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(config: Config) {
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL ?? 'https://api.deepseek.com'
  }

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    if (!this.apiKey) throw new Error('DEEPSEEK_API_KEY is not set')

    const url = `${this.baseURL.replace(/\/+$/, '')}/chat/completions`
    const timeout = AbortSignal.timeout(120_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const body = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      ...(request.tools?.length ? {
        tools: request.tools.map(toWireTool),
        tool_choice: 'auto',
      } : {}),
    }

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw new Error(`DeepSeek request aborted or timed out: ${url}`)
      throw new Error(`DeepSeek request failed: ${(error as Error).message}`)
    }

    const text = await response.text()
    if (!response.ok) {
      throw new Error(
        `DeepSeek ${response.status}: ${text.slice(0, 2_000) || response.statusText}`,
      )
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new Error(`DeepSeek returned invalid JSON: ${text.slice(0, 500)}`)
    }

    const choice = payload.choices?.[0]
    const message = choice?.message
    if (!message) throw new Error('DeepSeek returned no message choice')

    const content: ContentBlock[] = []
    if (message.content) content.push({ type: 'text', text: message.content })
    for (const call of message.tool_calls ?? []) {
      const block = fromWireToolCall(call)
      if (block) content.push(block)
    }

    const usage = toUsage(payload.usage)
    return {
      content,
      finishReason: toFinishReason(choice?.finish_reason),
      ...(usage === undefined ? {} : { usage }),
    }
  }
}
