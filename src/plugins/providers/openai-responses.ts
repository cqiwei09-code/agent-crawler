/**
 * OpenAI Responses API adapter (`POST /v1/responses`).
 *
 * Differences from Chat Completions that this adapter handles:
 * - request uses `input` items instead of `messages`;
 * - tool calls are `function_call` output items, results are `function_call_output`;
 * - assistant text arrives as `output_text` content parts;
 * - usage names are `input_tokens` / `output_tokens`.
 *
 * The provider-neutral message vocabulary is unchanged, so the agent loop and
 * session never see these shapes.
 */

import { ToolCallId } from '../../core/llm/brand.ts'
import type { Message } from '../../core/llm/message.ts'
import type { ContentBlock, FinishReason, TokenUsage, ToolCallBlock, ToolSchema } from '../../core/llm/types.ts'
import type { LlmAdapter, LlmCompletion, LlmRequest } from './adapter.ts'
import type { ImageResolver } from './image-resolver.ts'

/** Configuration shared by Responses API providers. */
export interface OpenAIResponsesOptions {
  /** Stable Core route name. */
  provider: string
  /** Human-readable provider name used in errors. */
  label: string
  /** Provider API key. */
  apiKey?: string
  /** API base URL; `/responses` is appended. */
  baseURL: string
  /** Resolve an image reference to a data URL; required only when images are sent. */
  resolveImage?: ImageResolver
}

/** One Responses input item. */
type InputItem =
  | { role: 'user' | 'system'; content: string | InputContentPart[] }
  | { role: 'assistant'; content: InputContentPart[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

/** One Responses content part: input text, input image, or output text. */
type InputContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }
  | { type: 'output_text'; text: string }

interface WireOutputItem {
  type?: string
  role?: string
  content?: Array<{ type?: string; text?: string }>
  call_id?: string
  name?: string
  arguments?: string
}

interface WireResponse {
  output?: WireOutputItem[]
  status?: string
  incomplete_details?: { reason?: string }
  usage?: {
    input_tokens?: number
    output_tokens?: number
    total_tokens?: number
  }
}

/** Replace unpaired UTF-16 surrogates with U+FFFD (providers reject them). */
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

/** Visible text of one message. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** Images carried by one message. */
function imagesOf(content: readonly ContentBlock[]): Extract<ContentBlock, { type: 'image' }>[] {
  return content.filter(
    (block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image',
  )
}

/** Convert one protocol tool declaration to the Responses function shape. */
function toWireTool(tool: ToolSchema): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }
}

/**
 * Convert the neutral history into Responses input items.
 *
 * Tool images cannot ride inside a function_call_output (text only), so they
 * are attached to a user message after all tool outputs of the turn, mirroring
 * the Chat Completions adapter.
 */
async function toInputItems(
  messages: readonly Message[],
  resolveImage: ImageResolver,
): Promise<InputItem[]> {
  const items: InputItem[] = []
  let pendingToolImages: Extract<ContentBlock, { type: 'image' }>[] = []

  const flushToolImages = async (): Promise<void> => {
    if (pendingToolImages.length === 0) return
    const parts: InputContentPart[] = [{ type: 'input_text', text: 'Images returned by the tools above:' }]
    for (const image of pendingToolImages) {
      parts.push({ type: 'input_image', image_url: await resolveImage(image.attachment) })
    }
    pendingToolImages = []
    items.push({ role: 'user', content: parts })
  }

  for (const message of messages) {
    if (message.role !== 'tool') await flushToolImages()

    switch (message.role) {
      case 'system': {
        items.push({ role: 'system', content: sanitizeSurrogates(textOf(message.content)) })
        break
      }
      case 'user': {
        const text = sanitizeSurrogates(textOf(message.content))
        const images = imagesOf(message.content)
        if (images.length === 0) {
          items.push({ role: 'user', content: text })
          break
        }
        const parts: InputContentPart[] = []
        if (text.length > 0) parts.push({ type: 'input_text', text })
        for (const image of images) {
          parts.push({ type: 'input_image', image_url: await resolveImage(image.attachment) })
        }
        items.push({ role: 'user', content: parts })
        break
      }
      case 'assistant': {
        const text = sanitizeSurrogates(textOf(message.content))
        if (text.length > 0) {
          items.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
        }
        for (const call of message.content) {
          if (call.type !== 'tool-call') continue
          items.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: sanitizeSurrogates(call.arguments),
          })
        }
        break
      }
      case 'tool': {
        items.push({
          type: 'function_call_output',
          call_id: message.toolCallId,
          output: sanitizeSurrogates(textOf(message.content)),
        })
        pendingToolImages.push(...imagesOf(message.content))
        break
      }
    }
  }
  await flushToolImages()
  return items
}

/** Map the Responses status to the neutral finish reason. */
function toFinishReason(payload: WireResponse): FinishReason {
  if (payload.status === 'incomplete') {
    const reason = payload.incomplete_details?.reason
    return reason === 'max_output_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' }
  }
  return { kind: 'stop' }
}

/** Map Responses token counters to neutral usage. */
function toUsage(payload: WireResponse): TokenUsage | undefined {
  const usage = payload.usage
  if (usage === undefined) return undefined
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    ...(usage.total_tokens === undefined ? {} : { totalTokens: usage.total_tokens }),
  }
}

/** Non-streaming adapter for the OpenAI Responses API. */
export class OpenAIResponsesAdapter implements LlmAdapter {
  readonly provider: string
  private readonly label: string
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly resolveImage: ImageResolver

  constructor(options: OpenAIResponsesOptions) {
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

    const url = `${this.baseURL.replace(/\/+$/, '')}/responses`
    const timeout = AbortSignal.timeout(120_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const input = await toInputItems(request.messages, this.resolveImage)

    const body = {
      model: request.model,
      input,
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

    const content: ContentBlock[] = []
    for (const item of payload.output ?? []) {
      if (item.type === 'function_call') {
        const id = item.call_id ?? item.name
        if (item.name === undefined || id === undefined) continue
        content.push({
          type: 'tool-call',
          id: ToolCallId(id),
          name: item.name,
          arguments: item.arguments ?? '{}',
        })
        continue
      }
      if (item.type !== 'message') continue
      for (const part of item.content ?? []) {
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
          content.push({ type: 'text', text: part.text })
        }
      }
    }

    if (content.length === 0) throw new Error(`${this.label} returned no usable output`)

    const finishReason = content.some((block) => block.type === 'tool-call')
      ? { kind: 'tool-calls' as const }
      : toFinishReason(payload)
    const usage = toUsage(payload)
    return {
      content,
      finishReason,
      ...(usage === undefined ? {} : { usage }),
    }
  }
}

/** Re-exported for tests that build a tool-call block. */
export type { ToolCallBlock }
