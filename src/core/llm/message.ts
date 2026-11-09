// 来源：deepseek-ai/deepseek-harness packages/llm/llm/src/message.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按 session 编译所需复制消息来源与角色类型；未复制消息构造和冻结实现。

/** Message value types, identity, and immutable construction helpers. */

import type { MessageId, ToolCallId } from './brand.ts'
import type { ContentBlock } from './types.ts'

/** Provider/model identity and adapter-private replay data for an assistant message. */
export interface AssistantProviderMetadata {
  /** Provider route that produced the message. */
  provider: string
  /** Provider model id that produced the message. */
  model: string
  /**
   * Lossless-JSON adapter state needed to replay the provider response.
   * `LlmRuntime` exposes it to a target adapter only when that adapter instance
   * currently owns both this historical provider and the target provider.
   */
  replayState?: unknown
}

/** Required source of an assistant message produced by a routed model. */
export interface ModelMessageSource extends AssistantProviderMetadata {
  kind: 'model'
}

/** Required source of a tool-role message carrying one tool result. */
export interface ToolMessageSource {
  kind: 'tool'
  callId: ToolCallId
}

/** Required source of a system-role message produced by the system-prompt plugin. */
export interface SystemPromptMessageSource {
  kind: 'system-prompt'
}

/**
 * Where a message (or injected content) came from, in the harness's own
 * vocabulary. Merge-extensible sum type — each producer declares its own
 * `kind` in its own module; there is no shared catch-all `plugin` kind.
 * Model and tool sources answer their role messages; user messages carry any
 * producer's kind, and consumers fall through unknown kinds.
 */
export interface MessageSourceMap {
  user: { kind: 'user' }
  model: ModelMessageSource
  tool: ToolMessageSource
  'system-prompt': SystemPromptMessageSource
}

/** Any known message source, derived from {@link MessageSourceMap}; switch on `kind` and fall through unknowns (merge-extensible). */
export type MessageSource = MessageSourceMap[keyof MessageSourceMap]

/** Shared immutable fields of every conversation message. */
interface MessageBase {
  /** Stable identity preserved across every representation boundary. */
  readonly id: MessageId
  /** Exact model-facing blocks. */
  readonly content: readonly ContentBlock[]
  /** Required source fields supplied by the producer.
   * @persistenceSource user developer
   */
  readonly source: MessageSource
}

/** A rendered system prompt attributed to the system-prompt producer; empty content sends no prompt. */
export interface SystemMessage extends MessageBase {
  readonly role: 'system'
  readonly source: MessageSourceMap['system-prompt']
}

/** Incremental agent session changes in conversation order, currently tool additions and removals. */
export interface DeveloperMessage extends MessageBase {
  readonly role: 'developer'
}

/** A user-role specialization of the shared message representation. */
export interface UserMessage extends MessageBase {
  readonly role: 'user'
}

/** A model-produced assistant specialization of the shared message representation. */
export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant'
  readonly source: ModelMessageSource
}

/** A first-class tool-role message carrying the result of one tool invocation. */
export interface ToolResultMessage extends MessageBase {
  readonly role: 'tool'
  readonly source: ToolMessageSource
  /** Provider-issued id of the tool call this message answers. */
  readonly toolCallId: ToolCallId
  /** Whether the tool invocation failed. */
  readonly isError?: boolean
}

/**
 * The conversation messages persisted by Session, keyed by role. This map is
 * closed because every model-visible role must have a durable Session event
 * and an adapter projection.
 */
export interface MessageRoleMap {
  system: SystemMessage
  developer: DeveloperMessage
  user: UserMessage
  assistant: AssistantMessage
  tool: ToolResultMessage
}

/** Any persisted conversation message, discriminated by its `role`. */
export type Message = MessageRoleMap[keyof MessageRoleMap]
