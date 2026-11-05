/**
 * Agent service (`ctx.agent`). Reference: DeepSeek Harness
 * `packages/core/agent/src/index.ts`; this is the project's own small service,
 * not upstream code.
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '../tools/registry.ts'
import { runAgentLoop, type RunOptions } from '../agent-loop/index.ts'
import { SYSTEM_PROMPT } from '../system-prompt/index.ts'

export type { RunOptions } from '../agent-loop/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agent: AgentService
  }
}

/** Configuration accepted by the agent plugin. */
export interface Config {
  /** DeepSeek model id used for the turn loop. */
  model?: string
  /** DeepSeek API base URL; `/chat/completions` is appended. */
  baseURL?: string
  /** DeepSeek API key; may also be supplied only when the agent runs. */
  apiKey?: string
}

/**
 * Agent service: resolves configuration and starts the model/tool loop.
 *
 * The concrete loop lives in `core/agent-loop`; this service only exposes it
 * through `ctx.agent`.
 */
export class AgentService extends Service {
  static readonly inject = ['tools']

  /** Resolved model id. */
  readonly model: string
  /** Resolved API base URL. */
  readonly baseURL: string

  private readonly apiKey: string | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'agent')
    this.model = config.model ?? 'deepseek-flash'
    this.baseURL = config.baseURL ?? 'https://api.deepseek.com'
    this.apiKey = config.apiKey
  }

  /** One-line readiness summary for diagnostics. */
  status(): string {
    return `model=${this.model} base=${this.baseURL} key=${this.apiKey ? 'set' : 'missing'}`
  }

  /**
   * Research one topic and return the final answer.
   *
   * @param topic - the user's research topic.
   * @param options - cancellation and progress hooks.
   */
  async run(topic: string, options: RunOptions = {}): Promise<string> {
    const question = topic.trim()
    if (!question) throw new Error('topic is required')
    if (!this.apiKey) throw new Error('DEEPSEEK_API_KEY is not set')

    return runAgentLoop(question, {
      apiKey: this.apiKey,
      baseURL: this.baseURL,
      model: this.model,
      systemPrompt: SYSTEM_PROMPT,
      tools: this.ctx.tools,
      ...options,
    })
  }
}
