/**
 * Extract and load the attachments a bench prompt carries.
 *
 * The bench spec passes images as Markdown and other files as plain links:
 *
 *   核对发票金额和清单是否一致。
 *   ![附件 1](https://bench.example/assets/run/ws/0?ticket=...)
 *   [附件 2](https://bench.example/assets/run/ws/1?ticket=...)
 *
 * Bench asset URLs often have numeric paths (`/assets/.../0`) without a file
 * extension, so image detection inspects the downloaded bytes via `detectImage`
 * rather than guessing from the URL path. Signed `?ticket=` URLs are always
 * scrubbed so they never leak into `trace.jsonl`.
 */

import { writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import sharp from 'sharp'
import type { AttachmentStore, ImageAttachmentRef } from '../plugins/attachment/index.ts'
import { detectImage } from '../plugins/attachment/index.ts'

const TRANSCODABLE_IMAGE_FORMATS = new Set(['bmp', 'tiff', 'avif', 'heif', 'svg'])

/** Largest image or file this module will download. */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** Known file extensions treated as downloadable file attachments on plain links. */
const ATTACHMENT_EXT_PATTERN = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|svg|csv|tsv|json|jsonl|txt|md|xml|ya?ml|pdf|log|xlsx|docx|pptx|zip|py|html?)$/i

/** One link found in the prompt. */
export interface PromptLink {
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

/** Remove signed `?ticket=...` asset URLs so trace records stay spec-compliant. */
export function scrubSignedUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s)\]"']*?[?&]ticket=[^\s)\]"']+/gi, '[attachment]')
}

/** Decide whether a plain `[label](url)` link is an attachment rather than a normal web link. */
function isAttachmentLink(link: PromptLink): boolean {
  if (link.isImage) return true
  try {
    const parsed = new URL(link.url)
    if (parsed.searchParams.has('ticket')) return true
    if (parsed.pathname.includes('/assets/')) return true
    if (ATTACHMENT_EXT_PATTERN.test(parsed.pathname)) return true
  } catch {
    return false
  }
  return /^(?:附件|(?:attachment|file)\b)/i.test(link.label.trim())
}

/** Infer a helpful file extension from Content-Type when the URL path has none. */
function extensionFromContentType(contentType: string): string {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  switch (mime) {
    case 'text/csv':
      return '.csv'
    case 'text/tab-separated-values':
      return '.tsv'
    case 'application/json':
      return '.json'
    case 'text/markdown':
      return '.md'
    case 'text/plain':
      return '.txt'
    case 'text/html':
      return '.html'
    case 'application/xml':
    case 'text/xml':
      return '.xml'
    case 'application/pdf':
      return '.pdf'
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return '.xlsx'
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return '.docx'
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return '.pptx'
    case 'application/zip':
    case 'application/x-zip-compressed':
      return '.zip'
    default:
      return ''
  }
}

/** Sanitize a filename leaf for saving into the task workdir. */
function safeFileName(url: string, contentType: string, index: number): string {
  let rawLeaf = ''
  try {
    rawLeaf = basename(new URL(url).pathname)
  } catch {
    rawLeaf = ''
  }
  const cleanLeaf = rawLeaf.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '') || 'file'
  const hasExt = extname(cleanLeaf).length > 1
  const ext = hasExt ? '' : extensionFromContentType(contentType)
  return `attachment-${index}-${cleanLeaf}${ext}`
}

/** Download one URL with a byte cap, timeout, and one retry on transient 5xx/network blips. */
async function download(url: string): Promise<{ data: Buffer; contentType: string }> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        headers: { 'user-agent': 'AgentCrawler/0.1' },
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        if (attempt === 1 && response.status >= 500) continue
        throw new Error(`download failed: HTTP ${response.status}`)
      }
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (declared > MAX_ATTACHMENT_BYTES) {
        throw new Error(`attachment is too large (${declared} bytes)`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error('attachment is too large')
      }
      return {
        data: buffer,
        contentType: response.headers.get('content-type') ?? '',
      }
    } catch (error) {
      lastError = error
      if (attempt === 1 && !(error instanceof Error && /^download failed: HTTP 4/.test(error.message))) {
        continue
      }
      throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** Result of preparing a bench prompt. */
export interface PreparedPrompt {
  /** Prompt with attachment links replaced by short references; safe to send and trace. */
  prompt: string
  /** Images the model should see. */
  images: ImageAttachmentRef[]
  /** Relative filenames of downloaded non-image files inside `workdir`. */
  files: string[]
}

/**
 * Download every attachment and rewrite the prompt.
 *
 * An attachment that fails to download is replaced with a scrubbed text note
 * instead of aborting the task or leaking a signed `?ticket=` URL.
 */
export async function preparePrompt(
  prompt: string,
  attachments: AttachmentStore,
  workdir: string,
  scrub: (text: string) => string = scrubSignedUrls,
): Promise<PreparedPrompt> {
  const links = findPromptLinks(prompt).filter(isAttachmentLink)
  const images: ImageAttachmentRef[] = []
  const files: string[] = []
  let cleaned = prompt

  for (const [offset, link] of links.entries()) {
    const index = offset + 1
    try {
      const { data, contentType } = await download(link.url)

      // Probe raster bytes first: bench asset URLs (`/assets/.../0`) carry no
      // extension, and even plain `[附件 1](...)` links may deliver an image.
      let imageBytes: Buffer = data
      let detectedMediaType: import('../plugins/attachment/index.ts').ImageMediaType | undefined
      try {
        detectedMediaType = (await detectImage(imageBytes)).mediaType
      } catch {
        // Transcode sharp-supported non-admitted formats (bmp/tiff/avif/heif/svg) to PNG.
        try {
          const meta = await sharp(imageBytes, { failOn: 'error' }).metadata()
          if (meta.format !== undefined && TRANSCODABLE_IMAGE_FORMATS.has(meta.format)) {
            imageBytes = await sharp(imageBytes).png().toBuffer()
            detectedMediaType = (await detectImage(imageBytes)).mediaType
          }
        } catch {
          detectedMediaType = undefined
        }
      }

      if (detectedMediaType !== undefined) {
        const ref = await attachments.saveImageValidated({
          data: new Uint8Array(imageBytes),
          mediaType: detectedMediaType,
          name: `attachment-${index}`,
        })
        images.push(ref)
        cleaned = cleaned.replace(
          link.raw,
          `[${link.label || `图片 ${images.length}`}：已随消息附上]`,
        )
      } else if (link.isImage) {
        throw new Error(`unsupported image type (${contentType || 'unknown'})`)
      } else {
        const localName = safeFileName(link.url, contentType, index)
        await writeFile(join(workdir, localName), data)
        files.push(localName)
        cleaned = cleaned.replace(
          link.raw,
          `[${link.label || `附件 ${index}`}：工作目录文件 ${localName}，可用 read_file 读取]`,
        )
      }
    } catch (error) {
      const reason = scrub(error instanceof Error ? error.message : String(error))
      process.stderr.write(`attachment ${index} (${link.label || 'unnamed'}): ${reason}\n`)
      cleaned = cleaned.replace(link.raw, `[${link.label || `附件 ${index}`}：下载失败（${reason}）]`)
    }
  }

  return { prompt: scrubSignedUrls(cleaned), images, files }
}
