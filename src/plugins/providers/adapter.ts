/**
 * Provider plugin contract.
 *
 * The shared types live in Core so plugins depend on Core, not the other way
 * around. Provider implementations import from this file.
 */
export type { LlmAdapter, LlmCompletion, LlmRequest } from '../../core/llm/runtime.ts'
