// 来源：deepseek-ai/deepseek-harness packages/session/session-persistence/src/revision.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按上游实现复制；本项目适配仅限 import 路径（本地 support/brand）。

/** Opaque revision identity for lightweight persistence observations. */

import type { Branded } from '../support/brand.ts'

/**
 * Backend-owned token that identifies both one storage source and one revision
 * of a persisted session log.
 */
export type SessionPersistenceRevision = Branded<'SessionPersistenceRevision'>

/**
 * Brand a backend revision for the provider-neutral persistence contract.
 * @param value - backend-owned opaque revision representation.
 * @returns the same runtime string with persistence-revision identity.
 */
export function SessionPersistenceRevision(value: string): SessionPersistenceRevision {
  return value as SessionPersistenceRevision
}
