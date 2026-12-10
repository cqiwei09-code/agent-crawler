// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment/src/types.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按本项目需要复制：图片附件的引用、保存与限额类型；未复制文件附件和
// 请求版本（ImageRequestTarget / RequestImageAttachment）相关类型。

import type { ImageAttachmentRef, ImageMediaType } from '../../core/llm/types.ts'

export type { AttachmentId } from './brand.ts'
export type { ImageAttachmentRef, ImageMediaType }

/** Deployment-resolved limits used by upload admission. */
export interface ImageAttachmentLimits {
  maxImageBytes: number
  maxImagesPerMessage: number
  maxMessageImageBytes: number
  maxImagePixels: number
  /** Maximum intrinsic width and maximum intrinsic height in pixels for one image. */
  maxImageDimension: number
  mediaTypes: readonly ImageMediaType[]
}

/** Base64-encoded image upload accompanying one wire request. */
export interface EncodedImageAttachment {
  /** Declared media type, verified against the decoded bytes during admission. */
  mediaType: ImageMediaType
  /** Canonical base64 encoding of the image bytes. */
  data: string
  /** Optional display name; it is never interpreted as a path. */
  name?: string
}

/** Request to validate and durably commit one image. */
export interface SaveImageAttachment {
  data: Uint8Array
  /** Caller-declared media type, checked against fully decoded bytes. */
  mediaType: ImageMediaType
  /** Optional display name; it is never interpreted as a path. */
  name?: string
}

/** Stored image bytes returned after reference and digest verification. */
export interface StoredImageAttachment {
  ref: ImageAttachmentRef
  data: Uint8Array
}

/** Default limits, matching the upstream deployment defaults. */
export const DEFAULT_IMAGE_LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 65_535,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}
