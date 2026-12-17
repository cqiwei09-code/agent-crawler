import { readFile as readFileAsync, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { extractPdfContent } from '../plugins/web-fetch/http.ts'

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
    description: 'Read a UTF-8 text file or PDF file inside the workspace. Returns numbered lines; use offset and limit for long files.',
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
      const isPdfPath = targetReal.toLowerCase().endsWith('.pdf')
      const maxBytes = isPdfPath ? 10 * 1024 * 1024 : 5 * 1024 * 1024
      if (info.size > maxBytes) throw new Error(`file is too large (${info.size} bytes): ${requestedPath}`)

      const rawBytes = await readFileAsync(targetReal)
      const isPdfBytes = rawBytes.byteLength >= 5 && rawBytes.subarray(0, 5).toString('latin1') === '%PDF-'
      let content: string
      if (isPdfPath || isPdfBytes) {
        const extracted = await extractPdfContent(new Uint8Array(rawBytes))
        content = extracted.title ? `# ${extracted.title}\n\n${extracted.content}` : extracted.content
      } else {
        content = rawBytes.toString('utf8')
        if (content.includes('\u0000')) throw new Error(`not a text file: ${requestedPath}`)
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
