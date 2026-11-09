// 来源：deepseek-ai/deepseek-harness packages/llm/llm/src/assistant-stream.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按 session 编译所需仅复制 AssistantStreamRecord 类型；未复制流式装配和读取实现。

import type { ToolCallId } from './brand.ts'
import type { StreamChunk } from './types.ts'

/** Lossless compact records embedded in durable Assistant attempt events. */
export type AssistantStreamRecord =
  | {
    readonly type: 'text-chunks'
    readonly time0: number
    readonly index: number
    readonly dt: readonly number[]
    readonly texts: readonly string[]
  }
  | {
    readonly type: 'reasoning-chunks'
    readonly time0: number
    readonly index: number
    readonly dt: readonly number[]
    readonly texts: readonly string[]
  }
  | {
    readonly type: 'tool-call-chunks'
    readonly time0: number
    readonly index: number
    readonly dt: readonly number[]
    readonly id: ToolCallId
    readonly name?: string
    readonly args: readonly string[]
  }
  | { readonly type: 'chunk'; readonly time: number; readonly chunk: StreamChunk }
