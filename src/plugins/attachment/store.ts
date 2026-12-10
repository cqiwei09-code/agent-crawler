// 参考：deepseek-ai/deepseek-harness packages/attachment/attachment-local/src/{index,store}.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按本项目需要复制：内容寻址的本地对象存储、引用校验与读取；未复制请求图片
// 变体和压缩限流。sharp 规范化在同目录的 normalization.ts。

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentError } from './error.ts'
import { AttachmentStore } from './seam.ts'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  NormalizationPolicy,
  SaveImageAttachment,
  StoredImageAttachment,
} from './index.ts'

/** Configuration for the local attachment backend. */
export interface Config {
  /** Root directory for stored objects. Defaults to `<cwd>/.agent-crawler/attachments`. */
  root?: string
  /** Override individual admission limits. */
  limits?: Partial<ImageAttachmentLimits>
  /** Override image normalization targets (pixel budget, long edge, byte target). */
  normalization?: Partial<NormalizationPolicy>
}

const ID_PATTERN = /^sha256:([a-f0-9]{64})$/

/** Read the hex digest from a reference, or throw. */
function ensureReference(ref: ImageAttachmentRef): string {
  const match = ID_PATTERN.exec(String(ref.attachmentId))
  if (match?.[1] === undefined) {
    throw new AttachmentError('Attachment reference is invalid.', 'INVALID_ATTACHMENT_REF')
  }
  return match[1]
}

/** Absolute path of one stored object: `<root>/objects/<ab>/<sha256>`. */
export function objectPath(root: string, ref: ImageAttachmentRef): string {
  const sha256 = ensureReference(ref)
  return join(root, 'objects', sha256.slice(0, 2), sha256)
}

/** Filesystem-backed, content-addressed image store. */
export class LocalAttachmentStore extends AttachmentStore {
  private readonly root: string

  constructor(ctx: Context, config: Config = {}) {
    super(
      ctx,
      {
        maxImageBytes: config.limits?.maxImageBytes ?? 50 * 1024 * 1024,
        maxImagesPerMessage: config.limits?.maxImagesPerMessage ?? 20,
        maxMessageImageBytes: config.limits?.maxMessageImageBytes ?? 200 * 1024 * 1024,
        maxImagePixels: config.limits?.maxImagePixels ?? 64_000_000,
        maxImageDimension: config.limits?.maxImageDimension ?? 65_535,
        mediaTypes: config.limits?.mediaTypes ?? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      },
      {
        maxPixels: config.normalization?.maxPixels ?? 2048 * 2048,
        maxDimension: config.normalization?.maxDimension ?? 8192,
        maxBytes: config.normalization?.maxBytes ?? 4 * 1024 * 1024,
      },
    )
    this.root = resolve(config.root ?? join(process.cwd(), '.agent-crawler', 'attachments'))
  }

  /**
   * Write the object, then publish the reference.
   *
   * The same bytes always map to the same id, so a repeat save is a no-op.
   */
  async saveImage(input: SaveImageAttachment, ref: ImageAttachmentRef): Promise<ImageAttachmentRef> {
    const target = objectPath(this.root, ref)
    await mkdir(join(this.root, 'objects', ensureReference(ref).slice(0, 2)), { recursive: true })
    try {
      await writeFile(target, input.data, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return ref
  }

  /**
   * Read the object and verify it still matches the reference.
   *
   * A missing, corrupted or replaced object is an error, never wrong bytes.
   */
  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    signal?.throwIfAborted()
    const target = objectPath(this.root, ref)

    let data: Buffer
    try {
      data = await readFile(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AttachmentError('Attachment object is missing.', 'ATTACHMENT_NOT_FOUND')
      }
      throw error
    }

    const bytes = new Uint8Array(data)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (bytes.byteLength !== ref.bytes || `sha256:${digest}` !== String(ref.attachmentId)) {
      throw new AttachmentError('Stored attachment bytes do not match its reference.', 'ATTACHMENT_CORRUPTED')
    }
    return { ref, data: bytes }
  }
}
