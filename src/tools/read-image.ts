// 工具层：把本地图片或图片 URL 转成 ImageBlock，交给附件服务持久化。
// 与上游一致：会话只存引用，字节留在存储里。

import { readFile as readFileAsync, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { detectImage } from '../plugins/attachment/index.ts'
import type { ImageMediaType } from '../plugins/attachment/index.ts'
import type { ImageAttachmentRef } from '../core/llm/index.ts'

const attachedImages = new Map<number, ImageAttachmentRef>()

/** Register 1-based attached images for the active bench/CLI turn so `read_image("附件 1")` resolves directly. */
export function registerAttachedImages(images: readonly ImageAttachmentRef[]): () => void {
  attachedImages.clear()
  images.forEach((ref, i) => attachedImages.set(i + 1, ref))
  return () => { attachedImages.clear() }
}

/**
 * Match an attachment reference: `附件 1`, `attachment`, `image 2`, `图片`.
 *
 * The index is optional on purpose: models routinely pass a bare
 * `attachment` when the prompt carries a single image, and the earlier strict
 * `<label> <digits>` form sent those calls down the local-path branch, where
 * they failed with ENOENT instead of returning the image already attached to
 * the message.
 */
const ATTACHED_REF_PATTERN = /(?:^|[\\/])(?:附件|图片|attachment|image|img)\s*(\d+)?$/i

function lookupAttachedImage(value: string): { index: number; ref: ImageAttachmentRef } | undefined {
  if (attachedImages.size === 0) return undefined
  const m = ATTACHED_REF_PATTERN.exec(value.trim())
  if (!m) return undefined
  const index = m[1] === undefined ? 1 : Number(m[1])
  const ref = attachedImages.get(index)
  return ref === undefined ? undefined : { index, ref }
}

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-read-image'

/** The tool needs the registry and the attachment seam. */
export const inject = ['tools', 'attachments']

/** Configuration accepted by the read-image plugin. */
export interface Config {
  /** Workspace root for local files. Defaults to the process cwd. */
  root?: string
}

/** Hard cap on downloaded or read image bytes before admission. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** Whether `target` is the root or lives below it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Read one local image inside the workspace. */
async function readLocal(root: string, requested: string): Promise<{ data: Buffer; name: string }> {
  const absolute = resolve(root, requested)
  if (!isInside(root, absolute)) throw new Error(`path escapes workspace: ${requested}`)

  const rootReal = await realpath(root)
  const targetReal = await realpath(absolute)
  if (!isInside(rootReal, targetReal)) {
    throw new Error(`path escapes workspace through a symlink: ${requested}`)
  }

  const info = await stat(targetReal)
  if (!info.isFile()) throw new Error(`not a file: ${requested}`)
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`image is too large (${info.size} bytes): ${requested}`)
  return { data: await readFileAsync(targetReal), name: targetReal }
}

const BROWSER_IMAGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Download one image URL with a size cap, browser UA, and a 403 same-origin Referer retry. */
async function readUrl(url: string, signal?: AbortSignal): Promise<{ data: Buffer; name: string }> {
  const timeout = AbortSignal.timeout(30_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const baseHeaders: Record<string, string> = {
    'user-agent': BROWSER_IMAGE_UA,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  }
  let response = await fetch(url, {
    redirect: 'follow',
    headers: baseHeaders,
    signal: combined,
  })
  if (response.status === 403) {
    try {
      const origin = new URL(url).origin
      response = await fetch(url, {
        redirect: 'follow',
        headers: { ...baseHeaders, referer: `${origin}/` },
        signal: combined,
      })
    } catch {
      // Fall through to the original 403 error if URL parsing or retry fails.
    }
  }
  if (!response.ok) throw new Error(`image download failed: HTTP ${response.status} for ${url}`)
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > MAX_IMAGE_BYTES) throw new Error(`image is too large (${length} bytes): ${url}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error(`image is too large: ${url}`)
  return { data: buffer, name: new URL(url).pathname }
}

/**
 * Read-image tool plugin (`read_image`).
 *
 * The tool inspects the actual image bytes (so URLs without `.png`/`.jpg`
 * extensions still work), admits the image through `ctx.attachments`, and
 * returns the durable reference so the model sees the image on the next turn.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const root = resolve(config.root ?? process.cwd())
  const urlCache = new Map<string, { ref: ImageAttachmentRef; width: number; height: number; bytes: number }>()

  ctx.effect(() => ctx.tools.register({
    name: 'read_image',
    description: 'Load a local image or an image URL so the model can see it. Returns the stored attachment reference.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Local path relative to the workspace root, or an http(s) image URL.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        throw new Error('arguments must be an object')
      }
      const requested = (rawArgs as Record<string, unknown>).path
      if (typeof requested !== 'string' || requested.trim() === '') throw new Error('path is required')
      const value = requested.trim()

      const attached = lookupAttachedImage(value)
      if (attached !== undefined) {
        const { index, ref } = attached
        return [
          { type: 'text', text: `Image: 附件 ${index} (${ref.width}x${ref.height}, ${ref.bytes} bytes)` },
          { type: 'image', attachment: ref },
        ]
      }

      const isRemote = /^https?:\/\//i.test(value)
      if (isRemote) {
        const cached = urlCache.get(value)
        if (cached !== undefined) {
          return [
            { type: 'text', text: `Image: ${value} (${cached.width}x${cached.height}, ${cached.bytes} bytes)` },
            { type: 'image', attachment: cached.ref },
          ]
        }
      }

      const loaded = isRemote
        ? await readUrl(value, signal)
        : await readLocal(root, value)

      let mediaType: ImageMediaType
      try {
        mediaType = (await detectImage(loaded.data)).mediaType
      } catch {
        throw new Error(`unsupported image type (expected PNG/JPEG/WebP/GIF): ${value}`)
      }

      const ref = await ctx.attachments.saveImageValidated({
        data: new Uint8Array(loaded.data),
        mediaType,
        name: value,
      })

      if (isRemote && urlCache.size < 30) {
        urlCache.set(value, {
          ref,
          width: ref.width ?? 0,
          height: ref.height ?? 0,
          bytes: ref.bytes ?? loaded.data.byteLength,
        })
      }

      // Return the image block itself so the model sees the picture in this
      // turn; the text block carries the reference for the log and the model.
      return [
        { type: 'text', text: `Image: ${value} (${ref.width}x${ref.height}, ${ref.bytes} bytes)` },
        { type: 'image', attachment: ref },
      ]
    },
  }), 'tool:read_image')
}
