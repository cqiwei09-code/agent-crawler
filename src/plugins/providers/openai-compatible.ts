import { ToolCallId } from '../../core/llm/brand.ts'
import type { Message } from '../../core/llm/message.ts'
import type { ContentBlock, FinishReason, TokenUsage, ToolCallBlock, ToolSchema } from '../../core/llm/types.ts'
import type { LlmAdapter, LlmCompletion, LlmRequest } from './adapter.ts'

/** Configuration shared by OpenAI-compatible provider plugins. */
export interface OpenAICompatibleOptions {
  /** Stable Core route name, e.g. `deepseek` or `seed`. */
  provider: string
  /** Human-readable provider name used in errors. */
  label: string
  /** Provider API key. */
  apiKey?: string
  /** API base URL; `/chat/completions` is appended. */
  baseURL: string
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

/** Read the visible text of a message. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/**
 * Replace unpaired UTF-16 surrogates with U+FFFD.
 *
 * DeepSeek's JSON parser rejects lone surrogates, which can appear when text is
 * truncated at an arbitrary UTF-16 index.
 */
function sanitizeSurrogates(text: string): string {
  let result = ''
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += text.slice(index, index + 2)
        index++
      } else {
        result += String.fromCharCode(0xfffd)
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += String.fromCharCode(0xfffd)
    } else {
      result += text.charAt(index)
    }
  }
  return result
}

/** Convert one protocol message to an OpenAI-compatible wire message. */
function toWireMessage(message: Message): WireMessage {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: sanitizeSurrogates(textOf(message.content)) }
    case 'assistant': {
      const calls = message.content.filter(
        (block): block is ToolCallBlock => block.type === 'tool-call',
      )
      const text = sanitizeSurrogates(textOf(message.content))
      return {
        role: 'assistant',
        content: text.length === 0 ? null : text,
        ...(calls.length === 0 ? {} : {
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: sanitizeSurrogates(call.arguments) },
          })),
        }),
      }
    }
    case 'tool':
      return {
        role: 'tool',
        content: sanitizeSurrogates(textOf(message.content)),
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

/** Map a provider stop reason to the provider-neutral finish reason. */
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

/** Map OpenAI-compatible token counters to disjoint provider-neutral usage. */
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

/** Non-streaming adapter for OpenAI-compatible chat-completions APIs. */
export class OpenAICompatibleAdapter implements LlmAdapter {
  readonly provider: string
  private readonly label: string
  private readonly apiKey: string | undefined
  private readonly baseURL: string

  constructor(options: OpenAICompatibleOptions) {
    this.provider = options.provider
    this.label = options.label
    this.apiKey = options.apiKey
    this.baseURL = options.baseURL
  }

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    if (!this.apiKey) throw new Error(`${this.label} API key is not set`)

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
      if (signal.aborted) throw new Error(`${this.label} request aborted or timed out: ${url}`)
      throw new Error(`${this.label} request failed: ${(error as Error).message}`)
    }

    const text = await response.text()
    if (!response.ok) {
      throw new Error(`${this.label} ${response.status}: ${text.slice(0, 2_000) || response.statusText}`)
    }

    let payload: WireResponse
    try {
      payload = JSON.parse(text) as WireResponse
    } catch {
      throw new Error(`${this.label} returned invalid JSON: ${text.slice(0, 500)}`)
    }

    const choice = payload.choices?.[0]
    const message = choice?.message
    if (!message) throw new Error(`${this.label} returned no message choice`)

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
