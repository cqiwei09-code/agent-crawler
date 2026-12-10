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
  ImageAttachmentRef,
  ToolCallBlock,
  ToolSchema,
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

/** Per-ask options: progress hooks plus optional images attached to the prompt. */
export interface AskOptions extends RunOptions {
  /** Image references to attach to this user message, in order. */
  images?: readonly ImageAttachmentRef[]
}

/** Per-run hooks; used by the CLI and bench runner to show or trace progress. */
export interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string, callId: string) => void
  onToolResult?: (name: string, result: string, callId: string) => void
  /** Override the per-turn round cap; the loop default applies when omitted. */
  maxRounds?: number
  /** Soft Unix-ms deadline after which no further tool rounds are started. */
  deadlineMs?: number
  /** When true, request one final tool-free synthesis answer upon hitting maxRounds or deadlineMs. */
  synthesizeOnLimit?: boolean
}

/** Selected provider/model route for a session. */
export interface AgentRoute {
  provider: string
  model: string
}

/** A live session that answers one or more questions with shared history. */
export interface AgentConversation {
  /** Ask one question; earlier questions and answers stay model-visible. */
  ask(question: string, options?: AskOptions): Promise<string>
  /** Detach the session. Later `ask` calls reject. */
  close(): void
}

/** Maximum assistant turns before the loop gives up. */
const MAX_ROUNDS = 24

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
        // shortcut: 工具集在会话开始时固定，后续问题复用同一组 schema。
        return this.runTurn(session, ++turn, input, route, options, tools)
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
  async run(question: string, options: AskOptions & AgentRoute): Promise<string> {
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
    options: AskOptions,
    tools: readonly ToolSchema[],
  ): Promise<string> {
    const images = options.images ?? []
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: question },
        ...images.map((attachment) => ({ type: 'image' as const, attachment })),
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const maxRounds = options.maxRounds ?? MAX_ROUNDS
    for (let round = 1; round <= maxRounds; round++) {
      options.signal?.throwIfAborted()
      if (round > 1 && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        break
      }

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
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      }, { surfaceOp: 'append' })

      const calls = toolCallsOf(result.message)
      if (calls.length === 0) return textOf(result.message.content).trim()

      // Run the calls of one assistant turn concurrently. Independent tool
      // calls (for example several read_image or web_fetch calls) would
      // otherwise serialize, and the model already asked for all of them.
      // Logs are still appended in call order, so replay stays deterministic.
      const outcomes = await Promise.all(calls.map(async (call) => {
        options.onToolCall?.(call.name, call.arguments, call.id)
        let content: readonly ContentBlock[]
        let isError = false
        let preview = ''
        try {
          const output = await this.ctx.tools.execute(call.name, call.arguments, options.signal)
          if (typeof output === 'string') {
            content = [{ type: 'text', text: output }]
            preview = output
          } else {
            // Non-text output (for example an image) reaches the model as blocks.
            content = output
            preview = `[${output.map((block) => block.type).join(', ')}]`
          }
        } catch (error) {
          isError = true
          preview = `Tool error: ${error instanceof Error ? error.message : String(error)}`
          content = [{ type: 'text', text: preview }]
        }
        return { call, content, isError, preview }
      }))

      for (const { call, content, isError, preview } of outcomes) {
        session.append('tool/call', {
          turn,
          step: round,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
        })
        session.append('tool/result', {
          turn,
          step: round,
          message: createToolResultMessage({
            callId: call.id,
            content,
            isError,
          }),
        }, { surfaceOp: 'append' })
        options.onToolResult?.(call.name, preview, call.id)
      }
    }

    if (options.synthesizeOnLimit === true) {
      options.signal?.throwIfAborted()
      session.append('user/message', createUserMessage({
        content: [{
          type: 'text',
          text: '已达到检索轮数或时间预算上限，请立即停止调用工具，直接基于已获取的证据给出准确、简短的最终答案。',
        }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const synthesis = await this.ctx.llm.complete({
        provider: route.provider,
        model: route.model,
        messages: session.deriveMessages(),
        ...(tools.length === 0 ? {} : { tools, toolChoice: 'none' as const }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      session.append('assistant/message', {
        turn,
        step: maxRounds + 1,
        message: synthesis.message,
        ...(synthesis.usage === undefined ? {} : { usage: synthesis.usage }),
      }, { surfaceOp: 'append' })
      const finalText = textOf(synthesis.message.content).trim()
      if (finalText.length > 0) return finalText
    }

    throw new Error(`agent reached ${maxRounds} rounds without a final answer`)
  }
}
