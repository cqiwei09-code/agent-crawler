/**
 * Agent service (`ctx.agent`). Reference: DeepSeek Harness
 * `packages/core/agent/src/index.ts`; this is the project's own small service,
 * not upstream code.
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { AgentConversation, RunOptions } from '../agent-loop/index.ts'

export type { AgentConversation, RunOptions } from '../agent-loop/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agent: AgentService
  }
}

/** Configuration accepted by the agent plugin. */
export interface Config {
  /** Registered LLM provider route. */
  provider?: string
  /** Model id used for the turn loop. */
  model?: string
}

/**
 * Agent service: holds the selected route and delegates to `ctx.agentLoop`.
 *
 * The loop, session log, LLM service, and tool registry stay as separate
 * Cordis services; this class is only the user-facing agent entry point.
 */
export class AgentService extends Service {
  static readonly inject = ['agentLoop']

  /** Resolved provider route. */
  readonly provider: string
  /** Resolved model id. */
  readonly model: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'agent')
    this.provider = config.provider ?? 'deepseek'
    this.model = config.model ?? 'deepseek-flash'
  }

  /** One-line readiness summary for diagnostics. */
  status(): string {
    return `provider=${this.provider} model=${this.model}`
  }

  /**
   * Research one topic in a fresh session and return the final answer.
   *
   * @param topic - the user's research topic.
   * @param options - cancellation and progress hooks.
   */
  async run(topic: string, options: RunOptions = {}): Promise<string> {
    const question = topic.trim()
    if (!question) throw new Error('topic is required')

    return this.ctx.agentLoop.run(question, {
      provider: this.provider,
      model: this.model,
      ...options,
    })
  }

  /**
   * Open a conversation on the configured route, keeping history across asks.
   *
   * @returns a conversation; callers must `close()` it when done.
   */
  open(): AgentConversation {
    return this.ctx.agentLoop.open({
      provider: this.provider,
      model: this.model,
    })
  }
}
