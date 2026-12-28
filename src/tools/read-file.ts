import { readFile as readFileAsync, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import { extractPdfContent } from '../plugins/web-fetch/http.ts'

/** Minimal zero-dependency ZIP central-directory reader using built-in node:zlib. */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  // Locate End of Central Directory record (0x06054b50) within last 64KB + 22B
  const minPos = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) return entries
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const totalEntries = buf.readUInt16LE(eocd + 10)
  let pos = cdOffset
  for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/') || localOffset + 30 > buf.length) continue
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) continue
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > buf.length) continue
    const raw = buf.subarray(dataStart, dataStart + compSize)
    try {
      if (method === 0) entries.set(name, raw)
      else if (method === 8) entries.set(name, inflateRawSync(raw))
    } catch {
      // Skip corrupt/encrypted entries.
    }
  }
  return entries
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
}

/** Extract readable text from OOXML (.xlsx / .docx / .pptx) or generic .zip archives. */
function extractZipOrOoxmlContent(buf: Buffer): string {
  const entries = readZipEntries(buf)
  if (entries.size === 0) throw new Error('empty or unsupported ZIP archive')

  // 1. Excel (.xlsx)
  if (entries.has('xl/workbook.xml')) {
    const sharedStrings: string[] = []
    const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? ''
    for (const si of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = [...(si[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1] ?? ''))
      sharedStrings.push(parts.join(''))
    }
    const wbXml = entries.get('xl/workbook.xml')?.toString('utf8') ?? ''
    const sheetNames = [...wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)].map((m) => decodeXmlEntities(m[1] ?? ''))
    const sheetPaths = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
    const out: string[] = []
    for (let i = 0; i < sheetPaths.length; i++) {
      const xml = entries.get(sheetPaths[i]!)?.toString('utf8') ?? ''
      out.push(`## Sheet: ${sheetNames[i] ?? sheetPaths[i]}`)
      for (const rowM of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells: string[] = []
        for (const cM of (rowM[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
          const attrs = cM[1] ?? ''
          const inner = cM[2] ?? ''
          const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? ''
          let val = ''
          if (type === 's') {
            const idx = Number(/<v>([^<]+)<\/v>/.exec(inner)?.[1] ?? -1)
            val = sharedStrings[idx] ?? ''
          } else if (type === 'inlineStr') {
            val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1] ?? '')).join('')
          } else {
            val = decodeXmlEntities(/<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? '')
          }
          cells.push(val.replace(/\s+/g, ' ').trim())
        }
        if (cells.some((c) => c !== '')) out.push(cells.join(' | '))
      }
      out.push('')
    }
    return out.join('\n').trim()
  }

  // 2. Word (.docx)
  if (entries.has('word/document.xml')) {
    const xml = entries.get('word/document.xml')!.toString('utf8')
    const paras: string[] = []
    for (const pM of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
      const text = [...(pM[1] ?? '').matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join('')
        .trim()
      if (text !== '') paras.push(text)
    }
    return paras.join('\n')
  }

  // 3. PowerPoint (.pptx)
  const slides = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
  if (slides.length > 0) {
    const out: string[] = []
    for (let i = 0; i < slides.length; i++) {
      const xml = entries.get(slides[i]!)!.toString('utf8')
      const texts = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)]
        .map((m) => decodeXmlEntities(m[1] ?? '').trim())
        .filter(Boolean)
      out.push(`## Slide ${i + 1}\n${texts.join('\n')}`)
    }
    return out.join('\n\n')
  }

  // 4. Generic ZIP: list entries and inline small UTF-8 text files
  const lines = ['[ZIP Archive Entries]']
  for (const [name, data] of entries) {
    lines.push(`- ${name} (${data.length} bytes)`)
  }
  return lines.join('\n')
}

/** Cordis plugin name used by diagnostics. */
export const name = 'tool-read-file'

/** This tool needs the registry service. */
export const inject = ['tools']

/** Configuration accepted by the read-file plugin. */
export interface Config {
  /** Workspace root; reads outside it are rejected. Defaults to the process cwd. */
  root?: string
}

/** Read an object-shaped tool argument payload. */
function asObject(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args as Record<string, unknown>
}

