// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment-local/src/image.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目不引入 sharp：只从文件头读取格式与尺寸，不做解码和 EXIF 方向
// 校正。因此宽度和高度是编码尺寸，可能与查看器显示方向不同。
// shortcut: 只支持 PNG/JPEG/WebP/GIF 的文件头解析，需要 EXIF 方向或
// 像素级校验时再引入 sharp。

import type { ImageMediaType } from './types.ts'

/** Facts read from an image's file header. */
export interface DetectedImage {
  mediaType: ImageMediaType
  /** Encoded width in pixels (EXIF orientation not applied). */
  width: number
  /** Encoded height in pixels (EXIF orientation not applied). */
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** Read a big-endian unsigned 32-bit integer. */
function u32be(data: Uint8Array, offset: number): number {
  return ((data[offset] ?? 0) << 24) | ((data[offset + 1] ?? 0) << 16)
    | ((data[offset + 2] ?? 0) << 8) | (data[offset + 3] ?? 0)
}

/** Read a big-endian unsigned 16-bit integer. */
function u16be(data: Uint8Array, offset: number): number {
  return ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0)
}

/** Read a little-endian unsigned 16-bit integer. */
function u16le(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8)
}

/** Read a little-endian unsigned 24-bit integer. */
function u24le(data: Uint8Array, offset: number): number {
  return (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8) | ((data[offset + 2] ?? 0) << 16)
}

/** PNG: signature plus IHDR width/height. */
function detectPng(data: Uint8Array): DetectedImage | undefined {
  if (data.length < 24) return undefined
  if (!PNG_SIGNATURE.every((byte, index) => data[index] === byte)) return undefined
  if (String.fromCharCode(...data.subarray(12, 16)) !== 'IHDR') return undefined
  return { mediaType: 'image/png', width: u32be(data, 16), height: u32be(data, 20) }
}

/** GIF: signature plus logical screen width/height. */
function detectGif(data: Uint8Array): DetectedImage | undefined {
  if (data.length < 10) return undefined
  const header = String.fromCharCode(...data.subarray(0, 6))
  if (header !== 'GIF87a' && header !== 'GIF89a') return undefined
  return { mediaType: 'image/gif', width: u16le(data, 6), height: u16le(data, 8) }
}

/** WebP: RIFF container, then VP8 / VP8L / VP8X chunk. */
function detectWebp(data: Uint8Array): DetectedImage | undefined {
  if (data.length < 30) return undefined
  if (String.fromCharCode(...data.subarray(0, 4)) !== 'RIFF') return undefined
  if (String.fromCharCode(...data.subarray(8, 12)) !== 'WEBP') return undefined
  const chunk = String.fromCharCode(...data.subarray(12, 16))

  if (chunk === 'VP8X') {
    // Canvas size minus one, stored as two 24-bit little-endian values.
    return { mediaType: 'image/webp', width: u24le(data, 24) + 1, height: u24le(data, 27) + 1 }
  }
  if (chunk === 'VP8 ') {
    // Lossy: dimensions follow the 3-byte start code at offset 26.
    return {
      mediaType: 'image/webp',
      width: u16le(data, 26) & 0x3fff,
      height: u16le(data, 28) & 0x3fff,
    }
  }
  if (chunk === 'VP8L') {
    // Lossless: 14-bit width-1 and height-1 packed after the 0x2f signature.
    const bits = (data[21] ?? 0) | ((data[22] ?? 0) << 8) | ((data[23] ?? 0) << 16) | ((data[24] ?? 0) << 24)
    return {
      mediaType: 'image/webp',
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    }
  }
  return undefined
}

/**
 * Walk JPEG markers to the first Start-Of-Frame, then read its dimensions.
 *
 * Returns `undefined` for progressive or arithmetic-coded variants this parser
 * does not recognise.
 */
function detectJpeg(data: Uint8Array): DetectedImage | undefined {
  if (data.length < 4) return undefined
  if (data[0] !== 0xff || data[1] !== 0xd8) return undefined

  let offset = 2
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) return undefined
    const marker = data[offset + 1] ?? 0
    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = u16be(data, offset + 2)
    if (length < 2) return undefined
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC).
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isStartOfFrame) {
      return {
        mediaType: 'image/jpeg',
        height: u16be(data, offset + 5),
        width: u16be(data, offset + 7),
      }
    }
    offset += 2 + length
  }
  return undefined
}

/**
 * Detect the format and encoded dimensions of one image.
 *
 * The declared media type is not trusted; the header decides.
 * @param data - encoded image bytes.
 * @returns detected facts, or `undefined` when the format is unsupported.
 */
export function detectImage(data: Uint8Array): DetectedImage | undefined {
  return detectPng(data) ?? detectJpeg(data) ?? detectWebp(data) ?? detectGif(data)
}
