import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '../../core/attachment/index.ts'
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

/** Resolve one image reference to a base64 data URL. */
export type ImageResolver = (ref: ImageAttachmentRef) => Promise<string>

/**
 * Build an image resolver backed by the attachment seam.
 *
 * The seam is read lazily through reflection so a preset without attachments
 * still loads; sending an image then fails with a clear message.
 */
export function attachmentImageResolver(ctx: Context): ImageResolver {
  return async (ref) => {
    const store = ctx.reflect.get('attachments') as
      | { readImage(ref: ImageAttachmentRef): Promise<{ data: Uint8Array }> }
      | undefined
    if (store === undefined) throw new Error('attachments service is not mounted')
    const stored = await store.readImage(ref)
    return `data:${ref.mediaType};base64,${Buffer.from(stored.data).toString('base64')}`
  }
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
  const images = content.filter(
    (block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image',
  )
  const text = sanitizeSurrogates(textOf(content))
  if (images.length === 0) return text

  const parts: WireContentPart[] = []
  if (text.length > 0) parts.push({ type: 'text', text })
  for (const image of images) {
    parts.push({ type: 'image_url', image_url: { url: await resolveImage(image.attachment) } })
  }
  return parts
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
    const timeout = AbortSignal.timeout(120_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const resolveImage = this.resolveImage
    const messages: WireMessage[] = []
    for (const message of request.messages) {
      messages.push(await toWireMessage(message, resolveImage))
      // OpenAI tool messages are text-only. Any image a tool returned is sent
      // in a following user message so the model still sees it.
      if (message.role === 'tool') {
        const images = message.content.filter(
          (block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image',
        )
        if (images.length > 0) {
          const parts: WireContentPart[] = [{ type: 'text', text: 'Images returned by the tool above:' }]
          for (const image of images) {
            parts.push({ type: 'image_url', image_url: { url: await resolveImage(image.attachment) } })
          }
          messages.push({ role: 'user', content: parts })
        }
      }
    }
    const body = {
      model: request.model,
      messages,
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
