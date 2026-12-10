// 来源：deepseek-ai/deepseek-harness packages/attachment/attachment-local/src/normalization.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按上游实现复制：确定性的提供方无关规范化（EXIF 旋转、sRGB、按预算缩放、
// 质量阶梯重编码、输出校验）；本项目适配仅限 import 路径与错误类。

/** Deterministic provider-independent image normalization. */

import type { Sharp } from 'sharp'
import sharpModule from 'sharp'
import { AttachmentError } from './error.ts'
import { detectImage, encodedAlphaIsCompatible } from './image.ts'
import type { DetectedImage } from './image.ts'
import type { ImageMediaType } from './types.ts'

/** Deployment-resolved policy for the persisted normalized attachment. */
export interface NormalizationPolicy {
  /** Total-pixel budget; larger sources are downscaled proportionally. */
  maxPixels: number
  /** Long-edge cap in pixels applied after the total-pixel budget, bounding extreme aspect ratios. */
  maxDimension: number
  /** Encoded-byte target for the quality ladder; the smallest ladder output is kept when no quality fits. */
  maxBytes: number
}

/** Normalized bytes beside the facts recorded by a durable reference. */
export interface NormalizedImage {
  data: Uint8Array
  mediaType: ImageMediaType
  width: number
  height: number
}

/** Shared quality ladder: spaced so each step buys a real size reduction. */
const IMAGE_ENCODING_QUALITIES = [85, 75, 60] as const

/** One ladder output carrying its complete bytes and exact facts. */
interface EncodedImage {
  data: Uint8Array
  mediaType: 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

/**
 * Whether bytes already satisfy the normalization requirements.
 *
 * A clean 8-bit sRGB single-frame image inside every limit passes through
 * byte-identically, so ordinary uploads are not re-encoded.
 */
export function canPassThroughNormalization(
  detected: DetectedImage,
  bytes: number,
  policy: NormalizationPolicy,
): boolean {
  return detected.mediaType !== 'image/gif'
    && !detected.animated
    && !detected.carriesMetadata
    && detected.depth === 'uchar'
    && detected.space === 'srgb'
    && bytes <= policy.maxBytes
    && detected.width * detected.height <= policy.maxPixels
    && Math.max(detected.width, detected.height) <= policy.maxDimension
}

/** Dimensions under the total-pixel budget, then the long-edge cap, without changing aspect ratio. */
function initialDimensions(
  detected: DetectedImage,
  policy: NormalizationPolicy,
): { width: number; height: number } {
  let width = detected.width
  let height = detected.height

  const pixels = width * height
  if (pixels > policy.maxPixels) {
    const scale = Math.sqrt(policy.maxPixels / pixels)
    width = Math.max(1, Math.floor(width * scale))
    height = Math.max(1, Math.floor(height * scale))
  }

  const longEdge = Math.max(width, height)
  if (longEdge > policy.maxDimension) {
    const scale = policy.maxDimension / longEdge
    width = Math.max(1, Math.floor(width * scale))
    height = Math.max(1, Math.floor(height * scale))
  }
  return { width, height }
}

/** Build one fixed-size, oriented, metadata-free sRGB pipeline from submitted bytes. */
function preparedPipeline(
  data: Uint8Array,
  width: number,
  height: number,
): Sharp {
  return sharpModule(data, { failOn: 'error', limitInputPixels: false })
    .rotate()
    .toColourspace('srgb')
    .resize({ width, height, fit: 'inside', withoutEnlargement: true })
}

async function encode(pipeline: Sharp, mediaType: EncodedImage['mediaType'], quality: number): Promise<EncodedImage> {
  const encoded = mediaType === 'image/webp'
    ? pipeline.webp({ quality, effort: 0 })
    : pipeline.jpeg({ quality })
  const { data, info } = await encoded.toBuffer({ resolveWithObject: true })
  return { data: new Uint8Array(data), mediaType, width: info.width, height: info.height }
}

/** Assert that a normalized output is an 8-bit sRGB/sRGBA single-frame image with matching facts. */
async function verifyNormalizedImage(
  image: NormalizedImage,
  expectedAlpha: boolean | undefined,
): Promise<NormalizedImage> {
  const detected = await detectImage(image.data)
  if (detected.mediaType !== image.mediaType
    || detected.width !== image.width
    || detected.height !== image.height
    || detected.animated
    || detected.carriesMetadata
    || detected.depth !== 'uchar'
    || detected.space !== 'srgb'
    || !encodedAlphaIsCompatible(expectedAlpha, detected)) {
    throw new AttachmentError(
      'Image normalization did not produce a single-frame 8-bit sRGB image with matching metadata.',
      'ATTACHMENT_WRITE_FAILED',
    )
  }
  return image
}

/**
 * Produce the persisted provider-independent normalized version of one fully
 * decoded source.
 *
 * The source passes through only when it is already clean, single-frame,
 * 8-bit sRGB/sRGBA, and inside every limit. Re-encoding never removes
 * transparency: sources with alpha become WebP, others become JPEG.
 */
export async function normalizeImage(
  data: Uint8Array,
  detected: DetectedImage,
  policy: NormalizationPolicy,
): Promise<NormalizedImage> {
  if (canPassThroughNormalization(detected, data.byteLength, policy)) {
    return { data, mediaType: detected.mediaType, width: detected.width, height: detected.height }
  }

  try {
    const { width, height } = initialDimensions(detected, policy)
    const pipeline = preparedPipeline(data, width, height)
    const mediaType = detected.hasAlpha ? 'image/webp' : 'image/jpeg'

    // Quality ladder: take the first output inside the byte target; if none
    // fits, keep the smallest so the caller still gets the best available.
    let smallest: EncodedImage | undefined
    for (const quality of IMAGE_ENCODING_QUALITIES) {
      const candidate = await encode(pipeline.clone(), mediaType, quality)
      if (smallest === undefined || candidate.data.byteLength < smallest.data.byteLength) {
        smallest = candidate
      }
      if (candidate.data.byteLength <= policy.maxBytes) {
        return await verifyNormalizedImage(
          { data: candidate.data, mediaType: candidate.mediaType, width: candidate.width, height: candidate.height },
          detected.hasAlpha,
        )
      }
    }

    if (smallest === undefined) {
      throw new AttachmentError('Image normalization produced no output.', 'ATTACHMENT_WRITE_FAILED')
    }
    return await verifyNormalizedImage(
      { data: smallest.data, mediaType: smallest.mediaType, width: smallest.width, height: smallest.height },
      detected.hasAlpha,
    )
  } catch (error) {
    if (error instanceof AttachmentError) throw error
    const source = detected.mediaType === 'image/png' && detected.depth !== 'uchar'
      ? `${detected.depth === 'ushort' ? '16-bit' : detected.depth} PNG`
      : `${detected.depth} ${detected.mediaType.slice('image/'.length).toUpperCase()}`
    throw new AttachmentError(
      `The ${source} could not be converted to the normalized 8-bit sRGB form.`,
      'ATTACHMENT_WRITE_FAILED',
    )
  }
}
