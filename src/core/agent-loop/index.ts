// 参考：deepseek-ai/deepseek-harness packages/core/agent-loop/src/agent.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只实现最小闭环：非流式请求、按顺序执行工具、把结果写回 session
// 并继续下一轮。会话可以跨多个问题复用同一 session。未复制 inbox、
// turn queue、重试、流式事件和 scope。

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
import type { Session } from '../session/index.ts'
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

/** Selected provider/model route for a session. */
export interface AgentRoute {
  provider: string
  model: string
}

/** One loop request: the question plus the selected provider/model route. */
export interface AgentLoopRequest extends RunOptions, AgentRoute {}

/** A live session that answers one or more questions with shared history. */
export interface AgentConversation {
  /** Ask one question; earlier questions and answers stay model-visible. */
  ask(question: string, options?: RunOptions): Promise<string>
  /** Detach the session. Later `ask` calls reject. */
  close(): void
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
 * A conversation owns one session and records the prompt/user input, then
 * appends one assistant message per request and one tool result per executed
 * call. Message history is always derived from that log, never held separately.
 */
export class AgentLoop extends Service {
  static readonly inject = ['llm', 'tools', 'systemPrompt', 'sessions']

  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
  }

  /**
   * Open a conversation backed by one live session.
   *
   * @param route - provider/model used by every question in the conversation.
   * @returns a conversation; callers must `close()` it when done.
   */
  open(route: AgentRoute): AgentConversation {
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
      session.append('request/header', {
        header: {
          config: { provider: route.provider, model: route.model },
          ...(tools.length === 0 ? {} : { tools }),
        },
        reason: 'initial',
      })
    } catch (error) {
      detach()
      throw error
    }

    let turn = 0
    let closed = false
    return {
      ask: async (question, options = {}) => {
        if (closed) throw new Error('conversation is closed')
        const input = question.trim()
        if (!input) throw new Error('question is required')
        // shortcut: 工具集在会话开始时固定，后续问题不再比较 header；
        // 注册表需要动态变化时，升级为按请求比较并追加 request/header。
        return this.runTurn(session, ++turn, input, route, options)
      },
      close: () => {
        if (closed) return
        closed = true
        detach()
      },
    }
  }

  /**
   * Research one question in a fresh session, then release it.
   *
   * @param question - trimmed user input.
   * @param options - provider/model route, cancellation, and progress hooks.
   * @returns the final assistant text.
   */
  async run(question: string, options: AgentLoopRequest): Promise<string> {
    const conversation = this.open(options)
    try {
      return await conversation.ask(question, options)
    } finally {
      conversation.close()
    }
  }

  /** Run one user turn through model/tool rounds inside a session. */
  private async runTurn(
    session: Session,
    turn: number,
    question: string,
    route: AgentRoute,
    options: RunOptions,
  ): Promise<string> {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: question }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const tools = this.ctx.tools.schemas()

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      options.signal?.throwIfAborted()

      const result = await this.ctx.llm.complete({
        provider: route.provider,
        model: route.model,
        messages: session.deriveMessages(),
        ...(tools.length === 0 ? {} : { tools }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })

      session.append('assistant/message', {
        turn,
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
          turn,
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
          turn,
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

    throw new Error(`agent reached ${MAX_ROUNDS} rounds without a final answer`)
  }
}
