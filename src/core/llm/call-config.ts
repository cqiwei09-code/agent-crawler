// 来源：deepseek-ai/deepseek-harness packages/llm/llm/src/call-config.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按 session 编译所需复制调用配置、适配器默认值和相等比较；
// 未复制 GenerateOptions 标记和 ConfigureCall。

/**
 * Conversation call configuration and equality helpers. Provider routing,
 * model, reasoning effort, and token limits are request-header state that can
 * affect cache reuse; the loop logs changed snapshots instead of allowing
 * silent per-call drift.
 * @module dsh-llm/call-config
 */

import type { ReasoningEffortId } from './brand.ts'

/** Concrete generation settings; omitted controls use the selected route's defaults. */
export interface LlmCallControls {
  reasoningEffort?: ReasoningEffortId
  maxTokens?: number
}

/**
 * Provider, model, reasoning effort, and generation settings of one
 * conversation's requests. The loop builds requests from the logged header
 * rather than accepting these per call.
 */
export interface LlmCallConfig extends LlmCallControls {
  provider: string
  model: string
}

/**
 * Effective config fields supplied by exact-model adapter resolution rather
 * than by the caller's request proposal.
 */
export interface LlmCallConfigAdapterDefaults {
  reasoningEffort?: true
  maxTokens?: true
}

/**
 * Field-wise equality over {@link LlmCallConfig} — the comparison a caller
 * runs to decide whether a proposed configuration is a real change (worth a
 * logged header snapshot) or the held one restated.
 * @param a - one configuration.
 * @param b - the other.
 * @returns whether every field matches.
 */
export function callConfigEquals(a: LlmCallConfig, b: LlmCallConfig): boolean {
  return a.provider === b.provider
    && a.model === b.model
    && a.reasoningEffort === b.reasoningEffort
    && a.maxTokens === b.maxTokens
}
