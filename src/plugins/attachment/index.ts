// 附件 seam 与本地存储的公共入口。

export { AttachmentId } from './brand.ts'
export { AttachmentError, isAttachmentError } from './error.ts'
export type { AttachmentErrorCode } from './error.ts'
export { detectImage, probeImage } from './image.ts'
export type { DetectedImage } from './image.ts'
export { canPassThroughNormalization, normalizeImage } from './normalization.ts'
export type { NormalizationPolicy, NormalizedImage } from './normalization.ts'
export { AttachmentStore, admitEncodedImages, refMatchesBytes } from './seam.ts'
export { DEFAULT_IMAGE_LIMITS } from './types.ts'
export { LocalAttachmentStore } from './store.ts'
export type { Config as AttachmentConfig } from './store.ts'
export type {
  EncodedImageAttachment,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageMediaType,
  SaveImageAttachment,
  StoredImageAttachment,
} from './types.ts'
