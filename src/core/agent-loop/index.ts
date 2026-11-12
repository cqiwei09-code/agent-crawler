// 参考：deepseek-ai/deepseek-harness packages/core/agent-loop/src/agent.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只实现最小闭环：一次非流式请求、按顺序执行工具、把结果写回
// session 并继续下一轮。未复制 inbox、turn queue、重试、流式事件和 scope。

import { Service, type Context } from '@deepseek-ai/cordis'
import {
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../llm/index.ts'
import type {
  AssistantMessage,
  ContentBlock,
  ToolCallBlock,
} from '../llm/index.ts'
import type {} from '../session/index.ts'
import type {} from '../system-prompt/index.ts'
import type {} from '../tools/registry.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}

/** Per-run hooks; used by the CLI to show progress. */
export interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, result: string) => void
}

/** One loop request: the question plus the selected provider/model route. */
export interface AgentLoopRequest extends RunOptions {
  provider: string
  model: string
}

/** Maximum assistant turns before the loop gives up. */
const MAX_ROUNDS = 8

/** Visible text of one assistant message. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** Keep only the tool calls the model requested. */
function toolCallsOf(message: AssistantMessage): ToolCallBlock[] {
  return message.content.filter((block): block is ToolCallBlock => block.type === 'tool-call')
}

/**
 * Minimal event-sourced turn loop (`ctx.agentLoop`).
 *
 * A run creates a session, records the prompt/user input, then appends one
 * assistant message per request and one tool result per executed call. Message
 * history is always derived from that log, never held separately.
 */
export class AgentLoop extends Service {
  static readonly inject = ['llm', 'tools', 'systemPrompt', 'sessions']

  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
  }

  /**
   * Research one question through model/tool turns.
   *
   * @param question - trimmed user input.
   * @param options - provider/model route, cancellation, and progress hooks.
   * @returns the final assistant text.
   */
  async run(question: string, options: AgentLoopRequest): Promise<string> {
    const systemPrompt = this.ctx.systemPrompt.render()
    const tools = this.ctx.tools.schemas()
    const session = this.ctx.sessions.prepare()
    const detach = this.ctx.sessions.enter(session)

    try {
      this.ctx.sessions.announce(session)

      session.append('system/message', {
        turn: 1,
        step: 0,
        message: createSystemMessage(systemPrompt),
      }, { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: question }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('request/header', {
        header: {
          config: { provider: options.provider, model: options.model },
          ...(tools.length === 0 ? {} : { tools }),
        },
        reason: 'initial',
      })

      for (let round = 1; round <= MAX_ROUNDS; round++) {
        options.signal?.throwIfAborted()

        const result = await this.ctx.llm.complete({
          provider: options.provider,
          model: options.model,
          messages: session.deriveMessages(),
          ...(tools.length === 0 ? {} : { tools }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })

        session.append('assistant/message', {
          turn: 1,
          step: round,
          message: result.message,
          stream: [],
          ...(result.usage === undefined ? {} : { usage: result.usage }),
        }, { surfaceOp: 'append' })

        const calls = toolCallsOf(result.message)
        if (calls.length === 0) return textOf(result.message.content).trim()

        for (const call of calls) {
          options.onToolCall?.(call.name, call.arguments)
          session.append('tool/call', {
            turn: 1,
            step: round,
            callId: call.id,
            name: call.name,
            arguments: call.arguments,
          })

          let output: string
          let isError = false
          try {
            output = await this.ctx.tools.execute(call.name, call.arguments, options.signal)
          } catch (error) {
            isError = true
            output = `Tool error: ${error instanceof Error ? error.message : String(error)}`
          }

          session.append('tool/result', {
            turn: 1,
            step: round,
            message: createToolResultMessage({
              callId: call.id,
              content: [{ type: 'text', text: output }],
              isError,
            }),
          }, { surfaceOp: 'append' })
          options.onToolResult?.(call.name, output)
        }
      }
    } finally {
      detach()
    }

    throw new Error(`agent reached ${MAX_ROUNDS} rounds without a final answer`)
  }
}
