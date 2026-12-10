/**
 * Google Gemini adapter (`POST /v1beta/models/{model}:generateContent`).
 *
 * Differences from the OpenAI family that this adapter handles:
 * - roles are `user` and `model` (no assistant);
 * - content is a `parts` array of text / inlineData / functionCall / functionResponse;
 * - tools use `functionDeclarations`;
 * - the system prompt goes to `systemInstruction`;
 * - function calls use `functionCall { name, args }` with no id, so the call
 *   id is synthesized and echoed back in `functionResponse { name, response }`.
 */

import { ToolCallId } from '../../core/llm/brand.ts'
import type { Message } from '../../core/llm/message.ts'
import type { ContentBlock, FinishReason, TokenUsage, ToolSchema } from '../../core/llm/types.ts'
import type { LlmAdapter, LlmCompletion, LlmRequest } from './adapter.ts'
import type { ImageResolver } from './image-resolver.ts'
import { attachmentImageBase64 } from './image-resolver.ts'

/** Configuration for the Gemini provider plugin. */
export interface GeminiOptions {
  /** Stable Core route name. */
  provider: string
  /** Human-readable provider name used in errors. */
  label: string
  /** Gemini API key. */
  apiKey?: string
  /** API base URL; `/v1beta/models/...` is appended. */
  baseURL: string
  /** Resolve an image reference to a data URL; required only when images are sent. */
  resolveImage?: ImageResolver
}

/** One Gemini content part. */
type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } }

interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

interface WireCandidate {
  content?: { parts?: Array<Record<string, unknown>> }
  finishReason?: string
}

interface WireResponse {
  candidates?: WireCandidate[]
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    totalTokenCount?: number
  }
}

/** Visible text of one message. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** Parse a tool-call argument string into an object; Gemini requires an object. */
function argsOf(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** Convert one tool declaration to the Gemini function-declaration shape. */
function toFunctionDeclaration(tool: ToolSchema): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }
}

/**
 * Build the Gemini request body.
 *
 * System messages become `systemInstruction`; the remaining history becomes
 * `contents` with Gemini roles. Tool images ride in a following user turn
 * because functionResponse carries only structured data.
 */
async function toBody(
  request: LlmRequest,
  resolveImage: ImageResolver,
): Promise<Record<string, unknown>> {
  const contents: GeminiContent[] = []
  const systemTexts: string[] = []
  let pendingToolImages: Extract<ContentBlock, { type: 'image' }>[] = []

  const flushToolImages = async (): Promise<void> => {
    if (pendingToolImages.length === 0) return
    const parts: GeminiPart[] = [{ text: 'Images returned by the tools above:' }]
    for (const image of pendingToolImages) {
      parts.push({
        inlineData: {
          mimeType: image.attachment.mediaType,
          data: await attachmentImageBase64(resolveImage, image.attachment),
        },
      })
    }
    pendingToolImages = []
    contents.push({ role: 'user', parts })
  }

  for (const message of request.messages) {
    if (message.role !== 'tool') await flushToolImages()

    switch (message.role) {
      case 'system': {
        const text = textOf(message.content)
        if (text.length > 0) systemTexts.push(text)
        break
      }
      case 'user': {
        const parts: GeminiPart[] = []
        const text = textOf(message.content)
        if (text.length > 0) parts.push({ text })
        for (const image of message.content) {
          if (image.type !== 'image') continue
          parts.push({
            inlineData: {
              mimeType: image.attachment.mediaType,
              data: await attachmentImageBase64(resolveImage, image.attachment),
            },
          })
        }
        if (parts.length > 0) contents.push({ role: 'user', parts })
        break
      }
      case 'assistant': {
        const parts: GeminiPart[] = []
        const text = textOf(message.content)
        if (text.length > 0) parts.push({ text })
        for (const call of message.content) {
          if (call.type !== 'tool-call') continue
          parts.push({ functionCall: { name: call.name, args: argsOf(call.arguments) } })
        }
        if (parts.length > 0) contents.push({ role: 'model', parts })
        break
      }
      case 'tool': {
        // Gemini pairs a functionResponse with the call by name, not by id.
        const name = message.source.kind === 'tool' ? toolNameOf(request, message) : ''
        contents.push({
          role: 'user',
          parts: [{
            functionResponse: {
              name,
              response: { result: textOf(message.content) },
            },
          }],
        })
        for (const image of message.content) {
          if (image.type === 'image') pendingToolImages.push(image)
        }
        break
      }
    }
  }
  await flushToolImages()

  const body: Record<string, unknown> = { contents }
  if (systemTexts.length > 0) {
    body['systemInstruction'] = { parts: [{ text: systemTexts.join('\n\n') }] }
  }
  if (request.tools?.length) {
    body['tools'] = [{ functionDeclarations: request.tools.map(toFunctionDeclaration) }]
  }
  return body
}

/** Find the tool name for one tool-result message by its call id. */
function toolNameOf(request: LlmRequest, message: Message): string {
  if (message.role !== 'tool') return ''
  for (const candidate of request.messages) {
    if (candidate.role !== 'assistant') continue
    for (const block of candidate.content) {
      if (block.type === 'tool-call' && block.id === message.toolCallId) return block.name
    }
  }
  return ''
}

/** Map the Gemini finish reason to the neutral one. */
function toFinishReason(reason: string | undefined): FinishReason {
  if (reason === 'MAX_TOKENS') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

/** Map Gemini usage metadata to neutral usage. */
function toUsage(payload: WireResponse): TokenUsage | undefined {
  const usage = payload.usageMetadata
  if (usage === undefined) return undefined
  return {
    inputTokens: usage.promptTokenCount ?? 0,
    outputTokens: usage.candidatesTokenCount ?? 0,
    ...(usage.totalTokenCount === undefined ? {} : { totalTokens: usage.totalTokenCount }),
  }
}

/** Non-streaming adapter for the Gemini generateContent API. */
export class GeminiAdapter implements LlmAdapter {
  readonly provider: string
  private readonly label: string
  private readonly apiKey: string | undefined
  private readonly baseURL: string
  private readonly resolveImage: ImageResolver

  constructor(options: GeminiOptions) {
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

    const url = `${this.baseURL.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(request.model)}:generateContent`
    const timeout = AbortSignal.timeout(120_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const body = await toBody(request, this.resolveImage)

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'x-goog-api-key': this.apiKey,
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

    const candidate = payload.candidates?.[0]
    if (candidate === undefined) throw new Error(`${this.label} returned no candidates`)

    const content: ContentBlock[] = []
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part['text'] === 'string') {
        content.push({ type: 'text', text: part['text'] })
        continue
      }
      const call = part['functionCall'] as { name?: unknown; args?: unknown } | undefined
      if (call !== undefined && typeof call.name === 'string') {
        content.push({
          type: 'tool-call',
          // Gemini has no call id; synthesize one stable per turn.
          id: ToolCallId(`${call.name}-${content.length}`),
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        })
      }
    }

    if (content.length === 0) throw new Error(`${this.label} returned no usable output`)

    const finishReason = content.some((block) => block.type === 'tool-call')
      ? { kind: 'tool-calls' as const }
      : toFinishReason(candidate.finishReason)
    const usage = toUsage(payload)
    return {
      content,
      finishReason,
      ...(usage === undefined ? {} : { usage }),
    }
  }
}
