/**
 * Minimal agent turn loop. Reference: DeepSeek Harness
 * `packages/core/agent-loop/src/agent.ts`; this is a local simplification,
 * not a port of the upstream implementation.
 */

import { chatCompletion, type ChatMessage, type ToolCall } from '../llm/deepseek.ts'
import type { ToolRegistry } from '../tools/registry.ts'

/** Per-run hooks; used by the CLI to show progress. */
export interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, result: string) => void
}

/** Everything one loop run needs. */
export interface AgentLoopOptions extends RunOptions {
  apiKey: string
  baseURL: string
  model: string
  systemPrompt: string
  tools: Pick<ToolRegistry, 'schemas' | 'execute'>
}

/** Maximum assistant turns before the loop gives up. */
const MAX_ROUNDS = 8

/**
 * Run one question through model/tool turns.
 *
 * Each round makes one non-streaming completion, executes the returned tools
 * in order, and sends their text back to the model. Tool failures become tool
 * results so the model can recover instead of aborting the run.
 */
export async function runAgentLoop(question: string, options: AgentLoopOptions): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: question },
  ]

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const result = await chatCompletion({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      model: options.model,
      messages,
      tools: options.tools.schemas(),
      ...(options.signal ? { signal: options.signal } : {}),
    })

    const assistant: ChatMessage = {
      role: 'assistant',
      content: result.content,
      ...(result.toolCalls.length ? { toolCalls: result.toolCalls } : {}),
    }
    messages.push(assistant)

    if (result.toolCalls.length === 0) return result.content.trim()

    for (const call of result.toolCalls) {
      const output = await callTool(call, options)
      messages.push({ role: 'tool', content: output, toolCallId: call.id })
    }
  }

  throw new Error(`agent reached ${MAX_ROUNDS} rounds without a final answer`)
}

/** Execute one tool call, converting failures into model-readable text. */
async function callTool(call: ToolCall, options: AgentLoopOptions): Promise<string> {
  options.onToolCall?.(call.name, call.arguments)
  let output: string
  try {
    output = await options.tools.execute(call.name, call.arguments, options.signal)
  } catch (error) {
    output = `Tool error: ${error instanceof Error ? error.message : String(error)}`
  }
  options.onToolResult?.(call.name, output)
  return output
}
