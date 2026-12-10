// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment/src/brand.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按本项目需要复制：AttachmentId 品牌类型；未复制 ImageVariantId。

import type { Branded } from '../../core/support/brand.ts'

/** Opaque content-addressed identifier for one immutable attachment object. */
export type AttachmentId = Branded<'AttachmentId'>

/**
 * Brand a validated storage identifier.
 * @param value - backend-produced opaque identifier.
 * @returns the branded identifier.
 */
export function AttachmentId(value: string): AttachmentId {
  return value as AttachmentId
}
