/**
 * Extract and load the attachments a bench prompt carries.
 *
 * The bench spec passes images as Markdown and other files as plain links:
 *
 *   核对发票金额和清单是否一致。
 *   ![附件 1](https://example.org/invoice.png)
 *   [附件 2](https://example.org/items.csv)
 *
 * Images are downloaded and admitted through the attachment service so the
 * model can see them. Other files are downloaded into the task workdir and
 * named in the prompt, so the model can read them with `read_file`.
 */

import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '../plugins/attachment/index.ts'
import { admitEncodedImages } from '../plugins/attachment/index.ts'

/** Largest image or file this module will download. */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** One link found in the prompt. */
interface PromptLink {
  /** The full Markdown match, replaced in the cleaned prompt. */
  raw: string
  url: string
  /** Markdown image syntax (![...](...)) versus a plain link ([...](...)). */
  isImage: boolean
  /** The visible label, kept so the model can refer to it. */
  label: string
}

/** Find Markdown images and links, in prompt order. */
export function findPromptLinks(prompt: string): PromptLink[] {
  const links: PromptLink[] = []
  const pattern = /(!?)\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(prompt)) !== null) {
    links.push({
      raw: match[0],
      isImage: match[1] === '!',
      label: match[2] ?? '',
      url: match[3] ?? '',
    })
  }
  return links
}

/** Media type from a URL path, or undefined when unsupported. */
function mediaTypeOf(url: string): ImageMediaType | undefined {
  let path = url
  try {
    path = new URL(url).pathname
  } catch {
    // Keep the raw string.
  }
  const lower = path.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return undefined
}

/** Download one URL with a byte cap. */
async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > MAX_ATTACHMENT_BYTES) throw new Error(`attachment is too large (${declared} bytes)`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('attachment is too large')
  return buffer
}

/** Result of preparing a bench prompt. */
export interface PreparedPrompt {
  /** Prompt with image links replaced by short references; safe to send as text. */
  prompt: string
  /** Images the model should see. */
  images: ImageAttachmentRef[]
  /** Local paths of downloaded non-image files. */
  files: string[]
}

/**
 * Download every attachment and rewrite the prompt.
 *
 * An image that fails to download is left as a text note instead of aborting
 * the task: a missing image should degrade the answer, not fail the run.
 */
export async function preparePrompt(
  prompt: string,
  attachments: AttachmentStore,
  workdir: string,
): Promise<PreparedPrompt> {
  const links = findPromptLinks(prompt)
  const images: ImageAttachmentRef[] = []
  const files: string[] = []
  let cleaned = prompt

  for (const link of links) {
    try {
      const data = await download(link.url)
      if (link.isImage) {
        const mediaType = mediaTypeOf(link.url)
        if (mediaType === undefined) throw new Error('unsupported image type')
        const [ref] = await admitEncodedImages(attachments, [{
          mediaType,
          data: data.toString('base64'),
          name: basename(new URL(link.url).pathname),
        }])
        if (ref === undefined) throw new Error('image was not stored')
        images.push(ref)
        cleaned = cleaned.replace(link.raw, `[${link.label || '图片'}：已随消息附上]`)
      } else {
        const name = basename(new URL(link.url).pathname) || 'attachment'
        const path = join(workdir, name)
        await writeFile(path, data)
        files.push(path)
        cleaned = cleaned.replace(link.raw, `[${link.label || '文件'}：${path}]`)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      cleaned = cleaned.replace(link.raw, `[${link.label || '附件'}：下载失败（${reason}）]`)
    }
  }

  return { prompt: cleaned, images, files }
}
