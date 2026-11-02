/** One tool call returned by the model. */
export interface ToolCall {
  id: string
  name: string
  arguments: string
}

/** Conversation message in the shape the agent loop keeps. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  toolCalls?: ToolCall[]
  toolCallId?: string
}

/** Tool schema accepted by the chat-completions endpoint. */
export interface ChatTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** Options for one non-streaming chat-completions request. */
export interface ChatOptions {
  apiKey: string
  baseURL: string
  model: string
  messages: ChatMessage[]
  tools: ChatTool[]
  signal?: AbortSignal
}

/** Parsed assistant turn. */
export interface ChatResult {
  content: string
  toolCalls: ToolCall[]
}

/** Request/response failure with the HTTP status when one was received. */
export class DeepSeekError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'DeepSeekError'
  }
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
  tool_calls?: WireToolCall[]
  tool_call_id?: string
}

interface WireResponse {
  choices?: {
    message?: {
      content?: string | null
      tool_calls?: WireToolCall[]
    }
  }[]
}

/** Convert the loop's messages to the snake_case wire shape. */
function toWireMessage(message: ChatMessage): WireMessage {
  const wire: WireMessage = { role: message.role, content: message.content }
  if (message.toolCalls?.length) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
  }
  if (message.toolCallId) wire.tool_call_id = message.toolCallId
  return wire
}

/** Convert a wire tool call, skipping the malformed ones. */
function fromWireToolCall(call: WireToolCall): ToolCall | undefined {
  const name = call.function?.name
  if (!call.id || !name) return undefined
  return {
    id: call.id,
    name,
    arguments: call.function?.arguments ?? '{}',
  }
}

/**
 * Call DeepSeek's OpenAI-compatible chat-completions endpoint once.
 *
 * Non-streaming deliberately: the agent loop only needs a complete assistant
 * turn, and this keeps the wire code small.
 */
export async function chatCompletion(options: ChatOptions): Promise<ChatResult> {
  const url = `${options.baseURL.replace(/\/+$/, '')}/chat/completions`
  const timeout = AbortSignal.timeout(120_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  const body = {
    model: options.model,
    messages: options.messages.map(toWireMessage),
    ...(options.tools.length ? { tools: options.tools, tool_choice: 'auto' } : {}),
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw new DeepSeekError(`DeepSeek request aborted or timed out: ${url}`)
    throw new DeepSeekError(`DeepSeek request failed: ${(error as Error).message}`)
  }

  const text = await response.text()
  if (!response.ok) {
    throw new DeepSeekError(
      `DeepSeek ${response.status}: ${text.slice(0, 2_000) || response.statusText}`,
      response.status,
    )
  }

  let payload: WireResponse
  try {
    payload = JSON.parse(text) as WireResponse
  } catch {
    throw new DeepSeekError(`DeepSeek returned invalid JSON: ${text.slice(0, 500)}`)
  }

  const message = payload.choices?.[0]?.message
  if (!message) throw new DeepSeekError('DeepSeek returned no message choice')

  const toolCalls = (message.tool_calls ?? [])
    .map(fromWireToolCall)
    .filter((call): call is ToolCall => call !== undefined)

  return {
    content: message.content ?? '',
    toolCalls,
  }
}
