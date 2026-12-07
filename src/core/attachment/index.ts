// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment/src/index.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按本项目需要复制附件 seam：saveImage / readImage / admitEncodedImages 与
// 批量校验；未复制文件附件、提示词准入和请求图片投影。
//
// 设计要点（与上游一致）：会话事件只存 ImageAttachmentRef，字节留在存储里；
// 引用是内容寻址的不透明 ID，不含路径或 base64。

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { AttachmentId } from './brand.ts'
import { AttachmentError } from './error.ts'
import { detectImage } from './image.ts'
import { normalizeImage } from './normalization.ts'
import type { NormalizationPolicy } from './normalization.ts'
import { DEFAULT_IMAGE_LIMITS } from './types.ts'

/**
 * Default normalization targets, matching upstream: stored images are bounded
 * to 2048x2048 pixels, an 8192 long edge, and 4 MiB encoded.
 */
const DEFAULT_NORMALIZATION_POLICY: NormalizationPolicy = {
  maxPixels: 2048 * 2048,
  maxDimension: 8192,
  maxBytes: 4 * 1024 * 1024,
}
import type {
  EncodedImageAttachment,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from './types.ts'

export { AttachmentId } from './brand.ts'
export { AttachmentError, isAttachmentError } from './error.ts'
export type { AttachmentErrorCode } from './error.ts'
export { detectImage, probeImage } from './image.ts'
export type { DetectedImage } from './image.ts'
export { canPassThroughNormalization, normalizeImage } from './normalization.ts'
export type { NormalizationPolicy, NormalizedImage } from './normalization.ts'
export { DEFAULT_IMAGE_LIMITS } from './types.ts'
export type {
  EncodedImageAttachment,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageMediaType,
  SaveImageAttachment,
  StoredImageAttachment,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    attachments: AttachmentStore
  }
}

/** Content address of one image's exact bytes. */
function digest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Keep only the leaf name, dropping separators and control characters. */
function displayName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  const clean = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255)
  return clean === '' ? undefined : clean
}

/** Validate one image and return its verified reference facts. */
async function inspect(
  input: SaveImageAttachment,
  limits: ImageAttachmentLimits,
  policy: NormalizationPolicy,
): Promise<{ ref: ImageAttachmentRef; data: Uint8Array }> {
  if (input.data.byteLength === 0) {
    throw new AttachmentError('Image is empty.', 'INVALID_IMAGE')
  }
  if (input.data.byteLength > limits.maxImageBytes) {
    throw new AttachmentError('Image exceeds the per-image byte limit.', 'IMAGE_TOO_LARGE')
  }

  const detected = await detectImage(input.data, {
    maxPixels: limits.maxImagePixels,
    maxDimension: limits.maxImageDimension,
  })
  if (detected.mediaType !== input.mediaType) {
    throw new AttachmentError(
      `Declared media type ${input.mediaType} does not match the bytes (${detected.mediaType}).`,
      'INVALID_IMAGE',
    )
  }
  if (!limits.mediaTypes.includes(detected.mediaType)) {
    throw new AttachmentError(`Media type ${detected.mediaType} is not enabled.`, 'UNSUPPORTED_IMAGE_TYPE')
  }
  if (detected.width === 0 || detected.height === 0) {
    throw new AttachmentError('Image has no dimensions.', 'INVALID_IMAGE')
  }

  // Store the normalized form, not the submitted bytes: this is what every
  // later model request sends, so it must be bounded and provider-neutral.
  const normalized = await normalizeImage(input.data, detected, policy)
  const ref: ImageAttachmentRef = {
    attachmentId: AttachmentId(`sha256:${digest(normalized.data)}`),
    mediaType: normalized.mediaType,
    bytes: normalized.data.byteLength,
    width: normalized.width,
    height: normalized.height,
  }
  const name = displayName(input.name)
  return { ref: name === undefined ? ref : { ...ref, name }, data: normalized.data }
}

/** Whether a value is a non-negative safe integer. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Durable attachment seam (`ctx.attachments`).
 *
 * The base class validates bytes and batch limits; a backend implements where
 * the bytes live. Session events store only the returned references.
 */
export abstract class AttachmentStore extends Service {
  readonly limits: ImageAttachmentLimits
  readonly normalization: NormalizationPolicy

  constructor(
    ctx: Context,
    limits: ImageAttachmentLimits = DEFAULT_IMAGE_LIMITS,
    normalization: NormalizationPolicy = DEFAULT_NORMALIZATION_POLICY,
  ) {
    super(ctx, 'attachments')
    this.limits = limits
    this.normalization = normalization
  }

  /** Refuse a batch that breaks the count or aggregate-byte limit. */
  private assertBatch(images: readonly SaveImageAttachment[]): void {
    if (images.length > this.limits.maxImagesPerMessage) {
      throw new AttachmentError('Image batch exceeds the configured image-count limit.', 'TOO_MANY_IMAGES')
    }
    const total = images.reduce((sum, image) => sum + image.data.byteLength, 0)
    if (total > this.limits.maxMessageImageBytes) {
      throw new AttachmentError('Image batch exceeds the aggregate image-byte limit.', 'IMAGES_TOO_LARGE')
    }
  }

  /**
   * Validate and commit a batch of images in caller order.
   * @param images - images to validate and store.
   * @returns durable references in the same order.
   */
  async saveImages(images: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> {
    this.assertBatch(images)
    // Validate and normalize every image before storing any, so a refused
    // batch stores nothing.
    const prepared: Array<{ ref: ImageAttachmentRef; data: Uint8Array }> = []
    for (const image of images) {
      prepared.push(await inspect(image, this.limits, this.normalization))
    }
    const saved: ImageAttachmentRef[] = []
    for (const item of prepared) {
      saved.push(await this.saveImage({ data: item.data, mediaType: item.ref.mediaType }, item.ref))
    }
    return saved
  }

  /**
   * Validate and commit one image.
   * @param image - image to validate and store.
   * @returns the durable reference.
   */
  async saveImageValidated(image: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return (await this.saveImages([image]))[0] as ImageAttachmentRef
  }

  /** Store one already-validated image and publish its reference. */
  abstract saveImage(input: SaveImageAttachment, ref: ImageAttachmentRef): Promise<ImageAttachmentRef>

  /** Read one image and verify it matches the supplied reference. */
  abstract readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>
}

/**
 * Decode one canonical base64 upload and validate it.
 *
 * Non-canonical base64 (padding or alphabet differences) is rejected so the
 * stored bytes always re-encode to the caller's exact string.
 */
export async function admitEncodedImages(
  attachments: AttachmentStore,
  images: readonly EncodedImageAttachment[],
): Promise<readonly ImageAttachmentRef[]> {
  const decoded: SaveImageAttachment[] = images.map((image) => {
    const decoded = Buffer.from(image.data, 'base64')
    const data = new Uint8Array(decoded)
    if (image.data.length === 0 || decoded.toString('base64') !== image.data) {
      throw new AttachmentError('Image upload is not canonical base64.', 'INVALID_IMAGE_BASE64')
    }
    return {
      data,
      mediaType: image.mediaType,
      ...(image.name === undefined ? {} : { name: image.name }),
    }
  })
  return attachments.saveImages(decoded)
}

/** Whether a stored byte length matches the reference. */
export function refMatchesBytes(ref: ImageAttachmentRef, data: Uint8Array): boolean {
  return isCount(ref.bytes) && ref.bytes === data.byteLength && String(ref.attachmentId) === `sha256:${digest(data)}`
}
