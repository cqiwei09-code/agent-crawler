import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@agent-crawler/tools/registry'
import { chatCompletion, type ChatMessage, type ToolCall } from './deepseek.ts'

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

/** Per-run hooks; used by the CLI to show progress. */
export interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, result: string) => void
}

const SYSTEM_PROMPT = `你是 Agent Crawler，一个聚焦的网络研究助手。

目标：围绕用户给出的主题，用工具完成检索、抓取、筛选和整理。

工作方式：
1. 先用 web_search 找候选来源；结果不足时换关键词或缩小主题再搜。
2. 用 web_fetch 打开最相关的页面阅读；只抓真正需要的页面，不要抓搜索结果页本身。
3. 当任务涉及本地文件时，用 read_file 读取指定路径。
4. 交叉核对关键事实，丢弃无关、重复或低质量的来源。
5. 最后用中文给出结论，并列出引用来源（标题 + URL）。

要求：不要编造来源或网页内容；工具失败时换来源或如实说明；回答简洁、按主题组织。`

/** Maximum assistant turns before the loop gives up. */
const MAX_ROUNDS = 8

/**
 * Agent service (`ctx.agent`): runs the model/tool turn loop.
 *
 * The loop is deliberately small — one non-streaming completion per turn,
 * tools executed in order, tool errors returned to the model as text.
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
    const prompt = topic.trim()
    if (!prompt) throw new Error('topic is required')
    if (!this.apiKey) throw new Error('DEEPSEEK_API_KEY is not set')

    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ]

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const result = await chatCompletion({
        apiKey: this.apiKey,
        baseURL: this.baseURL,
        model: this.model,
        messages,
        tools: this.ctx.tools.schemas(),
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
        const output = await this.callTool(call, options)
        messages.push({ role: 'tool', content: output, toolCallId: call.id })
      }
    }

    throw new Error(`agent reached ${MAX_ROUNDS} rounds without a final answer`)
  }

  /** Execute one tool call, converting failures into model-readable text. */
  private async callTool(call: ToolCall, options: RunOptions): Promise<string> {
    options.onToolCall?.(call.name, call.arguments)
    let output: string
    try {
      output = await this.ctx.tools.execute(call.name, call.arguments, options.signal)
    } catch (error) {
      output = `Tool error: ${error instanceof Error ? error.message : String(error)}`
    }
    options.onToolResult?.(call.name, output)
    return output
  }
}
