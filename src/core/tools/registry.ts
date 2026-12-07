import { Service, type Context } from '@deepseek-ai/cordis'
import type { ContentBlock, ToolSchema } from '../llm/index.ts'

/**
 * What a tool returns to the model.
 *
 * Most tools return text. A tool that produces model-visible non-text content,
 * such as `read_image`, returns blocks instead, so the image reaches the model
 * in the same turn.
 */
export type ToolOutput = string | readonly ContentBlock[]

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolRegistry
  }
}

/** One tool the model may call. */
export interface ToolDefinition {
  /** Function name used by the model; must be unique. */
  name: string
  /** What the tool does, written for the model. */
  description: string
  /** JSON Schema for the tool arguments. */
  parameters: Record<string, unknown>
  /**
   * Run the tool with already-parsed JSON arguments.
   *
   * Return text, or content blocks when the result is not plain text. Throw on
   * failure; the agent turns the error into a tool result so the model can
   * recover.
   */
  execute(args: unknown, signal?: AbortSignal): Promise<ToolOutput>
}

/**
 * Tool registry service (`ctx.tools`).
 *
 * Tool plugins register definitions here; the agent reads schemas and executes
 * calls without importing any concrete tool or provider.
 */
export class ToolRegistry extends Service {
  private readonly definitions = new Map<string, ToolDefinition>()

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /**
   * Register one tool.
   *
   * @returns a disposer that removes the tool again.
   */
  register(tool: ToolDefinition): () => void {
    if (this.definitions.has(tool.name)) {
      throw new Error(`tool already registered: ${tool.name}`)
    }
    this.definitions.set(tool.name, tool)
    return () => {
      if (this.definitions.get(tool.name) === tool) this.definitions.delete(tool.name)
    }
  }

  /** Provider-neutral tool declarations for the next model request. */
  schemas(): ToolSchema[] {
    return [...this.definitions.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
  }

  /**
   * Parse model-supplied JSON and execute one registered tool.
   *
   * @param name - tool name chosen by the model.
   * @param rawArguments - JSON string from the tool call.
   * @param signal - optional cancellation signal.
   */
  async execute(name: string, rawArguments: string, signal?: AbortSignal): Promise<ToolOutput> {
    const tool = this.definitions.get(name)
    if (!tool) throw new Error(`unknown tool: ${name}`)

    let args: unknown
    try {
      args = rawArguments.trim() ? JSON.parse(rawArguments) : {}
    } catch {
      throw new Error(`invalid JSON arguments for ${name}: ${rawArguments.slice(0, 200)}`)
    }

    return tool.execute(args, signal)
  }
}
