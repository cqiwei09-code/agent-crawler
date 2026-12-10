// 工具层：把本地图片或图片 URL 转成 ImageBlock，交给附件服务持久化。
// 与上游一致：会话只存引用，字节留在存储里。

import { readFile as readFileAsync, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { admitEncodedImages } from '../plugins/attachment/index.ts'
import type { ImageMediaType } from '../plugins/attachment/index.ts'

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

/** Media type from a file extension, or undefined when unsupported. */
function mediaTypeOf(path: string): ImageMediaType | undefined {
  const lower = path.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return undefined
}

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

/** Download one image URL with a size cap. */
async function readUrl(url: string): Promise<{ data: Buffer; name: string }> {
  const response = await fetch(url, { redirect: 'follow' })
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
 * The tool admits the image through `ctx.attachments` and returns the durable
 * reference; the model sees the image on the next request.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const root = resolve(config.root ?? process.cwd())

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
    async execute(rawArgs) {
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        throw new Error('arguments must be an object')
      }
      const requested = (rawArgs as Record<string, unknown>).path
      if (typeof requested !== 'string' || requested.trim() === '') throw new Error('path is required')
      const value = requested.trim()

      const loaded = /^https?:\/\//i.test(value)
        ? await readUrl(value)
        : await readLocal(root, value)

      const mediaType = mediaTypeOf(loaded.name)
      if (mediaType === undefined) {
        throw new Error(`unsupported image type (expected .png/.jpg/.jpeg/.webp/.gif): ${value}`)
      }

      const [ref] = await admitEncodedImages(ctx.attachments, [{
        mediaType,
        data: loaded.data.toString('base64'),
        name: value,
      }])
      if (ref === undefined) throw new Error('image was not stored')

      // Return the image block itself so the model sees the picture in this
      // turn; the text block carries the reference for the log and the model.
      return [
        { type: 'text', text: `Image: ${value} (${ref.width}x${ref.height}, ${ref.bytes} bytes)` },
        { type: 'image', attachment: ref },
      ]
    },
  }), 'tool:read_image')
}
