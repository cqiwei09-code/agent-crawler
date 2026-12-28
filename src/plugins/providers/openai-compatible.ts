import { ToolCallId } from '../../core/llm/brand.ts'
import type { Message } from '../../core/llm/message.ts'
import type { ContentBlock, FinishReason, TokenUsage, ToolCallBlock, ToolSchema } from '../../core/llm/types.ts'
import type { LlmAdapter, LlmCompletion, LlmRequest } from './adapter.ts'
import type { ImageResolver } from './image-resolver.ts'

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
  /** Resolve an image reference to a data URL; required only when images are sent. */
  resolveImage?: ImageResolver
}

interface WireToolCall {
  id?: string
  function?: {
    name?: string
    arguments?: string
  }
}

/** One OpenAI content part: text or an inline image. */
type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

interface WireMessage {
  role: string
  content: string | WireContentPart[] | null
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
  cache_read_input_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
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

/** Maximum attempts for transient gateway errors (429 / 5xx). */
const MAX_ATTEMPTS = 5

/** Exponential backoff (1s, 2s, 4s, 8s) with small jitter for transient gateway hiccups. */
function retryDelayMs(attempt: number): number {
  const base = Math.min(8_000, 1_000 * (2 ** (attempt - 1)))
  return base + Math.floor(Math.random() * 400)
}

/** HTTP statuses worth retrying on a transient gateway hiccup. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

/** Sleep briefly before a retry, aborting immediately if the caller cancelled. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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

/**
 * Build the content of a user or system message.
 *
 * Text-only messages keep the plain-string form. A message with images becomes
 * an OpenAI content-part array; each image is inlined as a data URL.
 */
async function userContent(
  content: readonly ContentBlock[],
  resolveImage: ImageResolver,
): Promise<string | WireContentPart[]> {
  const images = imagesOf(content)
  const text = sanitizeSurrogates(textOf(content))
  if (images.length === 0) return text

  const parts: WireContentPart[] = []
  if (text.length > 0) parts.push({ type: 'text', text })
  for (const image of images) {
    parts.push({ type: 'image_url', image_url: { url: await resolveImage(image.attachment) } })
  }
  return parts
}

/** Images carried by a message's content blocks. */
function imagesOf(content: readonly ContentBlock[]): Extract<ContentBlock, { type: 'image' }>[] {
  return content.filter(
    (block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image',
  )
}

/** Convert one protocol message to an OpenAI-compatible wire message. */
async function toWireMessage(message: Message, resolveImage: ImageResolver): Promise<WireMessage> {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: await userContent(message.content, resolveImage) }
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
    case 'tool': {
      // A tool may return images (read_image). OpenAI tool messages accept
      // only text, so the text part is sent as the tool content and the images
      // are attached to the following user message. The agent loop does not
      // need to know about this split; it is purely an adapter concern.
      return {
        role: 'tool',
        content: sanitizeSurrogates(textOf(message.content)),
        tool_call_id: message.toolCallId,
      }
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
    ?? usage.prompt_tokens_details?.cached_tokens
    ?? usage.cache_read_input_tokens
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
  private readonly resolveImage: ImageResolver

  constructor(options: OpenAICompatibleOptions) {
    this.provider = options.provider
    this.label = options.label
    this.apiKey = options.apiKey
    this.baseURL = options.baseURL
    this.resolveImage = options.resolveImage ?? (() => {
      throw new Error(`${this.label} cannot send images: no attachment resolver configured`)
    })
  }

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    if (!this.apiKey) throw new Error(`${this.label} API key is not set`)

    const url = `${this.baseURL.replace(/\/+$/, '')}/chat/completions`
    const resolveImage = this.resolveImage
    const messages: WireMessage[] = []
    // OpenAI tool messages are text-only. Images a tool returned are sent in a
    // user message after ALL tool results of the same assistant turn: an
    // assistant `tool_calls` message must be followed directly by one tool
    // message per call, so an image message cannot sit between them.
    let pendingToolImages: Extract<ContentBlock, { type: 'image' }>[] = []
    const flushToolImages = async (): Promise<void> => {
      if (pendingToolImages.length === 0) return
      const parts: WireContentPart[] = [{ type: 'text', text: 'Images returned by the tools above:' }]
      for (const image of pendingToolImages) {
        parts.push({ type: 'image_url', image_url: { url: await resolveImage(image.attachment) } })
      }
      pendingToolImages = []
      messages.push({ role: 'user', content: parts })
    }
    for (const message of request.messages) {
      if (message.role !== 'tool') await flushToolImages()
      messages.push(await toWireMessage(message, resolveImage))
      if (message.role === 'tool') pendingToolImages.push(...imagesOf(message.content))
    }
    await flushToolImages()
    const body = JSON.stringify({
      model: request.model,
      messages,
      ...(request.tools?.length ? {
        tools: request.tools.map(toWireTool),
        tool_choice: request.toolChoice ?? 'auto',
      } : {}),
    })

    let text = ''
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const timeout = AbortSignal.timeout(90_000)
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout

      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            'content-type': 'application/json',
          },
          body,
          signal,
        })
        text = await response.text()
      } catch (error) {
        if (request.signal?.aborted) {
          throw new Error(`${this.label} request aborted or timed out: ${url}`)
        }
        if (attempt < MAX_ATTEMPTS) {
          await delay(retryDelayMs(attempt), request.signal)
          continue
        }
        if (signal.aborted) throw new Error(`${this.label} request aborted or timed out: ${url}`)
        throw new Error(`${this.label} request failed: ${(error as Error).message}`)
      }
      if (!response.ok) {
        const hardQuota = response.status === 429 && /model_limit|达到模型调用上限/i.test(text)
        if (attempt < MAX_ATTEMPTS && isTransientStatus(response.status) && !hardQuota && !request.signal?.aborted) {
          await delay(retryDelayMs(attempt), request.signal)
          continue
        }
        throw new Error(`${this.label} ${response.status}: ${text.slice(0, 2_000) || response.statusText}`)
      }
      break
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