/** Whether `target` is the root or lives below it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Read file tool plugin (`read_file`).
 *
 * Paths resolve against the workspace root and are checked again after
 * following symlinks, so the model cannot read outside the workspace.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const root = resolve(config.root ?? process.cwd())

  ctx.effect(() => ctx.tools.register({
    name: 'read_file',
    description: 'Read a text, JSON, CSV, PDF, Excel (.xlsx), Word (.docx), PowerPoint (.pptx), or ZIP file inside the workspace. Returns numbered lines; use offset and limit for long files.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path, relative to the workspace root.',
        },
        offset: {
          type: 'integer',
          minimum: 1,
          description: 'First line to return, 1-based (default 1).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description: 'Maximum lines to return (default 200).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(rawArgs) {
      const args = asObject(rawArgs)
      const requestedPath = typeof args.path === 'string' ? args.path.trim() : ''
      if (!requestedPath) throw new Error('path is required')

      const absolute = resolve(root, requestedPath)
      if (!isInside(root, absolute)) throw new Error(`path escapes workspace: ${requestedPath}`)

      const rootReal = await realpath(root)
      let targetReal: string
      try {
        targetReal = await realpath(absolute)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`file not found: ${requestedPath}`)
        }
        throw error
      }
      if (!isInside(rootReal, targetReal)) {
        throw new Error(`path escapes workspace through a symlink: ${requestedPath}`)
      }

      const info = await stat(targetReal)
      if (!info.isFile()) throw new Error(`not a file: ${requestedPath}`)
      const lowerPath = targetReal.toLowerCase()
      const maxHardBytes = 20 * 1024 * 1024
      if (info.size > maxHardBytes) throw new Error(`file is too large (${info.size} bytes): ${requestedPath}`)

      const rawBytes = await readFileAsync(targetReal)
      const isPdfBytes = rawBytes.byteLength >= 5 && rawBytes.subarray(0, 5).toString('latin1') === '%PDF-'
      const isZipBytes = rawBytes.byteLength >= 4 && rawBytes.readUInt32LE(0) === 0x04034b50
      const isPdfPath = lowerPath.endsWith('.pdf')
      const isOoxmlOrZipPath = /\.(xlsx|docx|pptx|zip)$/i.test(lowerPath)
      let content: string
      if (isPdfPath || isPdfBytes) {
        const extracted = await extractPdfContent(new Uint8Array(rawBytes))
        content = extracted.title ? `# ${extracted.title}\n\n${extracted.content}` : extracted.content
      } else if (isOoxmlOrZipPath || isZipBytes) {
        content = extractZipOrOoxmlContent(rawBytes)
      } else {
        if (info.size > 5 * 1024 * 1024) throw new Error(`file is too large (${info.size} bytes): ${requestedPath}`)
        if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
          content = new TextDecoder('utf-16le').decode(rawBytes.subarray(2))
        } else if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
          content = new TextDecoder('utf-16be').decode(rawBytes.subarray(2))
        } else {
          content = rawBytes.toString('utf8')
        }
        if (content.includes('\u0000')) throw new Error(`not a text file: ${requestedPath}`)
        // Pretty-print single-line minified JSON (>2000 chars) so line-based offset/limit can read all of it.
        const trimmed = content.trim()
        if (trimmed.length > 2_000 && !trimmed.includes('\n') && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
          try {
            content = JSON.stringify(JSON.parse(trimmed), null, 2)
          } catch {
            // Leave invalid JSON untouched.
          }
        }
      }

      const lines = content.split(/\r?\n/)
      const offset = typeof args.offset === 'number' ? Math.max(1, Math.floor(args.offset)) : 1
      const limit = typeof args.limit === 'number' ? Math.min(1000, Math.max(1, Math.floor(args.limit))) : 200

      if (offset > lines.length) {
        throw new Error(`offset ${offset} is beyond the end of ${requestedPath} (${lines.length} lines)`)
      }

      const end = Math.min(lines.length, offset + limit - 1)
      const width = String(end).length
      const numbered = lines
        .slice(offset - 1, end)
        .map((line, index) => {
          const shown = line.length > 2_000 ? `${line.slice(0, 2_000)} [line truncated]` : line
          return `${String(offset + index).padStart(width)} | ${shown}`
        })
        .join('\n')

      const header = `${requestedPath} (lines ${offset}-${end} of ${lines.length})`
      return `${header}\n${numbered}`
    },
  }), 'tool:read_file')
}
