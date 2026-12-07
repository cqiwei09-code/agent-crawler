// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment/src/error.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按本项目需要复制错误类型与常用错误码；未复制上游全部错误码。

/** Stable error codes surfaced to callers. */
export type AttachmentErrorCode =
  | 'INVALID_IMAGE'
  | 'INVALID_IMAGE_BASE64'
  | 'UNSUPPORTED_IMAGE_TYPE'
  | 'IMAGE_TOO_LARGE'
  | 'TOO_MANY_IMAGES'
  | 'IMAGES_TOO_LARGE'
  | 'INVALID_ATTACHMENT_REF'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_CORRUPTED'
  | 'ATTACHMENT_WRITE_FAILED'

/** One refused or failed attachment operation. */
export class AttachmentError extends Error {
  constructor(message: string, readonly code: AttachmentErrorCode) {
    super(message)
    this.name = 'AttachmentError'
  }
}

/** Whether a value is an {@link AttachmentError}. */
export function isAttachmentError(error: unknown): error is AttachmentError {
  return error instanceof AttachmentError
}
