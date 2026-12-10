// 共享的图片解析：把 ImageAttachmentRef 变成 base64 data URL。
// 三个协议适配器共用，避免重复实现。

import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '../../core/llm/index.ts'

/** Resolve one image reference to a base64 data URL. */
export type ImageResolver = (ref: ImageAttachmentRef) => Promise<string>

/**
 * Build an image resolver backed by the attachment seam.
 *
 * The seam is read lazily through reflection so a preset without attachments
 * still loads; sending an image then fails with a clear message.
 */
export function attachmentImageResolver(ctx: Context): ImageResolver {
  return async (ref) => {
    const store = ctx.reflect.get('attachments') as
      | { readImage(ref: ImageAttachmentRef): Promise<{ data: Uint8Array }> }
      | undefined
    if (store === undefined) throw new Error('attachments service is not mounted')
    const stored = await store.readImage(ref)
    return `data:${ref.mediaType};base64,${Buffer.from(stored.data).toString('base64')}`
  }
}

/** Resolve one image reference to raw base64 (no data URL prefix). */
export async function attachmentImageBase64(
  resolve: ImageResolver,
  ref: ImageAttachmentRef,
): Promise<string> {
  const url = await resolve(ref)
  const comma = url.indexOf(',')
  return comma === -1 ? url : url.slice(comma + 1)
}
