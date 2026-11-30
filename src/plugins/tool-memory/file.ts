import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { cwd } from 'node:process'
import type { MemoryEntry, MemoryFile } from './types.ts'

/** Directory name inside the project root. */
export const MEMORY_DIRNAME = '.agent-crawler'
/** File name inside the memory directory. */
export const MEMORY_FILENAME = 'tool-memory.json'

/** Project-level memory directory; `CRAWLER_MEMORY_DIR` overrides it. */
export function defaultMemoryDir(): string {
  const override = process.env.CRAWLER_MEMORY_DIR?.trim()
  if (override !== undefined && override !== '') return resolve(override)
  return join(cwd(), MEMORY_DIRNAME)
}

/** Default memory file path inside the project. */
export function defaultMemoryPath(): string {
  return join(defaultMemoryDir(), MEMORY_FILENAME)
}

/** Fresh, empty memory. */
export function emptyMemory(): MemoryFile {
  return { version: 2, tools: {} }
}

/** A zeroed counter bucket. */
export function emptyEntry(): MemoryEntry {
  return { calls: 0, useful: 0, retried: 0, failures: 0, totalLatencyMs: 0 }
}

function counter(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0
}

function entryOf(raw: unknown): MemoryEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  return {
    calls: counter(record.calls),
    useful: counter(record.useful),
    retried: counter(record.retried),
    failures: counter(record.failures),
    totalLatencyMs: counter(record.totalLatencyMs),
  }
}

/**
 * Convert the `version: 1` provider-stats layout into the v2 tools layout.
 *
 * v1 stored `providers[provider][category]` with a `successful` field and was
 * written by the web-search service only, so every entry maps to the
 * `web_search` tool.
 */
function migrateV1(raw: Record<string, unknown>): MemoryFile | undefined {
  const providers = raw.providers
  if (typeof providers !== 'object' || providers === null) return undefined
  const tools: MemoryFile['tools'] = {}
  for (const [option, categoriesRaw] of Object.entries(providers)) {
    if (typeof categoriesRaw !== 'object' || categoriesRaw === null) continue
    const categories: Record<string, MemoryEntry> = {}
    for (const [category, entryRaw] of Object.entries(categoriesRaw)) {
      if (typeof entryRaw !== 'object' || entryRaw === null) continue
      const record = entryRaw as Record<string, unknown>
      const entry: MemoryEntry = {
        calls: counter(record.calls),
        useful: counter(record.successful),
        retried: counter(record.retried),
        failures: counter(record.failures),
        totalLatencyMs: counter(record.totalLatencyMs),
      }
      if (entry.calls > 0) categories[category] = entry
    }
    if (Object.keys(categories).length > 0) {
      (tools.web_search ??= {})[option] = categories
    }
  }
  return { version: 2, tools }
}

/** Keep only well-formed counters; unknown fields are dropped. */
export function normalizeMemory(raw: unknown): MemoryFile {
  if (typeof raw !== 'object' || raw === null) return emptyMemory()
  const record = raw as Record<string, unknown>

  const version = record.version
  if (version === 1) return migrateV1(record) ?? emptyMemory()
  if (version !== 2) return emptyMemory()

  const toolsRaw = record.tools
  if (typeof toolsRaw !== 'object' || toolsRaw === null) return emptyMemory()

  const tools: MemoryFile['tools'] = {}
  for (const [tool, optionsRaw] of Object.entries(toolsRaw)) {
    if (typeof optionsRaw !== 'object' || optionsRaw === null) continue
    const options: Record<string, Record<string, MemoryEntry>> = {}
    for (const [option, categoriesRaw] of Object.entries(optionsRaw)) {
      if (typeof categoriesRaw !== 'object' || categoriesRaw === null) continue
      const categories: Record<string, MemoryEntry> = {}
      for (const [category, entryRaw] of Object.entries(categoriesRaw)) {
        const entry = entryOf(entryRaw)
        if (entry !== undefined) categories[category] = entry
      }
      if (Object.keys(categories).length > 0) options[option] = categories
    }
    if (Object.keys(options).length > 0) tools[tool] = options
  }
  return { version: 2, tools }
}

/** Read memory; a missing or corrupt file starts from empty. */
export async function readMemoryFile(path: string): Promise<MemoryFile> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyMemory()
    throw error
  }
  try {
    return normalizeMemory(JSON.parse(text))
  } catch {
    return emptyMemory()
  }
}

/** Write a snapshot atomically so a crash cannot leave half a file. */
export async function writeMemoryFile(path: string, snapshot: string): Promise<void> {
  if (!isAbsolute(path)) path = resolve(path)
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, snapshot, 'utf8')
  await rename(temp, path)
}
