// 来源：deepseek-ai/deepseek-harness packages/llm/llm/src/types.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按 session 编译所需复制：消息内容、结束原因、Token 和工具声明；
// 未复制附件块、Provider/路由元数据、请求参数与 GenerateOptions。

/**
 * Canonical provider-neutral message vocabulary for the loop, session log, and
 * plugins. Adapters alone translate provider wire messages; mapped interfaces
 * make the content, source, and finish unions extensible.
 */

import type { ToolCallId } from './brand.ts'

/**
 * Raster image formats accepted for model input.
 *
 * Declared here because ImageBlock is part of the message vocabulary; the
 * attachment plugin imports this type rather than the other way round.
 */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/**
 * Durable, serializable reference to one immutable normalized image.
 *
 * The message carries a reference, never bytes, a filesystem path, or a
 * provider URL, so the session log stays replayable. Reference:
 * deepseek-harness `packages/attachment/attachment/src/types.ts`,
 * dsh-v0.2.2-rc.1, MIT.
 */
export interface ImageAttachmentRef {
  /** Opaque storage identifier; never a filesystem path or bearer URL. */
  attachmentId: string
  /** Media type verified from the stored bytes. */
  mediaType: ImageMediaType
  /** Exact encoded byte length. */
  bytes: number
  /** Intrinsic encoded width in pixels. */
  width: number
  /** Intrinsic encoded height in pixels. */
  height: number
  /** Optional display name stripped of local path information. */
  name?: string
}

/** Plain text visible to the end user. */
export interface TextBlock {
  type: 'text'
  text: string
}

/** A tool invocation requested by the model. */
export interface ToolCallBlock {
  type: 'tool-call'
  /** Provider-issued call id; correlates with the matching tool result. */
  id: ToolCallId
  name: string
  /** Raw JSON string as produced by the model. */
  arguments: string
}

/**
 * An image the model can see.
 *
 * The block carries a durable reference owned by `ctx.attachments`, never
 * bytes, a filesystem path, or a provider URL, so the session log stays
 * replayable and portable. Reference: deepseek-harness
 * `packages/llm/llm/src/types.ts` (`ImageBlock`), dsh-v0.2.2-rc.1, MIT.
 */
export interface ImageBlock {
  type: 'image'
  /** Immutable bytes and intrinsic display metadata owned by the attachment service. */
  attachment: ImageAttachmentRef
}

/**
 * Merge-extensible content blocks keyed by `type`. New core blocks must land
 * with adapter, UI, and compaction support.
 *
 * 本项目仅复制当前闭环使用的块；上游的 file 块依赖附件模块，暂不纳入。
 */
export interface ContentBlockMap {
  'text': TextBlock
  'tool-call': ToolCallBlock
  'image': ImageBlock
}

/** The block `type` tag vocabulary; widens as plugins add entries to {@link ContentBlockMap}. */
export type ContentBlockType = keyof ContentBlockMap
/** Any known content block, derived from {@link ContentBlockMap}; switch on `type` and fall through unknowns (merge-extensible). */
export type ContentBlock = ContentBlockMap[ContentBlockType]

/**
 * Why a model response stopped.
 * Merge-extensible so adapters can surface provider-specific reasons.
 */
export interface FinishReasonMap {
  'stop': { kind: 'stop' }
  'tool-calls': { kind: 'tool-calls' }
  'max-tokens': { kind: 'max-tokens' }
}

/** Any known finish reason, derived from {@link FinishReasonMap}; switch on `kind` and fall through unknowns (merge-extensible). */
export type FinishReason = FinishReasonMap[keyof FinishReasonMap]

/**
 * Token accounting for one model call (cache fields are optional).
 *
 * Counts are DISJOINT: `inputTokens` is uncached input only; cached input is
 * reported separately as `cacheReadTokens`/`cacheWriteTokens` (billed input =
 * sum of the three). Adapters whose providers fold cache hits into a total
 * prompt count (DeepSeek's `prompt_tokens`) subtract them out.
 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /**
   * Exact full-call total including aggregate prompt and output tokens.
   *
   * Adapters preserve a provider total or derive it from authoritative
   * aggregate prompt/output counters; they omit it when unavailable or
   * inconsistent.
   */
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/**
 * JSON-schema description of a tool, as sent to the model.
 *
 * Declared here (not in dsh-tools) because it is part of {@link GenerateOptions};
 * dsh-tools' ToolDefinition and dsh-system-prompt's PromptAssembly both import
 * it from this package.
 */
export interface ToolSchema {
  name: string
  description: string
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>
}
